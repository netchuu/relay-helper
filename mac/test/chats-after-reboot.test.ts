import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RelayConfig } from "../src/config.ts";
import { BackgroundTracker, backgroundOf, resetBackground } from "../src/daemon/background.ts";
import { Broker } from "../src/daemon/broker.ts";
import { type DB, openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { HookHandler } from "../src/daemon/hooks.ts";
import { closeOnKeptOpen } from "../src/daemon/keptOpen.ts";
import { SessionLedger } from "../src/daemon/ledger.ts";
import { publicSession, Registry, type SessionRecord, sessionAlive } from "../src/daemon/registry.ts";
import { createRpc, type RpcDeps } from "../src/daemon/rpc.ts";
import { SentMessages } from "../src/daemon/sentMessages.ts";
import { TurnStopper } from "../src/daemon/stop.ts";
import type { TerminalLauncher, TerminalPane } from "../src/daemon/terminalHost.ts";
import { platform } from "../src/platform/index.ts";
import { setProcessReader } from "../src/platform/processIdentity.ts";
import { fakeTerminals, PROMPT } from "./support/terminals.ts";

// The computer went down under open chats: they stay listed, idle, and the next message continues them once.

const root = mkdtempSync(join(tmpdir(), "relay-reboot-"));
const realHome = process.env.HOME;
const realPresence = platform.presence.read;
afterAll(() => {
  process.env.HOME = realHome;
  platform.presence.read = realPresence;
  setProcessReader(null);
  rmSync(root, { recursive: true, force: true });
});

const ID = "7c1d2e3f-aaaa-bbbb-cccc-ddddeeeeffff";
const PANE: TerminalPane = { id: "7c1d2e3f", socket: "/tmp/relay-test.sock", token: "tok", pid: process.pid };
const BOOT = Date.now() - 60_000;
const BEFORE = BOOT - 3_600_000;

let db: DB;
let registry: Registry;
let broker: Broker;
let stopper: TurnStopper;
let rpc: ReturnType<typeof createRpc>;
let work: string;
let claudeBin: string;
let launched: string[][];
let terminals: ReturnType<typeof fakeTerminals>;

const call = (method: string, params: unknown = {}) => rpc(method, params, "device:test") as Promise<any>;

function transcript(id: string) {
  const folder = join(process.env.HOME as string, ".claude", "projects", work.replace(/[^A-Za-z0-9-]/g, "-"));
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, `${id}.jsonl`),
    `${JSON.stringify({ type: "user", timestamp: "2026-11-01T10:00:00.000Z", message: { role: "user", content: "hi" } })}\n`,
  );
}

/** A chat the helper saved before the boot, its process (pid) from before it too. */
function saved(id = ID, o: { status?: string; updatedAt?: number; transcript?: boolean; pid?: number } = {}) {
  db.query(
    "INSERT INTO sessions (id, cwd, project, status, pid, started_at, updated_at, custom_name, pinned_at) VALUES (?, ?, 'proj', ?, ?, ?, ?, 'My chat', 5)",
  ).run(id, work, o.status ?? "working", o.pid ?? 99_999_991, BEFORE - 1000, o.updatedAt ?? BEFORE);
  if (o.transcript !== false) transcript(id);
}

function openTurn(id = ID) {
  db.query(
    "INSERT INTO turns (id, session_id, prompt, full_text, started_at) VALUES ('t1', ?, 'do it', NULL, ?)",
  ).run(id, BEFORE - 500);
  db.query(
    "INSERT INTO turns (id, session_id, prompt, full_text, summary, started_at, ended_at) VALUES ('t0', ?, 'earlier', 'answer', 'answer', ?, ?)",
  ).run(id, BEFORE - 9000, BEFORE - 8000);
}

const sweep = () => (registry as unknown as { sweep(): void }).sweep();

beforeEach(() => {
  platform.presence.read = async () => ({ idleSeconds: 60, locked: false, source: "test" });
  process.env.HOME = mkdtempSync(join(root, "home-"));
  work = realpathSync(mkdtempSync(join(root, "work-")));
  claudeBin = join(work, "claude");
  writeFileSync(claudeBin, "#!/bin/sh\necho '[]'\n");
  chmodSync(claudeBin, 0o755);
  // The pids in the saved rows are not running: the fake process table knows none of them.
  setProcessReader({ startTime: () => null, bootTime: () => BOOT });
  db = openDb(":memory:");
  const events = new EventLog(db);
  registry = new Registry(db, events);
  broker = new Broker(db, events);
  const config = { previewChars: 600, preferTyping: true } as RelayConfig;
  stopper = new TurnStopper({ db, events, registry, broker, config });
  closeOnKeptOpen({ db, registry, broker, stopper });
  launched = [];
  terminals = fakeTerminals(true);
  const launcher: TerminalLauncher = {
    launch: async (cmd, cwd) => {
      launched.push(cmd);
      void cwd;
      return PANE;
    },
    look: async () => ({ screen: PROMPT, exited: false }),
    close: async () => {},
    release: async () => {},
  };
  const sent = new SentMessages(undefined, undefined, undefined, db);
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
    broker,
    claudeBin,
    terminal: launcher,
    typeOps: terminals.ops,
    stopper,
    config,
    presence: { get: () => ({ present: false }), noteLocalActivity() {} },
  } as unknown as RpcDeps);
});

describe("a chat whose process went down with the computer", () => {
  test("stays listed, idle, with its name and pin, and takes a message", async () => {
    saved();
    sweep();
    const s = registry.get(ID);
    expect(s).toMatchObject({ status: "idle", idleStopped: true, canReceive: true, name: "My chat" });
    expect(s?.pinnedAt).toBe(5);
    const snapshot = (await call("sync", { sinceSeq: 0 })).result.snapshot;
    expect(snapshot.sessions.find((x: { id: string }) => x.id === ID)).toMatchObject({
      status: "idle",
      idleStopped: true,
      canReceive: true,
    });
  });

  test("a message continues it once, in a terminal of Relay's own, and the chat is no longer kept", async () => {
    saved();
    sweep();
    const refused = await call("session.send", { sessionId: ID, text: "go on" });
    expect(refused.error).toMatchObject({ code: "not_found", canResume: true });
    const [a, b] = await Promise.all([
      call("session.resume", { sessionId: ID, text: "one" }),
      call("session.resume", { sessionId: ID, text: "two" }),
    ]);
    expect("result" in a && "result" in b).toBe(true);
    expect(launched).toHaveLength(1);
    expect(launched[0]).toContain("--resume");
    expect(terminals.typed).toEqual(["pty:one", "pty:two"]);
    expect(registry.get(ID)?.idleStopped).toBeUndefined();
  });

  test("the turn open at the power loss ends as failed with its text, and its prompts close", async () => {
    saved();
    openTurn();
    broker.open({ session_id: ID, tool_name: "Bash", tool_input: { command: "ls" } } as never);
    expect(broker.listOpen(ID)).toHaveLength(1);
    sweep();
    expect(broker.listOpen(ID)).toHaveLength(0);
    const turns = db
      .query("SELECT id, failed, stopped, ended_at, full_text FROM turns ORDER BY id")
      .all() as {
      id: string;
      failed: number;
      ended_at: number | null;
      full_text: string | null;
    }[];
    expect(turns[0]).toMatchObject({ id: "t0", failed: 0, full_text: "answer" });
    expect(turns[1]).toMatchObject({ id: "t1", failed: 1 });
    expect(turns[1]?.ended_at).not.toBeNull();
    expect(registry.get(ID)?.status).toBe("idle");
  });

  test("is found the same way by the reconcile, with and without the ledger", async () => {
    saved();
    await registry.reconcile(claudeBin);
    expect(registry.get(ID)).toMatchObject({ status: "idle", idleStopped: true });

    db = openDb(":memory:");
    const events = new EventLog(db);
    registry = new Registry(db, events);
    registry.useLedger(new SessionLedger());
    saved();
    // The ledger ends a session only after several snapshots without it.
    for (let i = 0; i < 4; i++) await registry.reconcile(claudeBin);
    expect(registry.get(ID)).toMatchObject({ status: "idle", idleStopped: true });
    await registry.reconcile(claudeBin);
    expect(registry.get(ID)).toMatchObject({ status: "idle", idleStopped: true });
  });

  test("still ends without a conversation on disk", () => {
    saved(ID, { transcript: false });
    sweep();
    expect(registry.get(ID)).toMatchObject({ status: "ended", endReason: "closed" });
  });

  test("a chat closed after the boot, or a helper restarted without a reboot, still ends", () => {
    saved(ID, { updatedAt: BOOT + 5_000 });
    sweep();
    expect(registry.get(ID)).toMatchObject({ status: "ended", endReason: "closed" });
  });

  test("a chat resumed after the boot but not used yet ends when its process dies without a hook", () => {
    saved(ID, { updatedAt: BEFORE });
    db.query("INSERT INTO session_pid_starts (session_id, pid_start) VALUES (?, ?)").run(ID, BOOT + 5_000);
    sweep();
    expect(registry.get(ID)).toMatchObject({ status: "ended", endReason: "closed" });
  });

  test("a kept chat, resumed and then closed, ends", () => {
    saved();
    sweep();
    expect(registry.get(ID)?.idleStopped).toBe(true);
    db.query("DELETE FROM idle_stopped_sessions WHERE session_id = ?").run(ID);
    db.query("UPDATE sessions SET pid = ?, status = 'working', updated_at = ? WHERE id = ?").run(
      99_999_992,
      BEFORE,
      ID,
    );
    db.query("INSERT INTO session_pid_starts (session_id, pid_start) VALUES (?, ?)").run(ID, BOOT + 9_000);
    sweep();
    expect(registry.get(ID)).toMatchObject({ status: "ended", endReason: "closed" });
  });

  test("a process saved before the boot keeps the chat open however recent its activity", () => {
    saved(ID, { updatedAt: BOOT + 5_000 });
    db.query("INSERT INTO session_pid_starts (session_id, pid_start) VALUES (?, ?)").run(ID, BEFORE);
    sweep();
    expect(registry.get(ID)).toMatchObject({ idleStopped: true });
  });

  test("the same holds with Linux-style starts", () => {
    const key = (n: number) => n * 1e11;
    setProcessReader({ startTime: () => null, bootTime: () => BOOT, bootKey: () => 0xbbbb });
    saved(ID, { updatedAt: BEFORE });
    db.query("INSERT INTO session_pid_starts (session_id, pid_start) VALUES (?, ?)").run(
      ID,
      key(0xbbbb) + 5_000,
    );
    sweep();
    expect(registry.get(ID)).toMatchObject({ status: "ended", endReason: "closed" });
    const other = "8d2e3f40-aaaa-bbbb-cccc-ddddeeeeffff";
    saved(other, { updatedAt: BEFORE });
    db.query("INSERT INTO session_pid_starts (session_id, pid_start) VALUES (?, ?)").run(
      other,
      key(0xaaaa) + 5_000,
    );
    sweep();
    expect(registry.get(other)?.idleStopped).toBe(true);
  });

  test("a chat the person resumed first is taken over by that process: no kept row, no second terminal", async () => {
    saved();
    sweep();
    registry.touch(ID, { cwd: work, env: { claudePid: process.pid } });
    expect(registry.get(ID)?.idleStopped).toBeUndefined();
    expect(sessionAlive(registry.get(ID) as never)).toBe(true);
    const res = await call("session.resume", { sessionId: ID, text: "again" });
    expect(res.error).toMatchObject({ code: "conflict" });
    expect(launched).toHaveLength(0);
    expect(registry.list().filter((s) => s.id === ID)).toHaveLength(1);
  });

  test("a late hook from a process of the old boot ends nothing", async () => {
    saved();
    sweep();
    const hooks = new HookHandler({
      db,
      events: new EventLog(db),
      registry,
      broker,
      presence: { noteLocalActivity() {}, get: () => ({ present: false }) } as never,
      config: { previewChars: 600 } as RelayConfig,
      stopper,
    });
    await hooks.handle(
      {
        payload: { hook_event_name: "SessionEnd", session_id: ID, cwd: work, reason: "other" },
        env: {},
      } as never,
      new AbortController().signal,
    );
    expect(registry.get(ID)).toMatchObject({ status: "idle", idleStopped: true });
  });

  test("End chat from the phone ends it", async () => {
    saved();
    sweep();
    const res = await call("session.end", { sessionId: ID });
    expect(res.error).toBeUndefined();
    expect(registry.get(ID)?.status).toBe("ended");
  });
});

describe("a restart or shutdown that ran its hooks before the helper stopped", () => {
  const ended = (id: string, reason: string, at: number, extra = "") => {
    saved(id, { status: "ended" });
    db.query("UPDATE sessions SET ended_at = ? WHERE id = ?").run(at, id);
    db.query("INSERT INTO session_end_reasons (session_id, reason) VALUES (?, ?)").run(id, reason);
    if (extra) db.query("UPDATE session_links SET replaced_by = ? WHERE session_id = ?").run(extra, id);
  };

  test("chats ended in the last minutes before the helper stopped come back; deliberate ends and older ones stay ended", () => {
    const stopped = BEFORE + 1_000_000;
    ended("a1000000-aaaa-bbbb-cccc-ddddeeeeffff", "other", stopped - 3_000);
    ended("a2000000-aaaa-bbbb-cccc-ddddeeeeffff", "closed", stopped - 10_000);
    ended("b1000000-aaaa-bbbb-cccc-ddddeeeeffff", "exit", stopped - 3_000);
    ended("b2000000-aaaa-bbbb-cccc-ddddeeeeffff", "logout", stopped - 3_000);
    ended("b3000000-aaaa-bbbb-cccc-ddddeeeeffff", "stopped", stopped - 3_000);
    ended("b4000000-aaaa-bbbb-cccc-ddddeeeeffff", "other", stopped - 3_600_000);
    expect(registry.reviveAfterReboot(stopped)).toBe(2);
    for (const id of ["a1000000-aaaa-bbbb-cccc-ddddeeeeffff", "a2000000-aaaa-bbbb-cccc-ddddeeeeffff"])
      expect(registry.get(id)).toMatchObject({ status: "idle", idleStopped: true });
    for (const id of [
      "b1000000-aaaa-bbbb-cccc-ddddeeeeffff",
      "b2000000-aaaa-bbbb-cccc-ddddeeeeffff",
      "b3000000-aaaa-bbbb-cccc-ddddeeeeffff",
      "b4000000-aaaa-bbbb-cccc-ddddeeeeffff",
    ])
      expect(registry.get(id)?.status).toBe("ended");
  });

  test("nothing changes when the helper last ran after the boot", () => {
    ended("a1000000-aaaa-bbbb-cccc-ddddeeeeffff", "other", BOOT + 10_000);
    expect(registry.reviveAfterReboot(BOOT + 20_000)).toBe(0);
    expect(registry.get("a1000000-aaaa-bbbb-cccc-ddddeeeeffff")?.status).toBe("ended");
  });

  test("a chat with no conversation on disk stays ended", () => {
    saved("a1000000-aaaa-bbbb-cccc-ddddeeeeffff", { status: "ended", transcript: false });
    db.query("UPDATE sessions SET ended_at = ? WHERE id = 'a1'").run(BEFORE);
    db.query("INSERT INTO session_end_reasons (session_id, reason) VALUES ('a1', 'other')").run();
    expect(registry.reviveAfterReboot(BEFORE + 1000)).toBe(0);
  });
});

describe("a session whose process and inbox are gone", () => {
  /** A live row with its turn open, a socket nothing listens on and a pid nothing runs. */
  function dead(status = "working") {
    saved(ID, { status });
    registry.resolveChannel(ID, { socket: join(work, "gone.sock"), token: "t", claudePid: 99_999_991 });
    openTurn();
  }
  const listing = (rows: unknown[]) =>
    writeFileSync(claudeBin, `#!/bin/sh\necho '${JSON.stringify(rows)}'\n`);

  test("ends on the next look though `claude agents` still lists it as working", async () => {
    listing([{ sessionId: ID, kind: "background", cwd: work, state: "working" }]);
    registry.useLedger(new SessionLedger());
    dead();
    await registry.reconcile(claudeBin);
    expect(registry.get(ID)).toMatchObject({ status: "idle", idleStopped: true, socketPath: null });
  });

  test("is left alone while the look lists it with a process", async () => {
    listing([{ sessionId: ID, cwd: work, pid: process.pid, status: "busy" }]);
    registry.useLedger(new SessionLedger());
    dead();
    await registry.reconcile(claudeBin);
    expect(registry.get(ID)?.idleStopped).toBeUndefined();
    expect(registry.get(ID)?.status).not.toBe("ended");
  });

  test("shows no background work, to phones or after a helper restart", () => {
    resetBackground();
    const events = new EventLog(db);
    registry = new Registry(db, events);
    const tracker = new BackgroundTracker(events);
    dead("idle");
    tracker.stopped(ID, [{ id: "b1", type: "shell", status: "running", command: "sleep 100" }]);
    expect(backgroundOf(ID)).toHaveLength(1);
    registry.sweepDead();
    expect(backgroundOf(ID)).toHaveLength(0);
    const shown = publicSession(registry.get(ID) as SessionRecord);
    expect(shown).toMatchObject({ status: "idle", idleStopped: true });
    expect(shown.background).toBeUndefined();
    expect(shown.turnId).toBeUndefined();
  });

  test("Stop says there is nothing to stop, not that the session is out of reach", async () => {
    dead();
    const res = await call("session.interrupt", { sessionId: ID });
    expect(res.error?.code).toBe("conflict");
    expect(registry.get(ID)?.idleStopped).toBe(true);
  });

  test("a message that finds it dead is refused as one that can continue the chat", async () => {
    dead("idle");
    terminals.ops.routes = () => [];
    const res = await call("session.send", { sessionId: ID, text: "go on" });
    expect(res.error).toMatchObject({ code: "not_found", canResume: true });
  });

  test("Continue starts it with no message, and one typed meanwhile follows without a second start", async () => {
    dead("idle");
    registry.sweepDead();
    const opened = call("session.openChat", { sessionId: ID, chatId: ID });
    // What the phone does: the send is refused as one that can continue, and resume follows the start.
    expect((await call("session.send", { sessionId: ID, text: "x" })).error).toMatchObject({
      canResume: true,
    });
    const sentNow = await call("session.resume", { sessionId: ID, text: "typed meanwhile" });
    expect((await opened).result).toEqual({ sessionId: ID });
    expect(sentNow.result).toBeDefined();
    expect(launched).toHaveLength(1);
    expect(terminals.typed).toEqual(["pty:typed meanwhile"]);
    expect(registry.get(ID)?.idleStopped).toBeUndefined();
  });

  test("Continue finds a conversation filed outside the chat's folder", async () => {
    saved(ID, { status: "idle", transcript: false });
    const folder = join(process.env.HOME as string, ".claude", "projects", "-another-folder");
    mkdirSync(folder, { recursive: true });
    const elsewhere = join(folder, `${ID}.jsonl`);
    writeFileSync(elsewhere, "{}\n");
    db.query("UPDATE sessions SET transcript = ? WHERE id = ?").run(elsewhere, ID);
    registry.sweepDead();
    const opened = await call("session.openChat", { sessionId: ID, chatId: ID });
    expect(opened.result).toEqual({ sessionId: ID });
    expect(launched).toHaveLength(1);
  });
});
