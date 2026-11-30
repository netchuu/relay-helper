// Stopping a background agent through Claude Code's agent list: a key only after the screen shows what it expects.
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RelayEvent, Turn } from "../../protocol/index.ts";
import type { RelayConfig } from "../src/config.ts";
import { readAgentManager } from "../src/daemon/agentManager.ts";
import { BackgroundTracker, backgroundOf, resetBackground } from "../src/daemon/background.ts";
import { Broker } from "../src/daemon/broker.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { HookHandler } from "../src/daemon/hooks.ts";
import { defaultTypeOps, stopAgentByKeys, type TypeOps } from "../src/daemon/inject.ts";
import { alertFor } from "../src/daemon/notifier.ts";
import type { PresenceMonitor } from "../src/daemon/presence.ts";
import { Registry, type SessionRecord } from "../src/daemon/registry.ts";
import { createRpc } from "../src/daemon/rpc.ts";

afterEach(() => resetBackground());

const RULE = "─".repeat(80);
const AGENT_ID = "a009ac2509eecfda6";
const TITLE = "Count to three slowly";
const AGENT = {
  id: AGENT_ID,
  type: "subagent",
  status: "running",
  description: TITLE,
  agent_type: "general-purpose",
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

interface Row {
  title: string;
  state: "running" | "waiting" | "stopped";
}

interface Options {
  rows?: Row[];
  pill?: boolean;
  draft?: string;
  /** The key `x` does nothing. */
  stuck?: boolean;
  /** Down does nothing: the manager never opens. */
  deaf?: boolean;
  /** When the cursor reaches the second row the rows come in another order. */
  shuffle?: boolean;
  /** Claude's answer to a typed request. */
  claude?: (text: string, hook: (event: string, fields: Record<string, unknown>) => void) => void;
}

/** A Claude Code screen with the agent list under the prompt, and the keys that move through it. */
function manager(opts: Options = {}) {
  const rows: Row[] = opts.rows ?? [{ title: TITLE, state: "running" }];
  let mode: "footer" | "pill" | "list" = "footer";
  let cursor = 0;
  const log: string[] = [];
  const typed: string[] = [];
  let history = 0;
  let hook: (event: string, fields: Record<string, unknown>) => void = () => {};
  const rowLine = (r: Row, i: number) => {
    const mark = mode === "list" && cursor === i + 1 ? "❯ " : "  ";
    const status =
      r.state === "stopped"
        ? "stopped · 39s · ↓ 47.5k tokens"
        : r.state === "waiting"
          ? `waiting on 1 shell · ${r.title} · since 1:26 am`
          : "10s · ↓ 41.3k tokens";
    return r.state === "waiting"
      ? `${mark}◯ general-purpose  ${status}`
      : `${mark}◯ general-purpose  ${r.title}    ${status}`;
  };
  const screen = () => {
    const onRow = mode === "list" ? rows[cursor - 1] : undefined;
    const hint =
      mode === "footer"
        ? "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 1 agent · ↓ to manage"
        : mode === "pill"
          ? "  ⏵⏵ bypass permissions on · 1 shell · enter to view tasks"
          : cursor === 0
            ? "  ↑/↓ to select"
            : `  enter to view · x to ${onRow?.state === "stopped" ? "clear" : "stop"}`;
    return [
      "⏺ Done.",
      "",
      RULE,
      `❯ ${opts.draft ?? ""}`,
      RULE,
      "  not quite my tempo",
      hint,
      `${mode === "list" && cursor === 0 ? "❯ " : "  "}⏺ main`,
      ...rows.map(rowLine),
    ].join("\n");
  };
  const ops: TypeOps = {
    ...defaultTypeOps,
    sleep: async () => {},
    routes: () => [],
    ptyScreen: async () => screen(),
    pty: async (_s, _t, _p, text) => {
      typed.push(text);
      opts.claude?.(text, hook);
      return { ok: true };
    },
    ptyArrow: async (_s, _t, _p, key) => {
      log.push(key);
      if (key === "down") {
        if (opts.deaf) return { ok: true };
        if (mode === "footer") {
          mode = opts.pill ? "pill" : "list";
          cursor = 0;
        } else if (mode === "pill") mode = "list";
        else cursor = Math.min(cursor + 1, rows.length);
        if (opts.shuffle && cursor === 2) rows.reverse();
      } else if (mode === "list") {
        if (cursor > 0) cursor--;
        else mode = opts.pill ? "pill" : "footer";
      } else if (mode === "pill") mode = "footer";
      else history++;
      return { ok: true };
    },
    ptyX: async () => {
      log.push("x");
      const row = mode === "list" ? rows[cursor - 1] : undefined;
      if (row && row.state !== "stopped" && !opts.stuck) row.state = "stopped";
      return { ok: true };
    },
    ptyEscape: async () => (log.push("escape"), { ok: true }),
  };
  return {
    ops,
    log,
    typed,
    rows,
    history: () => history,
    mode: () => mode,
    connect: (h: typeof hook) => {
      hook = h;
    },
  };
}

describe("reading the agent list", () => {
  const screens = async (opts: Options) => (await manager(opts).ops.ptyScreen?.("", "")) as string;

  test("the plain prompt shows its hint and the rows", async () => {
    const m = readAgentManager(await screens({}));
    expect(m).toMatchObject({ mode: "footer", cursor: -1, action: null });
    expect(m?.rows.map((r) => r.text)).toEqual(["main", `general-purpose  ${TITLE}    10s · ↓ 41.3k tokens`]);
  });

  test("a screen without the list's hint is no list", () => {
    expect(readAgentManager(["⏺ Done.", RULE, "❯ ", RULE, "  ? for shortcuts"].join("\n"))).toBeNull();
  });
});

describe("stopping an agent with the list's keys", () => {
  for (const pill of [false, true])
    test(`Down into the list, x on its row, Up out again (${pill ? "with" : "without"} a shell count)`, async () => {
      const t = manager({
        pill,
        rows: [
          { title: "Other work", state: "running" },
          { title: TITLE, state: "waiting" },
        ],
      });
      expect(await stopAgentByKeys(SESSION, TITLE, t.ops)).toEqual({ done: "stopped" });
      expect(t.log.filter((k) => k === "x")).toEqual(["x"]);
      expect(t.rows.map((r) => r.state)).toEqual(["running", "stopped"]);
      expect(t.log).not.toContain("escape");
      expect(t.typed).toEqual([]);
      expect(t.mode()).toBe("footer");
      expect(t.history()).toBe(0);
    });

  for (const [count, pill] of [
    [6, false],
    [5, false],
    [4, true],
    [7, true],
  ] as const)
    test(`the last of ${count} agents: stopped, and the list is closed again (${pill ? "with" : "without"} a shell count)`, async () => {
      const rows: Row[] = Array.from({ length: count }, (_, i) => ({ title: `Work ${i}`, state: "running" }));
      rows[count - 1] = { title: TITLE, state: "running" };
      const t = manager({ pill, rows });
      expect(await stopAgentByKeys(SESSION, TITLE, t.ops)).toEqual({ done: "stopped" });
      expect(t.mode()).toBe("footer");
      expect(t.history()).toBe(0);
    });

  test("each Down is followed by a look: it stops walking at the row", async () => {
    const t = manager({
      rows: [
        { title: TITLE, state: "running" },
        { title: "Later", state: "running" },
      ],
    });
    await stopAgentByKeys(SESSION, TITLE, t.ops);
    expect(t.log.slice(0, 3)).toEqual(["down", "down", "x"]);
    expect(t.rows[1]?.state).toBe("running");
  });

  test("two rows with the title: no key at all", async () => {
    const t = manager({
      rows: [
        { title: TITLE, state: "running" },
        { title: TITLE, state: "running" },
      ],
    });
    expect(await stopAgentByKeys(SESSION, TITLE, t.ops)).toEqual({ done: "fallback" });
    expect(t.log).toEqual([]);
  });

  test("no row with the title, or only an ended one: no key", async () => {
    const none = manager({ rows: [{ title: "Other", state: "running" }] });
    expect(await stopAgentByKeys(SESSION, TITLE, none.ops)).toEqual({ done: "fallback" });
    const ended = manager({ rows: [{ title: TITLE, state: "stopped" }] });
    expect(await stopAgentByKeys(SESSION, TITLE, ended.ops)).toEqual({ done: "fallback" });
    expect(none.log.concat(ended.log)).toEqual([]);
  });

  test("a draft in the prompt gets no key", async () => {
    const t = manager({ draft: "half a thought" });
    expect(await stopAgentByKeys(SESSION, TITLE, t.ops)).toEqual({ done: "fallback" });
    expect(t.log).toEqual([]);
  });

  test("a Down that opens nothing is not followed by another key", async () => {
    const t = manager({ deaf: true });
    expect(await stopAgentByKeys(SESSION, TITLE, t.ops)).toEqual({ done: "fallback" });
    expect(t.log).toEqual(["down"]);
    expect(t.history()).toBe(0);
  });

  test("rows that change order under the cursor: back out with Up, no x", async () => {
    const t = manager({
      shuffle: true,
      rows: [
        { title: "First", state: "running" },
        { title: "Second", state: "running" },
        { title: TITLE, state: "running" },
      ],
    });
    const done = await stopAgentByKeys(SESSION, TITLE, t.ops);
    expect(t.log).not.toContain("x");
    expect(t.log).not.toContain("escape");
    expect(t.mode()).toBe("footer");
    expect(t.history()).toBe(0);
    expect(done.done).not.toBe("stopped");
  });

  test("x that changes nothing is reported, the list is closed and nothing is typed", async () => {
    const t = manager({ stuck: true });
    const done = await stopAgentByKeys(SESSION, TITLE, t.ops);
    expect(done).toMatchObject({ done: "unreachable" });
    expect(t.mode()).toBe("footer");
    expect(t.typed).toEqual([]);
    expect(t.history()).toBe(0);
  });
});

function setup(t: ReturnType<typeof manager>) {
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
  hook("Stop", { last_assistant_message: "ok", background_tasks: [AGENT] });
  registry.setStatus("s1", "idle");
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
  } as unknown as Parameters<typeof createRpc>[0]);
  return {
    stop: () => rpc("session.stopBackground", { sessionId: "s1", taskId: AGENT_ID }, "device:a"),
    turns: () => rpc("session.turns", { sessionId: "s1", limit: 10 }, "device:a"),
    events,
    registry,
    hook,
  };
}

/** Claude answers the typed request: its turn, its TaskStop call, its Stop. */
const answers: NonNullable<Options["claude"]> = (text, hook) => {
  void (async () => {
    hook("UserPromptSubmit", { prompt: text });
    await Bun.sleep(5);
    hook("PostToolUse", {
      tool_name: "TaskStop",
      tool_use_id: "u1",
      tool_input: { task_id: AGENT_ID },
      tool_response: { message: `Successfully stopped task: ${AGENT_ID}`, task_id: AGENT_ID },
    });
    await Bun.sleep(5);
    hook("Stop", { last_assistant_message: "Stopped it.", background_tasks: [] });
  })();
};

describe("the phone's Stop on an agent", () => {
  test("with the list on screen nothing is typed and the agent leaves the list", async () => {
    const t = manager();
    const { stop } = setup(t);
    expect(await stop()).toEqual({ result: { outcome: "stopped", message: "Stopped." } });
    expect(t.typed).toEqual([]);
    expect(backgroundOf("s1")).toEqual([]);
  });

  test("a screen the keys can't use falls back to the typed request, which is hidden as a message", async () => {
    const t = manager({ rows: [{ title: "Other", state: "running" }], claude: answers });
    const { stop, events, turns } = setup(t);
    expect(await stop()).toEqual({ result: { outcome: "stopped", message: "Stopped." } });
    expect(t.log).toEqual([]);
    expect(t.typed.length).toBe(1);
    await Bun.sleep(700);
    const started = events.since(0).filter((e) => e.type === "turn.started");
    expect(started.at(-1)).toMatchObject({ agentStop: { taskId: AGENT_ID, name: TITLE } });
    const done = events.since(0).filter((e) => e.type === "turn.done");
    const turn = done.at(-1);
    expect(turn).toMatchObject({ turn: { agentStop: { taskId: AGENT_ID, name: TITLE, stopped: true } } });
    if (turn?.type === "turn.done") expect(alertFor(turn, () => "x")).toBeNull();
    const listed = (await turns()) as { result: { agentStop?: unknown }[] };
    expect(listed.result.some((x) => x.agentStop !== undefined)).toBe(true);
  });

  test("a typed request Claude answers without TaskStop leaves the turn marked not stopped", async () => {
    const quiet: NonNullable<Options["claude"]> = (text, hook) => {
      void (async () => {
        hook("UserPromptSubmit", { prompt: text });
        await Bun.sleep(5);
        hook("Stop", { last_assistant_message: "I can't find that task.", background_tasks: [AGENT] });
      })();
    };
    const t = manager({ rows: [{ title: "Other", state: "running" }], claude: quiet });
    const { stop, events, turns } = setup(t);
    expect(await stop()).toMatchObject({ result: { outcome: "unreachable" } });
    await Bun.sleep(700);
    const done = events
      .since(0)
      .filter((e) => e.type === "turn.done")
      .at(-1);
    expect(done).toMatchObject({ turn: { agentStop: { taskId: AGENT_ID, name: TITLE, stopped: false } } });
    const listed = (await turns()) as { result: { agentStop?: { stopped?: boolean } }[] };
    expect(listed.result.find((x) => x.agentStop)?.agentStop?.stopped).toBe(false);
  });

  test("a prompt with the same words that the helper didn't type is an ordinary message", async () => {
    const t = manager({ rows: [{ title: "Other", state: "running" }] });
    const { hook, events } = setup(t);
    hook("UserPromptSubmit", {
      prompt: "Stop the background task with id zzz using your task-stopping tool. Do nothing else.",
    });
    await Bun.sleep(20);
    const started = events.since(0).filter((e) => e.type === "turn.started");
    expect(started.at(-1)).not.toHaveProperty("agentStop");
  });
});

describe("the protocol fixture for a stop turn", () => {
  const fixture = JSON.parse(
    readFileSync(join(import.meta.dir, "../../protocol/fixtures/agent-stop-turns.json"), "utf8"),
  );

  test("its turn and events carry the agent's id and name", () => {
    expect(Turn.parse(fixture.done).agentStop).toEqual({ taskId: AGENT_ID, name: TITLE, stopped: true });
    expect(Turn.parse(fixture.notStopped).agentStop).toEqual({
      taskId: AGENT_ID,
      name: TITLE,
      stopped: false,
    });
    for (const key of ["started", "doneEvent"])
      expect(RelayEvent.parse(fixture[key]).type).toMatch(/^turn\./);
  });
});
