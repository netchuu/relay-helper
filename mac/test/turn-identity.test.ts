import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Turn } from "../../protocol/index.ts";
import type { RelayConfig } from "../src/config.ts";
import { Broker } from "../src/daemon/broker.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { HookHandler } from "../src/daemon/hooks.ts";
import { MessageTracker, resetLiveMessages } from "../src/daemon/messages.ts";
import type { PresenceMonitor } from "../src/daemon/presence.ts";
import { Registry } from "../src/daemon/registry.ts";
import { createRpc, type RpcDeps } from "../src/daemon/rpc.ts";
import { StepTracker } from "../src/daemon/steps.ts";
import { TurnStopper } from "../src/daemon/stop.ts";

const dirs: string[] = [];
afterEach(() => {
  resetLiveMessages();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A transcript written the way Claude Code does: every entry's parent is the one before it. */
class Transcript {
  readonly path: string;
  private last: string | null = null;
  private n = 0;
  constructor() {
    const dir = mkdtempSync(join(tmpdir(), "relay-identity-"));
    dirs.push(dir);
    this.path = join(dir, "t.jsonl");
    writeFileSync(this.path, "");
  }
  private add(entry: Record<string, unknown>) {
    const uuid = `e${this.n++}`;
    const line = { parentUuid: this.last, uuid, timestamp: new Date().toISOString(), ...entry };
    this.last = uuid;
    appendFileSync(this.path, `${JSON.stringify(line)}\n`);
  }
  prompt(promptId: string, text: string, source = "typed") {
    this.add({ type: "user", promptId, promptSource: source, message: { content: text } });
  }
  merged(text: string) {
    this.add({ type: "attachment", attachment: { type: "queued_command", prompt: text } });
  }
  answer(text: string) {
    this.add({ type: "assistant", message: { model: "claude-opus-5-5", content: [{ type: "text", text }] } });
  }
  tool(id: string) {
    this.add({
      type: "assistant",
      message: {
        model: "claude-opus-5-5",
        content: [{ type: "tool_use", id, name: "Bash", input: { command: "ls" } }],
      },
    });
    this.add({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] },
    });
  }
  end() {
    this.add({ type: "system", subtype: "stop_hook_summary" });
  }
}

function setup() {
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  const broker = new Broker(db, events);
  const steps = new StepTracker(events, { throttleMs: 0, thinkingDelayMs: 10_000 });
  const messages = new MessageTracker(events, { pollMs: 0 });
  const presence = { noteLocalActivity() {} } as unknown as PresenceMonitor;
  const config = { previewChars: 600 } as RelayConfig;
  const stopper = new TurnStopper({ db, events, registry, broker, config, steps, messages });
  const hooks = new HookHandler({ db, events, registry, broker, presence, config, steps, messages, stopper });
  const rpc = createRpc({ db, events, registry, broker, presence, config } as unknown as RpcDeps);
  const t = new Transcript();
  const hook = (event: string, fields: Record<string, unknown> = {}) =>
    hooks.handle(
      {
        payload: { hook_event_name: event, session_id: "s1", cwd: "/p", transcript_path: t.path, ...fields },
        env: {},
      },
      new AbortController().signal,
    );
  const submit = (promptId: string, prompt: string) =>
    hook("UserPromptSubmit", { prompt, prompt_id: promptId });
  const stop = (promptId: string, said: string) =>
    hook("Stop", { prompt_id: promptId, last_assistant_message: said });
  const order = async () => {
    const res = (await rpc("session.turns", { sessionId: "s1", limit: 60 }, "device:x")) as {
      result: Turn[];
    };
    return res.result.reverse().map((x) => [x.prompt, x.summary]);
  };
  const row = (promptId: string) =>
    db
      .query(
        "SELECT prompt, ended_at FROM turns JOIN turn_prompt_ids ON turn_id = id WHERE turns.session_id = 's1' AND prompt_id = ?",
      )
      .get(promptId) as {
      prompt: string;
      ended_at: number | null;
    } | null;
  const stats = (promptId: string) =>
    JSON.parse(
      (
        db
          .query(
            "SELECT stats_json FROM turns JOIN turn_prompt_ids ON turn_id = id WHERE turns.session_id = 's1' AND prompt_id = ?",
          )
          .get(promptId) as { stats_json: string }
      ).stats_json,
    ) as { toolCalls: number };
  const status = () =>
    (db.query("SELECT status FROM sessions WHERE id = 's1'").get() as { status: string } | null)?.status;
  const open = () =>
    db.query("SELECT prompt FROM turns WHERE ended_at IS NULL").all() as { prompt: string }[];
  return { t, submit, stop, order, row, open, stats, status, db };
}

const tick = () => Bun.sleep(4);

describe("turns keyed by prompt_id", () => {
  test("a prompt is one turn that its own Stop ends", async () => {
    const s = setup();
    await s.submit("P1", "hello");
    s.t.prompt("P1", "hello");
    s.t.answer("hi");
    s.t.end();
    await s.stop("P1", "hi");
    expect(await s.order()).toEqual([["hello", "hi"]]);
    expect(s.row("P1")?.ended_at).not.toBeNull();
  });

  test("prompts merged into a running turn are listed after it and the last holds the one answer", async () => {
    const s = setup();
    await s.submit("P1", "essay");
    s.t.prompt("P1", "essay");
    await tick();
    await s.submit("P1", "A");
    await s.submit("P1", "B");
    s.t.merged("A");
    s.t.merged("B");
    s.t.answer("essay\n\nA\n\nB");
    s.t.end();
    await s.stop("P1", "essay\n\nA\n\nB");
    expect(await s.order()).toEqual([
      ["essay", ""],
      ["A", ""],
      ["B", "essay\n\nA\n\nB"],
    ]);
    expect(s.open()).toEqual([]);
  });

  test("a prompt queued during text runs later as its own turn with its own answer", async () => {
    const s = setup();
    await s.submit("P1", "first");
    s.t.prompt("P1", "first");
    await tick();
    await s.submit("P1", "second");
    await tick();
    s.t.answer("one");
    s.t.end();
    await tick();
    s.t.prompt("P2", "second", "queued");
    s.t.answer("two");
    s.t.end();
    await s.stop("P1", "one");
    expect(await s.order()).toEqual([["first", "one"]]);
    expect(s.open()).toEqual([{ prompt: "second" }]);
    await s.stop("P2", "two");
    expect(await s.order()).toEqual([
      ["first", "one"],
      ["second", "two"],
    ]);
    expect(s.row("P2")?.prompt).toBe("second");
    expect(s.open()).toEqual([]);
  });

  test("a prompt typed after a Stop is a new turn", async () => {
    const s = setup();
    await s.submit("P1", "first");
    s.t.prompt("P1", "first");
    s.t.answer("one");
    s.t.end();
    await s.stop("P1", "one");
    await tick();
    await s.submit("P2", "second");
    s.t.prompt("P2", "second");
    s.t.answer("two");
    s.t.end();
    await s.stop("P2", "two");
    expect(await s.order()).toEqual([
      ["first", "one"],
      ["second", "two"],
    ]);
  });

  test("a Stop that comes after the next turn's prompt still ends its own turn", async () => {
    const s = setup();
    await s.submit("P1", "first");
    s.t.prompt("P1", "first");
    s.t.answer("one");
    s.t.end();
    await tick();
    await s.submit("P2", "second");
    s.t.prompt("P2", "second");
    await s.stop("P1", "one");
    expect(await s.order()).toEqual([["first", "one"]]);
    expect(s.open()).toEqual([{ prompt: "second" }]);
  });

  test("a chain longer than 20 prompts merged into one turn ends with one Stop", async () => {
    const s = setup();
    await s.submit("P1", "start");
    s.t.prompt("P1", "start");
    await tick();
    for (let i = 0; i < 25; i++) {
      await s.submit("P1", `q${i}`);
      s.t.merged(`q${i}`);
    }
    s.t.answer("done");
    s.t.end();
    await s.stop("P1", "done");
    const rows = await s.order();
    expect(rows).toHaveLength(26);
    expect(rows.at(-1)).toEqual(["q24", "done"]);
    expect(rows.filter(([, summary]) => summary !== "")).toHaveLength(1);
    expect(s.open()).toEqual([]);
  });

  test("two queued prompts with the same words run as two turns, each with its own answer", async () => {
    const s = setup();
    await s.submit("P1", "first");
    s.t.prompt("P1", "first");
    await tick();
    await s.submit("P1", "again");
    await s.submit("P1", "again");
    s.t.answer("one");
    s.t.end();
    await tick();
    s.t.prompt("P2", "again", "queued");
    s.t.answer("two");
    s.t.end();
    await tick();
    s.t.prompt("P3", "again", "queued");
    s.t.answer("three");
    s.t.end();
    await s.stop("P1", "one");
    await s.stop("P2", "two");
    await s.stop("P3", "three");
    expect(await s.order()).toEqual([
      ["first", "one"],
      ["again", "two"],
      ["again", "three"],
    ]);
  });

  test("prompts of one turn that share words are all listed, the last holds the answer", async () => {
    const s = setup();
    await s.submit("P1", "start");
    s.t.prompt("P1", "start");
    await tick();
    await s.submit("P1", "same");
    await s.submit("P1", "same");
    s.t.merged("same");
    s.t.merged("same");
    s.t.answer("all");
    s.t.end();
    await s.stop("P1", "all");
    expect(await s.order()).toEqual([
      ["start", ""],
      ["same", ""],
      ["same", "all"],
    ]);
  });

  test("a turn that began before hooks carried the id is ended by the Stop that does", async () => {
    const s = setup();
    await s.submit("", "old turn");
    s.db.query("DELETE FROM turn_prompt_ids").run();
    s.t.prompt("P1", "old turn");
    s.t.answer("done");
    s.t.end();
    await s.stop("P1", "done");
    expect(await s.order()).toEqual([["old turn", "done"]]);
    expect(s.row("P1")?.prompt).toBe("old turn");
  });

  test("a Stop with an id nothing waits for records a turn of its own", async () => {
    const s = setup();
    s.t.prompt("P9", "typed in an IDE");
    s.t.answer("ok");
    s.t.end();
    await s.stop("P9", "ok");
    expect(await s.order()).toEqual([[null, "ok"]]);
    expect(s.row("P9")).not.toBeNull();
  });

  test("a queued prompt in the same millisecond as the first still runs as its own turn", async () => {
    const s = setup();
    await s.submit("P1", "first");
    await s.submit("P1", "second");
    s.t.prompt("P1", "first");
    s.t.answer("one");
    s.t.end();
    s.t.prompt("P2", "second", "queued");
    s.t.answer("two");
    s.t.end();
    await s.stop("P1", "one");
    await s.stop("P2", "two");
    expect(await s.order()).toEqual([
      ["first", "one"],
      ["second", "two"],
    ]);
    expect(s.open()).toEqual([]);
  });

  test("a queued prompt's turn counts the tools run after its hook, the end entry coming after the Stop", async () => {
    const s = setup();
    await s.submit("P1", "first");
    s.t.prompt("P1", "first");
    await tick();
    await s.submit("P1", "second");
    await tick();
    s.t.tool("b1");
    s.t.answer("one");
    await s.stop("P1", "one");
    s.t.end();
    await tick();
    s.t.prompt("P2", "second", "queued");
    s.t.tool("b2");
    s.t.answer("two");
    await s.stop("P2", "two");
    s.t.end();
    expect(s.stats("P1").toolCalls).toBe(1);
    expect(s.stats("P2").toolCalls).toBe(1);
  });

  test("a turn cut off before its Stop closes when the queued prompt behind it ends", async () => {
    const s = setup();
    await s.submit("P1", "first");
    s.t.prompt("P1", "first");
    await tick();
    await s.submit("P1", "second");
    await tick();
    s.t.prompt("P2", "second", "queued");
    s.t.answer("two");
    await s.stop("P2", "two");
    s.t.end();
    expect(s.open()).toEqual([]);
    expect(s.status()).toBe("idle");
  });

  test("a notice that arrives in a turn and runs as its own turn starts one at the first Stop", async () => {
    const s = setup();
    await s.submit("P1", "first");
    s.t.prompt("P1", "first");
    await tick();
    await s.submit("P1", "<task-notification><status>completed</status></task-notification>");
    s.t.answer("one");
    await s.stop("P1", "one");
    s.t.end();
    expect(s.status()).toBe("working");
    expect(s.open()).toEqual([{ prompt: "" }]);
    s.t.prompt("P2", "<task-notification><status>completed</status></task-notification>", "system");
    s.t.answer("two");
    await s.stop("P2", "two");
    s.t.end();
    expect(s.open()).toEqual([]);
    expect(await s.order()).toEqual([
      ["first", "one"],
      ["", "two"],
    ]);
  });
  const NOTICE = "<task-notification><status>completed</status></task-notification>";

  test("a notice that merged into the turn starts nothing at its Stop", async () => {
    const s = setup();
    await s.submit("P1", "first");
    s.t.prompt("P1", "first");
    await tick();
    await s.submit("P1", NOTICE);
    s.t.merged(NOTICE);
    s.t.answer("one");
    await s.stop("P1", "one");
    s.t.end();
    expect(s.status()).toBe("idle");
    expect(s.open()).toEqual([]);
    expect(await s.order()).toEqual([["first", "one"]]);
  });

  test("a notice held for longer than 2 s that ran as its own turn still starts one", async () => {
    const s = setup();
    await s.submit("P1", "first");
    s.t.prompt("P1", "first");
    await tick();
    const now = spyOn(Date, "now").mockReturnValue(Date.now() - 3000);
    try {
      await s.submit("P1", NOTICE);
    } finally {
      now.mockRestore();
    }
    s.t.answer("one");
    await s.stop("P1", "one");
    s.t.end();
    expect(s.status()).toBe("working");
    expect(s.open()).toEqual([{ prompt: "" }]);
    s.t.prompt("P2", NOTICE, "system");
    s.t.answer("two");
    await s.stop("P2", "two");
    s.t.end();
    expect(await s.order()).toEqual([
      ["first", "one"],
      ["", "two"],
    ]);
  });
});
