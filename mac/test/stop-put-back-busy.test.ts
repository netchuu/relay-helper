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
import { promptIsBack, TurnStopper } from "../src/daemon/stop.ts";

// Esc cancels a request that never answered: the prompt is back in the box, but Claude Code still reports the
// session busy and fires no Stop hook. Only the screen shows the turn is over.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  clearDraftKept("s1");
  forgetHeld("s1");
});

const PROMPT = "[Image #3]Except tips many times";
const TMUX: HookEnv = { tmux: "/tmp/tmux.sock,1,0", tmuxPane: "%1", claudePid: 4242 };
const RULE = "─".repeat(40);
const boxWith = (text: string) =>
  `⏺ Earlier answer.\n\n${RULE}\n❯ ${text}\n${RULE}\n  ⏵⏵ bypass permissions on\n`;

function setup(screen: string | null) {
  const dir = mkdtempSync(join(tmpdir(), "relay-putback-busy-"));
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
  const keys: KeyOps = {
    pty: async () => ({ ok: false, reason: "not_foreground" }),
    tmux: async () => {},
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
    timing: { markerMs: 100, inboxMs: 50, pollMs: 10, repeatMs: 2000 },
    transcriptPath: () => transcript,
    screen: async () => screen,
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
  return { registry, ledger, stopper, hook, transcript, done };
}

const userEntry = (prompt: string) =>
  `${JSON.stringify({ type: "user", timestamp: new Date().toISOString(), message: { content: prompt } })}\n`;

test("Stop on a request that never answered ends the turn as put back though Claude Code still says busy", async () => {
  const s = setup(boxWith(PROMPT));
  await s.hook("SessionStart");
  await s.hook("UserPromptSubmit", { prompt: PROMPT });
  writeFileSync(s.transcript, userEntry(PROMPT));
  expect(s.registry.get("s1")?.status).toBe("working");
  const result = await s.stopper.interrupt("s1", "d");
  expect(result).toMatchObject({ via: "tmux", putBack: true });
  expect(s.done()).toMatchObject([{ prompt: PROMPT, stopped: true, putBack: true }]);
  expect(s.registry.get("s1")?.status).toBe("idle");
  // Claude Code's own list still says busy: the session stays idle.
  s.ledger.snapshot(
    [{ sessionId: "s1", pid: 4242, kind: "interactive", status: "busy" } as never],
    Date.now() + 1,
  );
  s.registry.followLedger(["s1"]);
  expect(s.registry.get("s1")?.status).toBe("idle");
});

test("Stop that left the box empty or holding other text doesn't end the turn", async () => {
  for (const screen of [boxWith(""), boxWith("something else I typed"), null]) {
    const s = setup(screen);
    await s.hook("SessionStart");
    await s.hook("UserPromptSubmit", { prompt: PROMPT });
    writeFileSync(s.transcript, userEntry(PROMPT));
    const result = await s.stopper.interrupt("s1", "d");
    expect(result.putBack).toBeUndefined();
    expect(s.done()).toEqual([]);
    expect(s.registry.get("s1")?.status).toBe("working");
  }
});

test("A long prompt counts as back when the box shows its start", () => {
  const long = `fix the login test ${"and more words ".repeat(20)}`;
  expect(promptIsBack(boxWith("fix the login test and more\n  words and more words"), long)).toBe(true);
  expect(promptIsBack(boxWith("fix the login test [Pasted text #1 +20 lines]"), long)).toBe(true);
  expect(promptIsBack(boxWith("fix"), long)).toBe(false);
  expect(promptIsBack("no prompt box here", long)).toBe(false);
});
