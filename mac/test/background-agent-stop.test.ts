// The phone's Stop for a background agent: a plain request typed into an idle prompt, proved by Claude's own TaskStop hooks.
import { afterEach, describe, expect, test } from "bun:test";
import type { RelayConfig } from "../src/config.ts";
import { BackgroundTracker, backgroundOf, resetBackground, stoppedField } from "../src/daemon/background.ts";
import { Broker } from "../src/daemon/broker.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { HookHandler } from "../src/daemon/hooks.ts";
import { askToStopTask, defaultTypeOps, type TypeOps } from "../src/daemon/inject.ts";
import type { PresenceMonitor } from "../src/daemon/presence.ts";
import { Registry, type SessionRecord } from "../src/daemon/registry.ts";
import { createRpc, type RpcDeps } from "../src/daemon/rpc.ts";
import { agentsReport } from "./support/daemon.ts";

afterEach(() => resetBackground());

const RULE = "─".repeat(80);
const AGENT_ID = "a009ac2509eecfda6";
const AGENT = {
  id: AGENT_ID,
  type: "subagent",
  status: "running",
  description: "Count to three slowly",
  agent_type: "general-purpose",
};
const SHELL = {
  id: "bonwwqtte",
  type: "shell",
  status: "running",
  description: "Wait",
  command: "sleep 120",
};
const SESSION = {
  id: "s1",
  status: "idle",
  canReceive: true,
  updatedAt: Date.now(),
  cwd: "/tmp/x",
  kind: "interactive",
  ptySocket: "/tmp/p.sock",
  ptyToken: "tok",
  pid: 4243,
} as unknown as SessionRecord;

type Claude = (text: string, hook: (event: string, fields: Record<string, unknown>) => void) => void;

/** A Claude Code terminal: its screen, the text typed into it, and what Claude does with that text. */
function terminal(opts: { draft?: string; screen?: string; claude?: Claude }) {
  const typed: string[] = [];
  const stashOpts: (boolean | undefined)[] = [];
  const keys: string[] = [];
  let hook: (event: string, fields: Record<string, unknown>) => void = () => {};
  const ops: TypeOps = {
    ...defaultTypeOps,
    sleep: async () => {},
    routes: () => [],
    ptyScreen: async () =>
      opts.screen ?? ["⏺ Done.", "", RULE, `❯ ${opts.draft ?? ""}`, RULE, "  ? for shortcuts"].join("\n"),
    pty: async (_s, _t, _p, text, o) => {
      stashOpts.push(o?.stash);
      typed.push(text);
      opts.claude?.(text, hook);
      return { ok: true };
    },
    ptyArrow: async () => (keys.push("arrow"), { ok: true }),
    ptyX: async () => (keys.push("x"), { ok: true }),
    ptyEscape: async () => (keys.push("escape"), { ok: true }),
  };
  return {
    ops,
    typed,
    stashOpts,
    keys,
    connect: (h: typeof hook) => {
      hook = h;
    },
  };
}

const stopsAgent: Claude = (_text, hook) =>
  hook("PostToolUse", {
    tool_name: "TaskStop",
    tool_use_id: "u1",
    tool_input: { task_id: AGENT_ID },
    tool_response: { message: `Successfully stopped task: ${AGENT_ID}`, task_id: AGENT_ID },
  });

function setup(
  t: ReturnType<typeof terminal>,
  status: "idle" | "working" = "idle",
  tasks: unknown[] = [AGENT],
) {
  resetBackground();
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  const broker = new Broker(db, events);
  const presence = {
    noteLocalActivity() {},
    get: () => ({ present: false, mode: "auto" }),
  } as unknown as PresenceMonitor;
  const background = new BackgroundTracker(events, { throttleMs: 0 });
  const hooks = new HookHandler({
    db,
    events,
    registry,
    broker,
    presence,
    config: { previewChars: 600 } as RelayConfig,
    background,
  });
  registry.touch("s1", {
    cwd: "/tmp/x",
    name: "x",
    env: { pty: "/tmp/p.sock", ptyToken: "tok", claudePid: 4243 },
  });
  const hook = (event: string, fields: Record<string, unknown>) => {
    void hooks.handle(
      { payload: { hook_event_name: event, session_id: "s1", cwd: "/tmp/x", ...fields }, env: {} },
      new AbortController().signal,
    );
  };
  hook("Stop", { last_assistant_message: "ok", background_tasks: tasks });
  if (status === "working") hook("UserPromptSubmit", { prompt: "go on" });
  t.connect(hook);
  const rpc = createRpc({
    db,
    events,
    registry,
    broker,
    background,
    typeOps: t.ops,
    config: { previewChars: 600, preferTyping: true } as RelayConfig,
    stopWaitMs: 40,
    stopRetryMs: 0,
  } as unknown as RpcDeps);
  return {
    stop: (id: string) => rpc("session.stopBackground", { sessionId: "s1", taskId: id }, "device:a"),
    send: (text: string) => rpc("session.send", { sessionId: "s1", text }, "device:a"),
    status: () => registry.get("s1")?.status,
    idles: () => agentsReport(registry, "s1", "idle"),
    openTurns: () =>
      db.query("SELECT id FROM turns WHERE session_id = 's1' AND ended_at IS NULL").all().length,
    hook,
    applyStops: rpc.applyStops,
    background,
    events,
    db,
  };
}

/** Claude Code's turn for the typed request: it stops the task, the turn ends, the task's notice comes before or after the Stop. */
const stopsAndEnds =
  (notice: "during" | "after"): Claude =>
  (text, hook) => {
    if (!text.startsWith("Stop the background task")) return;
    const note = () =>
      hook("UserPromptSubmit", {
        prompt: `<task-notification>\n<task-id>${AGENT_ID}</task-id>\n<status>killed</status>\n</task-notification>`,
      });
    void (async () => {
      hook("UserPromptSubmit", { prompt: text });
      await Bun.sleep(5);
      stopsAgent(text, hook);
      await Bun.sleep(5);
      if (notice === "during") note();
      await Bun.sleep(5);
      hook("Stop", { last_assistant_message: "Stopped it.", background_tasks: [] });
      if (notice === "after") {
        await Bun.sleep(600);
        note();
      }
    })();
  };

describe("asking Claude to stop an agent", () => {
  for (const notice of ["during", "after"] as const)
    test(`the turn of the typed request ends on the phone and a reply is typed in (notice ${notice} the turn)`, async () => {
      const t = terminal({ claude: stopsAndEnds(notice) });
      const { stop, send, status, openTurns, idles } = setup(t);
      expect(await stop(AGENT_ID)).toMatchObject({ result: { outcome: "stopped" } });
      await Bun.sleep(1100);
      expect(openTurns()).toBe(0);
      // A notice after the Stop reads as working until the next look at Claude Code.
      idles();
      expect(status()).toBe("idle");
      expect(await send("thanks")).not.toHaveProperty("error");
      expect(t.typed.at(-1)).toBe("thanks");
    });

  test("an idle session is asked by id, and Claude's TaskStop is the proof", async () => {
    const t = terminal({ claude: stopsAgent });
    const { stop } = setup(t);
    expect(await stop(AGENT_ID)).toEqual({ result: { outcome: "stopped", message: "Stopped." } });
    expect(t.typed).toEqual([
      `Stop the background task with id ${AGENT_ID} using your task-stopping tool. Do nothing else.`,
    ]);
    expect(backgroundOf("s1")).toEqual([]);
  });

  test("two Stops at once for one agent type the request once and share the answer", async () => {
    const t = terminal({ claude: stopsAgent });
    const { stop } = setup(t);
    const both = await Promise.all([stop(AGENT_ID), stop(AGENT_ID)]);
    expect(both[0]).toEqual({ result: { outcome: "stopped", message: "Stopped." } });
    expect(both[1]).toEqual(both[0]);
    expect(t.typed.length).toBe(1);
  });

  test("only text goes in: no arrows, x or Esc, and the title is never typed", async () => {
    const t = terminal({ claude: stopsAgent });
    const { stop } = setup(t);
    await stop(AGENT_ID);
    expect(t.keys).toEqual([]);
    expect(t.typed.join("")).not.toContain("Count to three");
  });

  test("a working session gets nothing typed: the stop is held on the row", async () => {
    const t = terminal({ claude: stopsAgent });
    const { stop } = setup(t, "working");
    const res = await stop(AGENT_ID);
    expect(res).toEqual({
      result: { outcome: "held", message: "Relay will stop it when Claude is free." },
    });
    expect(t.typed).toEqual([]);
    expect(t.keys).toEqual([]);
    expect(backgroundOf("s1")).toMatchObject([{ stopping: true }]);
  });

  test("an agent the helper no longer lists had finished: nothing typed", async () => {
    const t = terminal({ claude: stopsAgent });
    const { stop } = setup(t, "idle", []);
    expect(await stop(AGENT_ID)).toEqual({
      result: { outcome: "finished", message: "It had already finished." },
    });
    expect(t.typed).toEqual([]);
  });

  test("an agent that ends while the request is typed: Claude finds no such task", async () => {
    const t = terminal({
      claude: (_text, hook) =>
        hook("PostToolUseFailure", {
          tool_name: "TaskStop",
          tool_use_id: "u2",
          tool_input: { task_id: AGENT_ID },
          error: `No task found with ID: ${AGENT_ID}`,
        }),
    });
    const { stop } = setup(t);
    expect(await stop(AGENT_ID)).toEqual({
      result: { outcome: "finished", message: "It had already finished." },
    });
    expect(backgroundOf("s1")).toEqual([]);
  });

  test("another failure of the stop call keeps the row", async () => {
    const t = terminal({
      claude: (_text, hook) =>
        hook("PostToolUseFailure", {
          tool_name: "TaskStop",
          tool_use_id: "u3",
          tool_input: { task_id: AGENT_ID },
          error: "Something broke",
        }),
    });
    const { stop } = setup(t);
    expect(await stop(AGENT_ID)).toMatchObject({ result: { outcome: "unreachable" } });
    expect(backgroundOf("s1").length).toBe(1);
  });

  test("no TaskStop within the wait keeps the row and says so", async () => {
    const t = terminal({});
    const { stop } = setup(t);
    expect(await stop(AGENT_ID)).toEqual({
      result: { outcome: "unreachable", message: "Claude hasn't stopped it yet. Look in the chat." },
    });
    expect(t.typed.length).toBe(1);
    expect(backgroundOf("s1").length).toBe(1);
  });

  test("a TaskStop for another task is not the proof", async () => {
    const t = terminal({
      claude: (_text, hook) =>
        hook("PostToolUse", {
          tool_name: "TaskStop",
          tool_input: { task_id: "someoneelse" },
          tool_response: {},
        }),
    });
    const { stop } = setup(t);
    expect(await stop(AGENT_ID)).toMatchObject({ result: { outcome: "unreachable" } });
    expect(backgroundOf("s1").length).toBe(1);
  });

  test("a question on the screen or text in the prompt gets nothing typed", async () => {
    const draft = terminal({ draft: "fix the login bug", claude: stopsAgent });
    expect(await setup(draft).stop(AGENT_ID)).toMatchObject({
      result: { outcome: "held" },
    });
    const question = terminal({
      screen: ["Do you want to proceed?", "❯ 1. Yes", "  2. No", "Esc to cancel"].join("\n"),
      claude: stopsAgent,
    });
    expect(await setup(question).stop(AGENT_ID)).toMatchObject({ result: { outcome: "held" } });
    expect(draft.typed.concat(question.typed)).toEqual([]);
  });

  test("a shell still goes through the task list, never a typed request", async () => {
    const t = terminal({});
    const { stop } = setup(t, "working", [SHELL]);
    expect(await stop(SHELL.id)).toMatchObject({ result: { outcome: "held" } });
    expect(t.typed).toEqual([]);
  });

  test("a workflow is left to the computer", async () => {
    const t = terminal({});
    const { stop } = setup(t, "idle", [{ id: "wf1", type: "workflow", status: "running", name: "ship" }]);
    expect(await stop("wf1")).toMatchObject({ result: { outcome: "unreachable" } });
    expect(t.typed).toEqual([]);
  });

  test("an id with odd characters is never typed", async () => {
    const t = terminal({});
    expect(await askToStopTask(SESSION, "a1\n/exit", t.ops)).toMatchObject({ sent: false });
    expect(t.typed).toEqual([]);
  });

  test("the request is typed without the host's stash key", async () => {
    const t = terminal({});
    await askToStopTask(SESSION, AGENT_ID, t.ops);
    expect(t.stashOpts).toEqual([false]);
  });

  test("a terminal Relay can't reach says so", async () => {
    const res = await askToStopTask({ ...SESSION, ptySocket: null, ptyToken: null } as never, "a1", {
      ...defaultTypeOps,
      routes: () => [],
    });
    expect(res).toMatchObject({ sent: false });
  });
});

const AGENT_2 = { ...AGENT, id: "a11bcf0042aa17e90", description: "Read the docs" };

/** Claude answers each typed request with the TaskStop for the id it names. */
const stopsNamed: Claude = (text, hook) => {
  const id = /task with id (\S+)/.exec(text)?.[1];
  if (!id) return;
  hook("PostToolUse", {
    tool_name: "TaskStop",
    tool_use_id: `u-${id}`,
    tool_input: { task_id: id },
    tool_response: { task_id: id },
  });
  setTimeout(() => hook("Stop", { last_assistant_message: "Stopped it." }), 5);
};

describe("a stop that can't run yet", () => {
  test("two agents under a working chat: both held, then stopped with no second tap", async () => {
    const t = terminal({ claude: stopsNamed });
    const { stop, applyStops, hook } = setup(t, "working", [AGENT, AGENT_2]);
    expect(await stop(AGENT_ID)).toMatchObject({ result: { outcome: "held" } });
    expect(await stop(AGENT_2.id)).toMatchObject({ result: { outcome: "held" } });
    expect(await stop(AGENT_ID)).toMatchObject({ result: { outcome: "held" } });
    await applyStops();
    expect(t.typed).toEqual([]);
    hook("Stop", { last_assistant_message: "done", background_tasks: [AGENT, AGENT_2] });
    await Bun.sleep(50);
    expect(backgroundOf("s1").map((x) => x.stopping)).toEqual([true, true]);
    await applyStops();
    await Bun.sleep(50);
    await applyStops();
    expect(t.typed.length).toBe(2);
    expect(backgroundOf("s1")).toEqual([]);
  });

  test("a held stop that then fails brings the row back with its reason", async () => {
    const t = terminal({});
    const { stop, applyStops, hook } = setup(t, "working");
    await stop(AGENT_ID);
    hook("Stop", { last_assistant_message: "done", background_tasks: [AGENT] });
    await Bun.sleep(50);
    await applyStops();
    const [task] = backgroundOf("s1");
    expect(task?.stopping).toBeUndefined();
    expect(task?.stopError).toBe("Claude hasn't stopped it yet. Look in the chat.");
    await applyStops();
    expect(t.typed.length).toBe(1);
  });

  test("a draft in the prompt holds it until the prompt is clear", async () => {
    const screen = { draft: "fix the login bug", claude: stopsNamed };
    const t = terminal(screen);
    const { stop, applyStops } = setup(t);
    await stop(AGENT_ID);
    await applyStops();
    expect(t.typed).toEqual([]);
    screen.draft = "";
    await applyStops();
    expect(backgroundOf("s1")).toEqual([]);
  });

  /** The background lists a phone that syncs only now gets. */
  const synced = (events: EventLog) =>
    events.sinceForSync(0).flatMap((e) => (e.type === "session.background" ? [e] : []));

  test("a held task that ends by itself is not listed as stopped", async () => {
    const t = terminal({});
    const { stop, hook, events } = setup(t, "working");
    await stop(AGENT_ID);
    hook("Stop", { last_assistant_message: "done", background_tasks: [] });
    await Bun.sleep(50);
    expect(synced(events).map((e) => [e.tasks, e.stoppedTasks])).toEqual([[[], undefined]]);
  });

  test("a later sync still says which task the held stop ended", async () => {
    const t = terminal({ claude: stopsNamed });
    const { stop, applyStops, hook, events } = setup(t, "working", [AGENT, AGENT_2]);
    await stop(AGENT_ID);
    hook("Stop", { last_assistant_message: "done", background_tasks: [AGENT, AGENT_2] });
    await Bun.sleep(50);
    await applyStops();
    await Bun.sleep(50);
    hook("Stop", { last_assistant_message: "done", background_tasks: [] });
    await Bun.sleep(50);
    expect(synced(events).map((e) => [e.tasks, e.stoppedTasks])).toEqual([[[], [AGENT_ID]]]);
  });

  test("a stopped task that had already left the list is still said to be stopped", async () => {
    const t = terminal({});
    const { hook, events, background } = setup(t);
    hook("Stop", { last_assistant_message: "done", background_tasks: [] });
    await Bun.sleep(50);
    background.remove("s1", AGENT_ID, true);
    expect(synced(events)[0]?.stoppedTasks).toEqual([AGENT_ID]);
    resetBackground();
    const restarted = new BackgroundTracker(events, { throttleMs: 0 });
    restarted.restore(() => true);
    expect(stoppedField("s1")).toEqual({ stoppedTasks: [AGENT_ID] });
    // A resumed agent is listed again, so it isn't stopped any more.
    restarted.stopped("s1", [AGENT]);
    expect(stoppedField("s1")).toEqual({});
  });

  test("a helper restart keeps the held stop", async () => {
    const t = terminal({ claude: stopsNamed });
    const { stop, events } = setup(t, "working");
    await stop(AGENT_ID);
    resetBackground();
    const restarted = new BackgroundTracker(events, { throttleMs: 0 });
    restarted.restore(() => true);
    expect(restarted.heldStops()).toEqual([{ sessionId: "s1", taskId: AGENT_ID }]);
  });
});
