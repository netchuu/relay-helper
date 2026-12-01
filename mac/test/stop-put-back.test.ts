import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { type HookEnv, Registry } from "../src/daemon/registry.ts";
import { stopWaitsForSend, TurnStopper } from "../src/daemon/stop.ts";

// A Stop right after a send: Claude Code puts the prompt back in its box and writes no marker. The pane screens
// are from a real Claude Code 2.1.333 in tmux, captured after the Esc.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  clearDraftKept("s1");
  forgetHeld("s1");
});

const screenFile = (name: string) => readFileSync(join(import.meta.dir, "fixtures/screens", name), "utf8");
const PUT_BACK_AT_ONCE = screenFile("claude-2.1.333-stop-put-back-at-once.txt");
const PUT_BACK_AFTER_1S = screenFile("claude-2.1.333-stop-put-back-after-1s.txt");
const EMPTY_BOX = PUT_BACK_AT_ONCE.replace("❯ write a long poem about the sea", "❯");
const BOX_CLEARED = PUT_BACK_AT_ONCE.replace(/^❯.*$/m, "❯");
const PROMPT = "write a long poem about the sea";
const TMUX: HookEnv = { tmux: "/tmp/tmux.sock,1,0", tmuxPane: "%1", claudePid: 4242 };

/** A tmux session whose pane shows `shown` once Esc was pressed (before it, the box is empty). */
function setup(shown: string, escapedAtTheMac = false) {
  const dir = mkdtempSync(join(tmpdir(), "relay-putback-"));
  dirs.push(dir);
  const transcript = join(dir, "t.jsonl");
  writeFileSync(transcript, "");
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  const broker = new Broker(db, events, () => {});
  const seen: RelayEvent[] = [];
  events.subscribe((e) => seen.push(e));
  const config = { previewChars: 600, preferTyping: true } as RelayConfig;
  let escaped = escapedAtTheMac;
  const keys: KeyOps = {
    pty: async () => ({ ok: false, reason: "not_foreground" }),
    tmux: async () => {
      escaped = true;
    },
    tmuxScreen: async () => (escaped ? shown : EMPTY_BOX),
    tmuxPaneTty: async () => "/dev/ttys010",
    routes: () => [],
    ttyOf: async () => "/dev/ttys010",
    inFront: async () => true,
    app: async () => false,
  };
  // The marker wait is long on purpose: a stop that waited for it would fail the timing checks.
  const stopper = new TurnStopper({
    db,
    events,
    registry,
    broker,
    config,
    keys,
    timing: { graceMs: 5, markerMs: 5000, inboxMs: 50, pollMs: 10, repeatMs: 2000 },
    transcriptPath: () => transcript,
  });
  const presence = { noteLocalActivity: () => {}, get: () => ({ present: false }) } as never;
  const hooks = new HookHandler({ db, events, registry, broker, presence, config, stopper });
  const hook = (event: string, fields: Record<string, unknown> = {}) =>
    hooks.handle(
      {
        payload: { hook_event_name: event, session_id: "s1", cwd: dir, ...fields },
        env: TMUX,
      } as HookEnvelope,
      new AbortController().signal,
    );
  const turnsLeft = () => db.query("SELECT id FROM turns WHERE session_id = 's1'").all();
  const done = () => seen.filter((e) => e.type === "turn.done").map((e) => (e as { turn: Turn }).turn);
  return { db, events, registry, broker, stopper, config, hook, transcript, turnsLeft, done, presence };
}

for (const [name, screen] of [
  ["right after the send", PUT_BACK_AT_ONCE],
  ["a second after the send", PUT_BACK_AFTER_1S],
] as const) {
  test(`Stop ${name}: the prompt goes back, in well under a second, and no turn is left`, async () => {
    const s = setup(screen);
    await s.hook("SessionStart");
    await s.hook("UserPromptSubmit", { prompt: PROMPT });
    const started = Date.now();
    const result = await s.stopper.interrupt("s1", "d");
    expect(Date.now() - started).toBeLessThan(1000);
    expect(result).toMatchObject({ via: "tmux", putBack: true });
    expect(s.done()).toMatchObject([{ prompt: PROMPT, stopped: true, putBack: true, failed: false }]);
    expect(s.turnsLeft()).toEqual([]);
    expect(s.registry.get("s1")?.status).toBe("idle");
    // A Stop hook that follows records nothing either.
    await s.hook("Stop", { last_assistant_message: "" });
    expect(s.turnsLeft()).toEqual([]);
  });
}

test("Stop after the first token: the marker ends the turn as stopped, with what Claude wrote", async () => {
  const s = setup(EMPTY_BOX);
  await s.hook("SessionStart");
  await s.hook("UserPromptSubmit", { prompt: PROMPT });
  const at = Date.now();
  const entry = (o: object) => JSON.stringify({ timestamp: new Date(at + 50).toISOString(), ...o });
  writeFileSync(
    s.transcript,
    `${[
      entry({ type: "user", message: { content: PROMPT } }),
      entry({ type: "assistant", message: { content: [{ type: "text", text: "The sea," }] } }),
      entry({
        type: "user",
        message: { content: [{ type: "text", text: "[Request interrupted by user]\n" }] },
      }),
    ].join("\n")}\n`,
  );
  const result = await s.stopper.interrupt("s1", "d");
  expect(result.putBack).toBeUndefined();
  expect(s.done()).toMatchObject([{ prompt: PROMPT, stopped: true, summary: "The sea," }]);
  expect(s.done()[0]?.putBack).toBeUndefined();
  expect(s.turnsLeft()).toHaveLength(1);
});

test("Stop while the message is still being typed waits for its turn, then takes the prompt back", async () => {
  const s = setup(PUT_BACK_AT_ONCE);
  await s.hook("SessionStart");
  // Typing takes 150 ms, and the prompt hook comes 100 ms after it.
  const typing = Bun.sleep(150).then(() => {
    setTimeout(() => void s.hook("UserPromptSubmit", { prompt: PROMPT }), 100);
  });
  const started = Date.now();
  await stopWaitsForSend(s.registry, "s1", typing, () => Date.now(), { typing: 2000, turn: 2000 });
  expect(s.registry.get("s1")?.status).toBe("working");
  const result = await s.stopper.interrupt("s1", "d");
  expect(result).toMatchObject({ via: "tmux", putBack: true });
  expect(Date.now() - started).toBeLessThan(1000);
  expect(s.turnsLeft()).toEqual([]);
});

test("Stop with no message typed lately doesn't wait", async () => {
  const s = setup(EMPTY_BOX);
  await s.hook("SessionStart");
  const started = Date.now();
  await stopWaitsForSend(s.registry, "s1", undefined, () => undefined, { typing: 2000, turn: 2000 });
  await stopWaitsForSend(s.registry, "s1", undefined, () => Date.now() - 10_000, {
    typing: 2000,
    turn: 2000,
  });
  expect(Date.now() - started).toBeLessThan(200);
});

const userEntry = (prompt: string) =>
  `${JSON.stringify({ type: "user", timestamp: new Date().toISOString(), message: { content: prompt } })}\n`;

test("A working turn whose prompt is back in the box is left alone until the session reports idle", async () => {
  const s = setup(PUT_BACK_AT_ONCE, true);
  await s.hook("SessionStart");
  await s.hook("UserPromptSubmit", { prompt: PROMPT });
  s.stopper.endLeftover();
  await Bun.sleep(50);
  expect(s.done()).toEqual([]);
  expect(s.registry.get("s1")?.status).toBe("working");
});

test("The agents snapshot reports the session idle at once: a later sweep still ends the turn as put back", async () => {
  const s = setup(BOX_CLEARED, true);
  await s.hook("SessionStart");
  await s.hook("UserPromptSubmit", { prompt: PROMPT });
  writeFileSync(s.transcript, userEntry(PROMPT));
  s.registry.setStatus("s1", "idle");
  s.stopper.endLeftover();
  expect(s.turnsLeft()).toHaveLength(1);
  await Bun.sleep(1100);
  s.stopper.endLeftover();
  expect(s.done()).toMatchObject([{ prompt: PROMPT, stopped: true, putBack: true }]);
  expect(s.turnsLeft()).toEqual([]);
});

test("A session only the snapshot calls idle ends its unanswered turn as put back", async () => {
  const s = setup(BOX_CLEARED, true);
  await s.hook("SessionStart");
  await s.hook("UserPromptSubmit", { prompt: PROMPT });
  writeFileSync(s.transcript, userEntry(PROMPT));
  await Bun.sleep(1100);
  s.stopper.endLeftover(["s1"]);
  expect(s.done()).toMatchObject([{ prompt: PROMPT, stopped: true, putBack: true }]);
  expect(s.turnsLeft()).toEqual([]);
});

test("Working, same text typed again, empty transcript: nothing ends without an idle report", async () => {
  const s = setup(PUT_BACK_AT_ONCE, true);
  await s.hook("SessionStart");
  await s.hook("UserPromptSubmit", { prompt: PROMPT });
  s.stopper.endLeftover();
  s.stopper.endLeftover();
  await Bun.sleep(50);
  expect(s.turnsLeft()).toHaveLength(1);
});

test("An idle session whose turn was answered keeps the answer's turn", async () => {
  const s = setup(BOX_CLEARED, true);
  await s.hook("SessionStart");
  await s.hook("UserPromptSubmit", { prompt: PROMPT });
  writeFileSync(
    s.transcript,
    userEntry(PROMPT) +
      `${JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), message: { content: [{ type: "text", text: "The sea," }] } })}\n`,
  );
  s.registry.setStatus("s1", "idle");
  await Bun.sleep(1100);
  s.stopper.endLeftover();
  expect(s.done().filter((t) => t.putBack)).toEqual([]);
});

test("A Stop carrying the prompt_id of a put-back prompt records no turn", async () => {
  const s = setup(PUT_BACK_AT_ONCE);
  await s.hook("SessionStart");
  await s.hook("UserPromptSubmit", { prompt: PROMPT, prompt_id: "p1" });
  await s.stopper.interrupt("s1", "d");
  expect(s.done()).toHaveLength(1);
  await s.hook("Stop", { prompt_id: "p1", last_assistant_message: "" });
  expect(s.done()).toHaveLength(1);
  expect(s.turnsLeft()).toEqual([]);
});

test("An open turn older than a day still ends when its transcript shows Esc", async () => {
  const s = setup(BOX_CLEARED, true);
  await s.hook("SessionStart");
  await s.hook("UserPromptSubmit", { prompt: PROMPT });
  s.db.query("UPDATE turns SET started_at = ? WHERE session_id = 's1'").run(Date.now() - 25 * 3_600_000);
  writeFileSync(
    s.transcript,
    `${JSON.stringify({ type: "user", timestamp: new Date(Date.now() - 25 * 3_600_000).toISOString(), message: { role: "user", content: PROMPT } })}\n` +
      `${JSON.stringify({ type: "user", timestamp: new Date().toISOString(), message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } })}\n`,
  );
  s.registry.setStatus("s1", "idle");
  s.stopper.endLeftover();
  expect(s.done()).toMatchObject([{ stopped: true }]);
});
