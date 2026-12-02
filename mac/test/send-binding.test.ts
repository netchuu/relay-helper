import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RelayEvent } from "../../protocol/index.ts";
import type { RelayConfig } from "../src/config.ts";
import { Broker } from "../src/daemon/broker.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { HookHandler } from "../src/daemon/hooks.ts";
import type { PresenceMonitor } from "../src/daemon/presence.ts";
import { Registry } from "../src/daemon/registry.ts";
import { SentMessages } from "../src/daemon/sentMessages.ts";
import { resetLiveSteps, StepTracker } from "../src/daemon/steps.ts";

// A phone message binds to the prompt Claude Code reports, in one place: the sends a prompt is made of get its turn.

let setups = 0;

function rig(transcript?: string) {
  resetLiveSteps();
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  const sent = new SentMessages(undefined, undefined, undefined, db, (c) =>
    events.emit({ type: "message.state", ...c }),
  );
  const presence = {
    noteLocalActivity() {},
    get: () => ({ mode: "auto", away: false }),
  } as unknown as PresenceMonitor;
  const hooks = new HookHandler({
    db,
    events,
    registry,
    broker: new Broker(db, events),
    presence,
    config: { previewChars: 600 } as RelayConfig,
    steps: new StepTracker(events, { throttleMs: 0 }),
    sent,
  });
  const seen: RelayEvent[] = [];
  events.subscribe((e) => seen.push(e));
  const sid = `s-bind-${++setups}`;
  let prompts = 0;
  const hook = (event: string, fields: Record<string, unknown> = {}) =>
    hooks.handle(
      {
        payload: {
          hook_event_name: event,
          session_id: sid,
          cwd: "/tmp/bind",
          ...(transcript ? { transcript_path: transcript } : {}),
          ...fields,
        },
        env: {},
      },
      new AbortController().signal,
    );
  return {
    sid,
    sent,
    seen,
    /** What the daemon does for a send: notes the text, then the send's result comes back. */
    send: async (sendId: string, text: string, settle = true) => {
      const result = Promise.resolve({ via: "tmux" as const });
      const tracked = sent.track(sid, sendId, result);
      sent.noteText(sid, text, { delivering: true, sendId });
      if (settle) await tracked;
    },
    prompt: (text: string, promptId = `p${++prompts}`) =>
      hook("UserPromptSubmit", { prompt: text, prompt_id: promptId }),
    stop: (text = "done", promptId?: string) =>
      hook("Stop", { last_assistant_message: text, ...(promptId ? { prompt_id: promptId } : {}) }),
    state: (sendId: string) => sent.state(sid, sendId),
    started: () =>
      seen.filter((e) => e.type === "turn.started") as Extract<RelayEvent, { type: "turn.started" }>[],
    done: () => seen.filter((e) => e.type === "turn.done") as Extract<RelayEvent, { type: "turn.done" }>[],
  };
}

describe("a phone message binds to its prompt", () => {
  test("a typed message starts the turn, and the turn ends it", async () => {
    const r = rig();
    await r.send("m1", "fix the login bug");
    expect(r.state("m1")).toEqual({ state: "typed" });
    await r.prompt("fix the login bug");
    const [turn] = r.started();
    expect(turn?.sendIds).toEqual(["m1"]);
    expect(r.state("m1")).toEqual({ state: "started", turnId: turn?.turnId });
    await r.stop("Fixed.");
    expect(r.done()[0]?.turn.sendIds).toEqual(["m1"]);
    expect(r.state("m1")?.state).toBe("ended");
  });

  test("the prompt's hook can come before the send returns, and the state does not go back", async () => {
    const r = rig();
    await r.send("m1", "fix the login bug", false);
    await r.prompt("fix the login bug");
    expect(r.state("m1")?.state).toBe("started");
    await new Promise((res) => setTimeout(res, 0));
    expect(r.state("m1")?.state).toBe("started");
    expect(r.started()[0]?.sendIds).toEqual(["m1"]);
  });

  test("two messages queued during a turn each bind to their own prompt, in order", async () => {
    const r = rig();
    await r.send("m1", "first thing");
    await r.prompt("first thing", "pa");
    await r.send("m2", "second thing");
    await r.send("m3", "third thing");
    await r.prompt("second thing", "pa");
    await r.prompt("third thing", "pa");
    expect(r.started().map((t) => t.sendIds)).toEqual([["m1"], ["m2"], ["m3"]]);
  });

  test("a message whose turn the next prompt closes counts as ended", async () => {
    const r = rig();
    await r.send("m1", "first thing");
    await r.send("m2", "second thing");
    await r.prompt("first thing");
    await r.prompt("second thing");
    expect(r.state("m1")?.state).toBe("ended");
    expect(r.state("m2")?.state).toBe("started");
  });

  test("messages Claude Code joined into one prompt all bind to that turn", async () => {
    const r = rig();
    await r.send("m1", "rename the file");
    await r.send("m2", "and update the imports");
    await r.prompt("rename the file\n\nand update the imports");
    expect(r.started()[0]?.sendIds).toEqual(["m1", "m2"]);
    expect(r.state("m2")?.state).toBe("started");
  });

  test("the same text sent twice binds once per prompt", async () => {
    const r = rig();
    await r.send("m1", "continue");
    await r.send("m2", "continue");
    await r.prompt("continue");
    await r.stop();
    await r.prompt("continue");
    expect(r.started().map((t) => t.sendIds)).toEqual([["m1"], ["m2"]]);
  });

  test("an older untracked note of the same text does not take a newer message's prompt", async () => {
    const r = rig();
    r.sent.noteText(r.sid, "continue");
    await r.send("m2", "continue");
    await r.prompt("continue");
    expect(r.started().map((t) => t.sendIds)).toEqual([["m2"]]);
    expect(r.sent.pending(r.sid, "continue")).toBe(false);
  });

  test("a prompt typed at the Mac binds to nothing", async () => {
    const r = rig();
    await r.send("m1", "deploy it");
    await r.prompt("run the tests");
    expect(r.started()[0]?.sendIds).toBeUndefined();
    expect(r.state("m1")?.state).toBe("typed");
  });

  test("a Mac prompt that contains a pending message's text binds to nothing", async () => {
    const r = rig();
    await r.send("m1", "ok");
    await r.prompt("look at the book");
    expect(r.started()[0]?.sendIds).toBeUndefined();
    expect(r.state("m1")?.state).toBe("typed");
  });

  test("a Mac prompt that starts with a pending message's text inside a longer word binds to nothing", async () => {
    const r = rig();
    await r.send("m1", "ok");
    await r.prompt("okay, run the tests");
    expect(r.started()[0]?.sendIds).toBeUndefined();
    expect(r.state("m1")?.state).toBe("typed");
  });

  test("a Mac prompt that only begins like a long message binds to nothing", async () => {
    const r = rig();
    await r.send("m1", "please look at the failing test in the parser module and fix it");
    await r.prompt("please look at the failing test in the parser and tell me why");
    expect(r.started()[0]?.sendIds).toBeUndefined();
  });

  test("messages merged into a running turn all end with its Stop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-bind-"));
    try {
      const path = join(dir, "t.jsonl");
      let n = 0;
      let last: string | null = null;
      const add = (entry: Record<string, unknown>) => {
        const uuid = `e${n++}`;
        appendFileSync(
          path,
          `${JSON.stringify({ parentUuid: last, uuid, timestamp: new Date().toISOString(), ...entry })}\n`,
        );
        last = uuid;
      };
      writeFileSync(path, "");
      const r = rig(path);
      await r.send("m1", "essay");
      await r.prompt("essay", "P1");
      add({ type: "user", promptId: "P1", promptSource: "typed", message: { content: "essay" } });
      await Bun.sleep(5);
      await r.send("m2", "A");
      await r.send("m3", "B");
      await r.prompt("A", "P1");
      await r.prompt("B", "P1");
      add({ type: "attachment", attachment: { type: "queued_command", prompt: "A" } });
      add({ type: "attachment", attachment: { type: "queued_command", prompt: "B" } });
      add({
        type: "assistant",
        message: { model: "claude-opus-5-5", content: [{ type: "text", text: "all" }] },
      });
      add({ type: "system", subtype: "stop_hook_summary" });
      await r.stop("all", "P1");
      expect(["m1", "m2", "m3"].map((id) => r.state(id)?.state)).toEqual(["ended", "ended", "ended"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a message with a photo binds to the prompt that shows the image", async () => {
    const r = rig();
    await r.send("m1", 'what is this?\n"/tmp/relay/attachments/a1/photo.png"');
    await r.prompt("what is this? [Image #1]");
    expect(r.started()[0]?.sendIds).toEqual(["m1"]);
    await r.send("m2", '"/tmp/relay/attachments/a2/photo2.png"');
    await r.stop();
    await r.prompt("[Image #1]");
    expect(r.started()[1]?.sendIds).toEqual(["m2"]);
  });

  test("a message taken back by Stop binds again when it is submitted", async () => {
    const r = rig();
    await r.send("m1", "refactor the parser");
    await r.prompt("refactor the parser");
    r.sent.putBack(r.started()[0]?.turnId as string);
    expect(r.state("m1")).toEqual({ state: "typed" });
    await r.prompt("refactor the parser");
    expect(r.started()[1]?.sendIds).toEqual(["m1"]);
  });

  test("a message that failed or was never typed is not bound", async () => {
    const r = rig();
    await r.send("m1", "one");
    r.sent.forget(r.sid, "m1");
    await r.send("m2", "two");
    r.sent.dropText(r.sid, "m2");
    await r.prompt("one two");
    expect(r.started()[0]?.sendIds).toBeUndefined();
  });
});
