import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RelayEvent, Turn } from "../../protocol/index.ts";
import type { RelayConfig } from "../src/config.ts";
import { Broker } from "../src/daemon/broker.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { forgetHeld } from "../src/daemon/held.ts";
import { type HookEnvelope, HookHandler } from "../src/daemon/hooks.ts";
import { clearDraftKept, type KeyOps } from "../src/daemon/inject.ts";
import { SessionLedger } from "../src/daemon/ledger.ts";
import { type HookEnv, Registry } from "../src/daemon/registry.ts";
import { TurnStopper } from "../src/daemon/stop.ts";

// Claude Code fires no Stop hook after an Esc, and reports a session with a background task as busy: the chat
// must still be idle once the Stop ended the turn.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  clearDraftKept("s1");
  forgetHeld("s1");
});

const TMUX: HookEnv = { tmux: "/tmp/tmux.sock,1,0", tmuxPane: "%1", claudePid: 4242 };

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "relay-stop-bg-"));
  dirs.push(dir);
  const transcript = join(dir, "t.jsonl");
  writeFileSync(transcript, "");
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  const ledger = new SessionLedger();
  registry.useLedger(ledger);
  const broker = new Broker(db, events, () => {});
  const seen: RelayEvent[] = [];
  events.subscribe((e) => seen.push(e));
  const config = { previewChars: 600, preferTyping: true } as RelayConfig;
  const presses: string[] = [];
  const keys: KeyOps = {
    pty: async () => ({ ok: false, reason: "not_foreground" }),
    tmux: async () => {
      presses.push("esc");
      // Claude Code writes the marker when Esc lands.
      writeFileSync(
        transcript,
        `${userEntry("run the build")}${userEntry("[Request interrupted by user for tool use]")}`,
      );
    },
    tmuxPaneTty: async () => "/dev/ttys010",
    routes: () => [],
    ttyOf: async () => "/dev/ttys010",
    inFront: async () => true,
    app: async () => false,
  };
  const stopper = new TurnStopper({
    db,
    events,
    registry,
    broker,
    config,
    keys,
    timing: { markerMs: 300, inboxMs: 50, pollMs: 10, repeatMs: 2000 },
    transcriptPath: () => transcript,
    screen: async () => null,
  });
  const presence = { noteLocalActivity: () => {}, get: () => ({ present: false }) } as never;
  const hooks = new HookHandler({ db, events, registry, broker, presence, config, stopper, ledger });
  const hook = (event: string, fields: Record<string, unknown> = {}) =>
    hooks.handle(
      {
        payload: { hook_event_name: event, session_id: "s1", cwd: dir, ...fields },
        env: TMUX,
      } as HookEnvelope,
      new AbortController().signal,
    );
  const done = () => seen.filter((e) => e.type === "turn.done").map((e) => (e as { turn: Turn }).turn);
  return { registry, ledger, stopper, hook, done, presses };
}

const userEntry = (prompt: string) =>
  `${JSON.stringify({ type: "user", timestamp: new Date().toISOString(), message: { content: prompt } })}\n`;

const busy = [{ sessionId: "s1", pid: 4242, kind: "interactive", status: "busy" } as never];

async function working() {
  const s = setup();
  await s.hook("SessionStart");
  await s.hook("UserPromptSubmit", { prompt: "run the build" });
  await s.hook("PreToolUse", { tool_name: "Bash", tool_input: { command: "sleep 600 &" } });
  return s;
}

test("a stopped chat stays idle while Claude Code reports a background task as busy", async () => {
  const s = await working();
  const result = await s.stopper.interrupt("s1", "d");
  expect(result.turnId).not.toBeNull();
  expect(s.done()).toMatchObject([{ stopped: true }]);
  expect(s.registry.get("s1")?.status).toBe("idle");
  s.ledger.snapshot(busy, Date.now() + 1);
  s.registry.followLedger(["s1"]);
  expect(s.registry.get("s1")?.status).toBe("idle");
});

test("the next prompt after a Stop makes the chat working again, busy snapshot or not", async () => {
  const s = await working();
  await s.stopper.interrupt("s1", "d");
  s.ledger.snapshot(busy, Date.now() + 1);
  s.registry.followLedger(["s1"]);
  await s.hook("UserPromptSubmit", { prompt: "go on" });
  expect(s.registry.get("s1")?.status).toBe("working");
});

test("a Stop pressed on the running turn stops it", async () => {
  const s = await working();
  const open = s.registry.get("s1") && (await s.stopper.interrupt("s1", "d", currentTurn(s)));
  expect(open?.via).toBe("tmux");
  expect(s.presses).toEqual(["esc"]);
});

test("a Stop pressed on a turn that is over presses nothing", async () => {
  const s = await working();
  await expect(Promise.resolve().then(() => s.stopper.interrupt("s1", "d", "t_old"))).rejects.toMatchObject({
    code: "conflict",
  });
  expect(s.presses).toEqual([]);
  expect(s.registry.get("s1")?.status).toBe("working");
});

test("a Stop kept for a turn that ended never hits the next one", async () => {
  const s = await working();
  const first = currentTurn(s);
  await s.stopper.interrupt("s1", "d", first);
  await s.hook("UserPromptSubmit", { prompt: "go on" });
  expect(s.registry.get("s1")?.status).toBe("working");
  s.presses.length = 0;
  await expect(Promise.resolve().then(() => s.stopper.interrupt("s1", "d", first))).rejects.toMatchObject({
    code: "conflict",
  });
  expect(s.presses).toEqual([]);
});

function currentTurn(s: Awaited<ReturnType<typeof working>>): string {
  const row = (s.stopper as unknown as { openTurn(id: string): { id: string } | null }).openTurn("s1");
  if (!row) throw new Error("no open turn");
  return row.id;
}
