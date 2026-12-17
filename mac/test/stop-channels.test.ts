import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InterruptResult, InterruptVia, RelayEvent, Turn } from "../../protocol/index.ts";
import type { RelayConfig } from "../src/config.ts";
import { Broker } from "../src/daemon/broker.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { type HookEnvelope, HookHandler } from "../src/daemon/hooks.ts";
import { clearDraftKept, type KeyOps, STOP_MESSAGE } from "../src/daemon/inject.ts";
import { type HookEnv, Registry } from "../src/daemon/registry.ts";
import { TurnStopper } from "../src/daemon/stop.ts";
import { agentsReport } from "./support/daemon.ts";

// Stop goes out through whichever channel the session has, and the turn ends the same way for each: when the
// transcript shows it. The fakes only differ in how the key or message arrives.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  clearDraftKept("s1");
});

const PROMPT = "Rewrite the checkout";
const kinds: { name: string; via: InterruptVia; env: HookEnv; esc: boolean }[] = [
  {
    name: "relay shell",
    via: "pty",
    env: { pty: "/tmp/pty.sock", ptyToken: "p", claudePid: 4242 },
    esc: true,
  },
  {
    name: "tmux",
    via: "tmux",
    env: { tmux: "/tmp/tmux.sock,1,0", tmuxPane: "%1", claudePid: 4242 },
    esc: true,
  },
  { name: "iTerm2 tab", via: "iterm", env: { termProgram: "iTerm.app", claudePid: 4242 }, esc: true },
  { name: "inbox", via: "inbox", env: { socket: "/tmp/cc.sock", token: "t", claudePid: 4242 }, esc: false },
];

function setup(env: HookEnv, afterKey: () => void) {
  const dir = mkdtempSync(join(tmpdir(), "relay-stop-channels-"));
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
  const keys: KeyOps = {
    pty: async () => {
      afterKey();
      return { ok: true };
    },
    tmux: async () => afterKey(),
    inFront: async () => true,
    routes: (t) => (t === "iTerm.app" ? ["iterm"] : []),
    app: async () => {
      afterKey();
      return true;
    },
    ttyOf: async () => "/dev/ttys009",
  };
  const sent: string[] = [];
  const stopper = new TurnStopper({
    db,
    events,
    registry,
    broker,
    config,
    keys,
    inbox: async (_p, _t, text) => {
      sent.push(text);
      afterKey();
    },
    timing: { markerMs: 400, inboxMs: 400, pollMs: 10, repeatMs: 2000 },
    transcriptPath: () => transcript,
  });
  const presence = { noteLocalActivity: () => {}, get: () => ({ present: false }) } as never;
  const hooks = new HookHandler({ db, events, registry, broker, presence, config, stopper });
  const hook = (event: string, fields: Record<string, unknown> = {}) =>
    hooks.handle(
      { payload: { hook_event_name: event, session_id: "s1", cwd: dir, ...fields }, env } as HookEnvelope,
      new AbortController().signal,
    );
  const entry = (o: object) => `${JSON.stringify({ timestamp: new Date().toISOString(), ...o })}\n`;
  const prompt = () => entry({ type: "user", message: { content: PROMPT } });
  const answer = () =>
    entry({ type: "assistant", message: { content: [{ type: "text", text: "Partial." }] } });
  const marker = () =>
    entry({
      type: "user",
      message: { content: [{ type: "text", text: "[Request interrupted by user]\n" }] },
    });
  const done = () => seen.filter((e) => e.type === "turn.done").map((e) => (e as { turn: Turn }).turn);
  const rows = () => db.query("SELECT id FROM turns WHERE session_id = 's1'").all();
  return { registry, stopper, hook, transcript, sent, prompt, answer, marker, done, rows, broker };
}

/** What every route reports besides how it got there. */
const outcome = (r: InterruptResult, t: Turn[]) => ({
  turnId: r.turnId !== null,
  putBack: r.putBack === true,
  turns: t.map((x) => ({ prompt: x.prompt, summary: x.summary, stopped: x.stopped, putBack: x.putBack })),
});

for (const k of kinds) {
  test(`${k.name}: Stop ends the turn the transcript shows interrupted, with what Claude wrote`, async () => {
    let s: ReturnType<typeof setup>;
    s = setup(k.env, () => writeFileSync(s.transcript, s.prompt() + s.answer() + s.marker()));
    await s.hook("SessionStart");
    await s.hook("UserPromptSubmit", { prompt: PROMPT });
    const result = await s.stopper.interrupt("s1", "d");
    expect(result.via).toBe(k.via);
    expect(outcome(result, s.done())).toEqual({
      turnId: true,
      putBack: false,
      turns: [{ prompt: PROMPT, summary: "Partial.", stopped: true, putBack: undefined }],
    });
    if (k.esc) expect(s.registry.get("s1")?.status).toBe("idle");
  });

  test(`${k.name}: no interrupt in the transcript, the turn stays open`, async () => {
    const s = setup(k.env, () => {});
    await s.hook("SessionStart");
    await s.hook("UserPromptSubmit", { prompt: PROMPT });
    const result = await s.stopper.interrupt("s1", "d");
    expect(result.turnId).toBeNull();
    expect(s.done()).toEqual([]);
    expect(s.rows()).toHaveLength(1);
  });

  if (k.esc)
    test(`${k.name}: Esc right after the send puts the prompt back and leaves no turn`, async () => {
      let s: ReturnType<typeof setup>;
      s = setup(k.env, () => {
        writeFileSync(s.transcript, s.prompt());
        setTimeout(() => agentsReport(s.registry, "s1", "idle"), 20);
      });
      await s.hook("SessionStart");
      await s.hook("UserPromptSubmit", { prompt: PROMPT });
      const result = await s.stopper.interrupt("s1", "d");
      expect(result.via).toBe(k.via);
      expect(outcome(result, s.done())).toEqual({
        turnId: true,
        putBack: true,
        turns: [{ prompt: PROMPT, summary: "", stopped: true, putBack: true }],
      });
      expect(s.rows()).toEqual([]);
    });
}

test("a prompt waiting on the Mac: Stop denies it and the turn ends the same way", async () => {
  const env = kinds[1]?.env as HookEnv;
  let s: ReturnType<typeof setup>;
  s = setup(env, () => {});
  await s.hook("SessionStart");
  await s.hook("UserPromptSubmit", { prompt: PROMPT });
  writeFileSync(s.transcript, s.prompt() + s.answer() + s.marker());
  const reply = s.hook("PermissionRequest", { tool_name: "Bash", tool_input: { command: "rm -rf build" } });
  const result = await s.stopper.interrupt("s1", "d");
  await reply;
  expect(result.via).toBe("prompt");
  expect(outcome(result, s.done())).toEqual({
    turnId: true,
    putBack: false,
    turns: [{ prompt: PROMPT, summary: "Partial.", stopped: true, putBack: undefined }],
  });
});

test("the inbox sends the stop message word for word", async () => {
  const s = setup(kinds[3]?.env as HookEnv, () => {});
  await s.hook("SessionStart");
  await s.hook("UserPromptSubmit", { prompt: PROMPT });
  await s.stopper.interrupt("s1", "d");
  expect(s.sent).toEqual([STOP_MESSAGE]);
});

const ptyEnv = kinds[0]?.env as HookEnv;

test("Esc gets no turn end, the session goes idle, a new send follows: the stopped turn keeps its answers", async () => {
  let s: ReturnType<typeof setup>;
  s = setup(ptyEnv, () => writeFileSync(s.transcript, s.prompt() + s.answer()));
  await s.hook("SessionStart");
  await s.hook("UserPromptSubmit", { prompt: PROMPT });
  const result = await s.stopper.interrupt("s1", "d");
  expect(result.turnId).toBeNull();
  expect(s.done()).toEqual([]);
  agentsReport(s.registry, "s1", "idle");
  await s.hook("UserPromptSubmit", { prompt: "Next question" });
  s.stopper.endLeftover(["s1"]);
  expect(s.done().map((t) => ({ prompt: t.prompt, summary: t.summary, stopped: t.stopped }))).toEqual([
    { prompt: PROMPT, summary: "Partial.", stopped: true },
  ]);
  expect(s.done()[0]?.replaced).toBeUndefined();
});

test("Esc gets no turn end and the session is idle by then: the turn ends stopped at once", async () => {
  let s: ReturnType<typeof setup>;
  s = setup(ptyEnv, () => {
    writeFileSync(s.transcript, s.prompt() + s.answer());
    setTimeout(() => agentsReport(s.registry, "s1", "idle"), 20);
  });
  await s.hook("SessionStart");
  await s.hook("UserPromptSubmit", { prompt: PROMPT });
  const result = await s.stopper.interrupt("s1", "d");
  expect(result.turnId).not.toBeNull();
  expect(s.done().map((t) => ({ summary: t.summary, stopped: t.stopped }))).toEqual([
    { summary: "Partial.", stopped: true },
  ]);
});
