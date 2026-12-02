import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HostInfo,
  type RelayEvent,
  RpcSchemas,
  type Session,
  SessionDirectory,
  SessionStarted,
} from "../../protocol/index.ts";
import { type DB, openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { HookHandler } from "../src/daemon/hooks.ts";
import { Registry } from "../src/daemon/registry.ts";
import { createRpc, type RpcDeps } from "../src/daemon/rpc.ts";
import { sessionDirectories } from "../src/daemon/startSession.ts";
import type { TerminalLauncher } from "../src/daemon/terminalHost.ts";
import { hostInfo, setCanStartSessions } from "../src/platform/index.ts";
import { fakeLauncher } from "./support/terminals.ts";

const root = mkdtempSync(join(tmpdir(), "relay-start-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let db: DB;
let registry: Registry;
let log: EventLog;
let upserts: Session[];
let rpc: ReturnType<typeof createRpc>;
let hooks: HookHandler;
let term: ReturnType<typeof fakeLauncher>;
let events: EventLog;
let work: string;

function dirOf(name: string): string {
  const p = join(work, name);
  mkdirSync(p, { recursive: true });
  return p;
}

beforeEach(() => {
  db = openDb(":memory:");
  events = new EventLog(db);
  log = events;
  registry = new Registry(db, events);
  upserts = [];
  events.subscribe((e) => {
    if (e.type === "session.upsert") upserts.push(e.session);
  });
  work = mkdtempSync(join(root, "work-"));
  term = fakeLauncher();
  rpc = rpcWith(term.launcher);
  hooks = new HookHandler({
    db,
    events,
    registry,
    broker: { settleFromSessionEvent() {}, hasOpen: () => false, listOpen: () => [] },
    presence: { noteLocalActivity() {}, get: () => ({}) },
    config: { previewChars: 600 },
  } as unknown as ConstructorParameters<typeof HookHandler>[0]);
});

/** A past session in `cwd`, at `updatedAt`. */
function past(id: string, cwd: string, updatedAt: number, ended = false, project = "proj") {
  db.query(
    "INSERT INTO sessions (id, cwd, project, status, started_at, updated_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(id, cwd, project, ended ? "ended" : "idle", updatedAt - 1000, updatedAt, ended ? updatedAt : null);
}

const rpcWith = (terminal: TerminalLauncher) =>
  createRpc({ db, events, registry, claudeBin: "/bin/claude", terminal } as unknown as RpcDeps);

const call = (method: string, params: unknown = {}) => rpc(method, params, "device:test");

describe("sessions.directories", () => {
  test("lists each folder once, most recent first, ended sessions included", async () => {
    const a = dirOf("a");
    const b = dirOf("b");
    past("s1", a, 1000);
    past("s2", b, 3000, true, "bee");
    past("s3", a, 2000, true);
    const res = await call("sessions.directories");
    const list = (res as { result: unknown[] }).result.map((d) => SessionDirectory.parse(d));
    expect(list).toEqual([
      { path: b, project: "bee", lastUsedAt: 3000 },
      { path: a, project: "proj", lastUsedAt: 2000 },
    ]);
  });

  test("leaves out a directory that was deleted", async () => {
    const a = dirOf("a");
    const gone = dirOf("gone");
    past("s1", a, 1000);
    past("s2", gone, 2000);
    rmSync(gone, { recursive: true });
    const list = sessionDirectories(db);
    expect(list.map((d) => d.path)).toEqual([a]);
  });

  test("a file in place of a folder isn't listed", () => {
    const f = join(work, "file");
    writeFileSync(f, "x");
    past("s1", f, 1000);
    expect(sessionDirectories(db)).toEqual([]);
  });
});

describe("session.start", () => {
  const start = (params: unknown) =>
    call("session.start", params) as Promise<{ result?: unknown; error?: { code: string; message: string } }>;

  test("starts a session in a terminal in the folder, with the first message as its prompt", async () => {
    const a = dirOf("a");
    past("old", a, 1000, true);
    const text = `Fix "the cart" $(whoami) \`id\`; echo 'x' \\n -- --dangerously-skip-permissions\nline two`;
    const res = await start({ directory: a, text });
    const { sessionId } = SessionStarted.parse(res.result);
    // The message went in as one argument, untouched.
    expect(term.ran).toHaveLength(1);
    expect(term.ran[0]?.cmd).toEqual(["/bin/claude", "--session-id", sessionId, "--", text]);
    expect(term.ran[0]?.cwd).toBe(a);

    const listed = ((await call("sessions.list")) as { result: Session[] }).result;
    const s = listed.find((x) => x.id === sessionId);
    expect(s?.kind).toBe("interactive");
    expect(s?.cwd).toBe(a);
    expect(s?.canReceive).toBe(true);
    expect(upserts.some((u) => u.id === s?.id)).toBe(true);

    // Claude Code's hooks then bring the first turn, as for any session.
    const events: RelayEvent[] = [];
    log.subscribe((e) => events.push(e));
    await hooks.handle(
      {
        env: {},
        payload: { hook_event_name: "UserPromptSubmit", session_id: sessionId, cwd: a, prompt: text },
      } as never,
      new AbortController().signal,
    );
    const turn = events.find((e) => e.type === "turn.started");
    expect(turn && "prompt" in turn ? turn.prompt : null).toContain("Fix");
  });

  test("the command has no permission-bypass flag and no permission mode", async () => {
    const a = dirOf("a");
    past("old", a, 1000);
    await start({ directory: a, text: "hello" });
    const cmd = term.ran[0]?.cmd.join(" ") ?? "";
    expect(cmd).not.toMatch(/skip-permissions|bypass|permission|--bg|\s-p\s/i);
  });

  test("a directory that isn't listed is refused and nothing starts", async () => {
    const a = dirOf("a");
    const other = dirOf("other");
    past("old", a, 1000);
    for (const directory of [other, "/", `${a}/..`, `${a}/sub`, "relative"]) {
      const res = await start({ directory, text: "hi" });
      expect(res.error?.code).toBe("not_found");
      expect(res.error?.message).toContain("past chats");
    }
    expect(term.ran).toEqual([]);
  });

  test("a directory that disappeared since is refused and nothing starts", async () => {
    const a = dirOf("a");
    past("old", a, 1000);
    rmSync(a, { recursive: true });
    const res = await start({ directory: a, text: "hi" });
    expect(res.error?.code).toBe("not_found");
    expect(res.error?.message).toContain("no longer exists");
    expect(term.ran).toEqual([]);
  });

  test("an empty first message is refused", async () => {
    const a = dirOf("a");
    past("old", a, 1000);
    for (const text of ["", "  \n\t "]) {
      expect((await start({ directory: a, text })).error?.code).toBe("bad_request");
    }
    expect(term.ran).toEqual([]);
    expect(RpcSchemas["session.start"].safeParse({ directory: a }).success).toBe(true);
  });

  test("Claude Code refusing to start gives a plain error and no session", async () => {
    const a = dirOf("a");
    past("old", a, 1000);
    term = fakeLauncher([{ screen: "Workspace not trusted.", exited: true }]);
    rpc = rpcWith(term.launcher);
    const res = await start({ directory: a, text: "hi" });
    expect(res.error?.code).toBe("unavailable");
    expect(res.error?.message).toContain("Workspace not trusted");
    expect(term.closed()).toBe(1);
    expect(registry.list().map((s) => s.id)).toEqual(["old"]);
  });

  test("without a terminal to run it in, or without Claude Code, it says so", async () => {
    const a = dirOf("a");
    past("old", a, 1000);
    for (const deps of [
      { claudeBin: "/bin/claude", terminal: null },
      { claudeBin: null, terminal: term.launcher },
    ]) {
      const bare = createRpc({ db, events: new EventLog(db), registry, ...deps } as unknown as RpcDeps);
      const res = (await bare("session.start", { directory: a, text: "hi" }, "device:test")) as {
        error: { code: string };
      };
      expect(res.error.code).toBe("unavailable");
    }
    expect(term.ran).toEqual([]);
  });

  test("the start is in the audit log, without the message", async () => {
    const a = dirOf("a");
    past("old", a, 1000);
    const res = await start({ directory: a, text: "a secret plan" });
    const { sessionId } = SessionStarted.parse(res.result);
    const rows = db.query("SELECT actor, action, detail FROM audit WHERE action = 'session.start'").all() as {
      actor: string;
      detail: string;
    }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.actor).toBe("device:test");
    expect(JSON.parse(rows[0]?.detail ?? "{}")).toEqual({ sessionId, directory: a, chars: 13 });
    expect(rows[0]?.detail).not.toContain("secret");
  });

  test("a refused launch, an unlisted directory and an empty message leave no start row", async () => {
    const a = dirOf("a");
    past("old", a, 1000);
    term = fakeLauncher([{ screen: "Workspace not trusted.", exited: true }]);
    rpc = rpcWith(term.launcher);
    await start({ directory: a, text: "hi" });
    await start({ directory: dirOf("other"), text: "hi" });
    await start({ directory: a, text: " " });
    const rows = db.query("SELECT detail FROM audit WHERE action = 'session.start'").all();
    expect(rows).toEqual([]);
  });
});

describe("capability and fixtures", () => {
  test("HostInfo says canStartSessions only when the helper can", async () => {
    setCanStartSessions(false);
    expect("canStartSessions" in (await hostInfo())).toBe(false);
    setCanStartSessions(true);
    expect(HostInfo.parse(await hostInfo()).canStartSessions).toBe(true);
    setCanStartSessions(false);
  });

  test("the fixtures parse with the schemas", () => {
    const f = JSON.parse(readFileSync(join(import.meta.dir, "../../protocol/fixtures/start.json"), "utf8"));
    expect(HostInfo.parse(f.host).canStartSessions).toBe(true);
    expect("canStartSessions" in HostInfo.parse(f.hostOlder)).toBe(false);
    RpcSchemas["sessions.directories"].parse(f.directoriesParams);
    for (const d of f.directories) SessionDirectory.parse(d);
    RpcSchemas["session.start"].parse(f.params);
    SessionStarted.parse(f.result);
    expect(f.errors).toHaveLength(4);
  });
});
