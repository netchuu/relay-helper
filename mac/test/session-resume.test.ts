import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RpcSchemas, SendResult, SessionResumed } from "../../protocol/index.ts";
import { Broker } from "../src/daemon/broker.ts";
import { type DB, openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { publicSession, Registry, replyRouteOf, sessionAlive } from "../src/daemon/registry.ts";
import { createRpc, type RpcDeps } from "../src/daemon/rpc.ts";
import { SentMessages } from "../src/daemon/sentMessages.ts";
import { resumeCommand } from "../src/daemon/startSession.ts";
import type { TerminalLauncher, TerminalPane } from "../src/daemon/terminalHost.ts";
import { platform } from "../src/platform/index.ts";
import { setProcessReader, startTimeOf } from "../src/platform/processIdentity.ts";
import { fakeTerminals, PROMPT } from "./support/terminals.ts";

// `session.resume`: a chat with no terminal opens in a terminal of Relay's own, as an ordinary Claude Code session, and the message is typed into it.

const root = mkdtempSync(join(tmpdir(), "relay-resume-"));
const realHome = process.env.HOME;
const realPresence = platform.presence.read;
afterAll(() => {
  process.env.HOME = realHome;
  platform.presence.read = realPresence;
  rmSync(root, { recursive: true, force: true });
});

const ID = "7c1d2e3f-aaaa-bbbb-cccc-ddddeeeeffff";
const PANE: TerminalPane = { id: "7c1d2e3f", socket: "/tmp/relay-test.sock", token: "tok", pid: process.pid };

let db: DB;
let sent: SentMessages;
let registry: Registry;
let rpc: ReturnType<typeof createRpc>;
let work: string;
let ran: { cmd: string[]; cwd: string }[];
let launchError: Error | null;
let launchGate: Promise<void> | null;
let screen: string;
let terminals: ReturnType<typeof fakeTerminals>;

const launcher: TerminalLauncher = {
  launch: async (cmd, cwd) => {
    ran.push({ cmd, cwd });
    if (launchError) throw launchError;
    await launchGate;
    return PANE;
  },
  look: async () => ({ screen, exited: false }),
  close: async () => {},
  release: async () => {},
};

const call = (method: string, params: unknown = {}) => rpc(method, params, "device:test") as Promise<any>;

function savePidStart(id: string, pid: number) {
  db.query("INSERT OR REPLACE INTO session_pid_starts (session_id, pid_start) VALUES (?, ?)").run(
    id,
    startTimeOf(pid),
  );
}

/** A session whose terminal is closed: ended, in `work`, with its conversation on disk. */
function ended(id = ID, pid: number | null = null, status = "ended") {
  db.query(
    "INSERT INTO sessions (id, cwd, project, status, pid, started_at, updated_at, ended_at) VALUES (?, ?, 'proj', ?, ?, 1000, 2000, 2000)",
  ).run(id, work, status, pid);
  if (pid) savePidStart(id, pid);
  chat(id);
}

function chat(id: string) {
  const folder = join(process.env.HOME as string, ".claude", "projects", work.replace(/[^A-Za-z0-9-]/g, "-"));
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, `${id}.jsonl`),
    `${JSON.stringify({ type: "user", timestamp: "2026-11-01T10:00:00.000Z", message: { role: "user", content: "hi" } })}\n`,
  );
}

beforeEach(() => {
  platform.presence.read = async () => ({ idleSeconds: 60, locked: false, source: "test" });
  process.env.HOME = mkdtempSync(join(root, "home-"));
  db = openDb(":memory:");
  sent = new SentMessages(undefined, undefined, undefined, db);
  const events = new EventLog(db);
  registry = new Registry(db, events);
  work = realpathSync(mkdtempSync(join(root, "work-")));
  ran = [];
  launchError = null;
  launchGate = null;
  screen = PROMPT;
  terminals = fakeTerminals(true);
  // Claude Code reports the prompt as soon as it is typed.
  const type = terminals.ops.pty;
  terminals.ops.pty = async (s, t, p, text, ...rest) => {
    const res = await type(s, t, p, text, ...rest);
    for (const known of registry.list()) sent.drop(known.id, text);
    return res;
  };
  rpc = createRpc({
    db,
    sent,
    events,
    registry,
    broker: new Broker(db, events),
    claudeBin: "/bin/claude",
    terminal: launcher,
    typeOps: terminals.ops,
    config: { preferTyping: true },
  } as unknown as RpcDeps);
});

describe("session.resume", () => {
  test("a row saved without a start time that the sweep found dead resumes, though the pid's process began before the sweep", async () => {
    const child = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
    const boot = Date.now() - 1_000_000;
    setProcessReader({ startTime: () => boot + 5000, bootTime: () => boot });
    try {
      ended(ID, child.pid, "idle");
      db.query("DELETE FROM session_pid_starts WHERE session_id = ?").run(ID);
      // Written after the boot: the pid was reused by a newer process, not lost to a reboot.
      db.query("UPDATE sessions SET updated_at = ? WHERE id = ?").run(boot + 1000, ID);
      (registry as unknown as { sweep(): void }).sweep();
      expect(registry.get(ID)?.status).toBe("ended");
      expect(sessionAlive(registry.get(ID) as never)).toBe(false);
      const res = await call("session.resume", { sessionId: ID, text: "carry on" });
      expect(SessionResumed.parse(res.result)).toEqual({ via: "headless" });
    } finally {
      child.kill();
      setProcessReader(null);
    }
  });

  test("opens the chat in a terminal of its own with `claude --resume`, and types the first message into it", async () => {
    ended();
    const res = await call("session.resume", { sessionId: ID, text: "carry on" });
    expect(SessionResumed.parse(res.result)).toEqual({ via: "headless" });
    expect(ran).toEqual([{ cmd: resumeCommand("/bin/claude", ID), cwd: work }]);
    expect(ran[0]?.cmd).not.toContain("-p");
    expect(terminals.typed).toEqual(["pty:carry on"]);

    const s = registry.get(ID) as NonNullable<ReturnType<Registry["get"]>>;
    expect(s.status).not.toBe("ended");
    expect(s.ptySocket).toBe(PANE.socket);
    expect(replyRouteOf(s)).toEqual({ replyRoute: "typed" });
    // The phone's note that a chat runs without a terminal is never set: the terminal is Relay's, and `relay attach` opens it.
    expect(publicSession(s).runsInHelper).toBeUndefined();
  });

  test("a chat cleared with /clear takes a message again: resumed, delivered, and no longer replaced", async () => {
    // Claude Code goes on in the new chat, so the old chat's pid is alive.
    ended(ID, process.pid);
    const NEW = "8d2e3f40-aaaa-bbbb-cccc-ddddeeeeffff";
    ended(NEW, null, "idle");
    db.query("INSERT INTO session_end_reasons (session_id, reason) VALUES (?, 'clear')").run(ID);
    registry.link(ID, NEW);
    expect(registry.get(ID)).toMatchObject({ status: "ended", endReason: "clear", replacedBy: NEW });

    const gone = await call("session.send", { sessionId: ID, text: "pick this up" });
    expect(gone.error).toMatchObject({ code: "not_found", canResume: true });
    const res = await call("session.resume", { sessionId: ID, text: "pick this up" });
    expect(SessionResumed.parse(res.result)).toEqual({ via: "headless" });
    expect(terminals.typed).toEqual(["pty:pick this up"]);
    const after = registry.get(ID);
    expect(after?.status).not.toBe("ended");
    expect(after?.endReason).toBeUndefined();
    expect(after?.replacedBy).toBeUndefined();
  });

  test("a later send goes to the same terminal", async () => {
    ended();
    await call("session.resume", { sessionId: ID, text: "first" });
    const res = await call("session.send", { sessionId: ID, text: "second" });
    expect(SendResult.parse(res.result).via).toBe("pty");
    expect(terminals.typed).toEqual(["pty:first", "pty:second"]);
    expect(ran).toHaveLength(1);
  });

  test("two requests at once start one terminal and type both messages in order", async () => {
    ended();
    let open = () => {};
    launchGate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const both = Promise.all([
      call("session.resume", { sessionId: ID, text: "one" }),
      call("session.resume", { sessionId: ID, text: "two" }),
    ]);
    await Bun.sleep(20);
    open();
    const results = await both;
    expect(results.every((r) => "result" in r)).toBe(true);
    expect(ran).toHaveLength(1);
    expect(terminals.typed).toEqual(["pty:one", "pty:two"]);
  });

  test("never resumes a session whose process is alive, or one still listed as running", async () => {
    // Alive: this very test process stands in for the terminal's Claude Code.
    ended(ID, process.pid);
    const alive = await call("session.resume", { sessionId: ID, text: "hi" });
    expect(alive.error.code).toBe("conflict");
    expect(alive.error.message).toContain("still running");
    expect(alive.error.canResume).toBeUndefined();

    const other = "11111111-aaaa-bbbb-cccc-ddddeeeeffff";
    ended(other, null, "idle");
    const listed = await call("session.resume", { sessionId: other, text: "hi" });
    expect(listed.error.code).toBe("conflict");

    expect(ran).toEqual([]);
    expect(terminals.typed).toEqual([]);
    // Once it runs in the terminal, a second request is refused as well.
    ended("22222222-aaaa-bbbb-cccc-ddddeeeeffff");
    await call("session.resume", { sessionId: "22222222-aaaa-bbbb-cccc-ddddeeeeffff", text: "go" });
    const again = await call("session.resume", {
      sessionId: "22222222-aaaa-bbbb-cccc-ddddeeeeffff",
      text: "go",
    });
    expect(again.error.code).toBe("conflict");
  });

  test("a send to a session with no live process says it can be resumed; a live one doesn't", async () => {
    ended();
    const gone = await call("session.send", { sessionId: ID, text: "hi" });
    expect(gone.error).toMatchObject({ code: "not_found", canResume: true });
    db.query("UPDATE sessions SET pid = ? WHERE id = ?").run(process.pid, ID);
    savePidStart(ID, process.pid);
    const live = await call("session.send", { sessionId: ID, text: "hi" });
    expect(live.error.canResume).toBeUndefined();
  });

  test("a terminal that can't start fails the request with a plain sentence and types nothing", async () => {
    ended();
    launchError = new Error("spawn failed");
    const res = await call("session.resume", { sessionId: ID, text: "hi" });
    expect(res.error).toMatchObject({ code: "unavailable", message: "Claude Code couldn't be started." });
    expect(terminals.typed).toEqual([]);
    expect(registry.get(ID)?.status).toBe("ended");
  });

  test("an unknown session is not_found, an empty message is refused, and a chat gone from the disk is not_found", async () => {
    const missing = await call("session.resume", { sessionId: "nope", text: "hi" });
    expect(missing.error.code).toBe("not_found");
    ended();
    const empty = await call("session.resume", { sessionId: ID, text: "" });
    expect(empty.error.code).toBe("bad_request");
    const bare = "33333333-aaaa-bbbb-cccc-ddddeeeeffff";
    db.query(
      "INSERT INTO sessions (id, cwd, project, status, started_at, updated_at, ended_at) VALUES (?, ?, 'p', 'ended', 1, 2, 2)",
    ).run(bare, work);
    const noChat = await call("session.resume", { sessionId: bare, text: "hi" });
    expect(noChat.error.code).toBe("not_found");
    expect(ran).toEqual([]);
  });
});

describe("protocol fixtures (resume.json)", () => {
  const f = JSON.parse(readFileSync(join(import.meta.dir, "../../protocol/fixtures/resume.json"), "utf8"));
  test("decode with the schemas", () => {
    expect(RpcSchemas["session.resume"].parse(f.params)).toEqual(f.params);
    expect(SessionResumed.parse(f.result)).toEqual({ via: "headless" });
    expect(f.sendRefused.error.canResume).toBe(true);
    expect(f.refused[0].error.canResume).toBeUndefined();
  });
});
