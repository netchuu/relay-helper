import { afterEach, describe, expect, test } from "bun:test";
import type { RelayEvent, Turn, TurnStep } from "../../protocol/index.ts";
import type { RelayConfig } from "../src/config.ts";
import { Broker } from "../src/daemon/broker.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { HookHandler } from "../src/daemon/hooks.ts";
import type { PresenceMonitor } from "../src/daemon/presence.ts";
import { publicSession, Registry, type SessionRecord } from "../src/daemon/registry.ts";
import { createRpc, type RpcDeps } from "../src/daemon/rpc.ts";
import { resetLiveSteps, StepTracker } from "../src/daemon/steps.ts";
import { TimelineReader } from "../src/daemon/timeline.ts";
import { agentsReport } from "./support/daemon.ts";
import { FakeClock } from "./support/fake-clock.ts";
import { StepTranscript } from "./support/step-transcript.ts";
import { waitFor } from "./support/wait.ts";

// The live step, the running tools and the finished steps all come from the transcript's tool calls and results.

const CWD = "/Users/me/Projects/my-app";
const opened: StepTranscript[] = [];

function setup() {
  resetLiveSteps();
  const clock = new FakeClock();
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  const broker = new Broker(db, events);
  const steps = new StepTracker(events, { throttleMs: 0, thinkingDelayMs: 30, clock });
  const presence = { noteLocalActivity() {} } as unknown as PresenceMonitor;
  const config = { previewChars: 600 } as RelayConfig;
  const hooks = new HookHandler({ db, events, registry, broker, presence, config, steps });
  const rpc = createRpc({ db, events, registry, broker, presence, config } as unknown as RpcDeps);
  const seen: RelayEvent[] = [];
  events.subscribe((e) => seen.push(e));
  const transcript = new StepTranscript();
  opened.push(transcript);
  const hook = (
    event: string,
    fields: Record<string, unknown> = {},
    signal = new AbortController().signal,
  ) => {
    if (event === "UserPromptSubmit" && typeof fields.prompt === "string") transcript.prompt(fields.prompt);
    return hooks.handle(
      {
        payload: {
          hook_event_name: event,
          session_id: "s1",
          cwd: CWD,
          transcript_path: transcript.path,
          ...fields,
        },
        env: {},
      },
      signal,
    );
  };
  // A tool hook, after Claude Code wrote the line it stands for.
  const tool = (
    event: string,
    id: string,
    name: string,
    input: Record<string, unknown> = {},
    extra: Record<string, unknown> = {},
  ) => {
    transcript.hook(event, id, name, input, Boolean(extra.agent_id));
    return hook(event, { tool_use_id: id, tool_name: name, tool_input: input, ...extra });
  };
  const session = () => publicSession(registry.get("s1") as SessionRecord);
  const lastTurn = (): Turn => {
    const found = seen.findLast((e) => e.type === "turn.done");
    if (found?.type !== "turn.done") throw new Error("no turn.done");
    return found.turn;
  };
  const live = async () => {
    const res = await rpc("session.live" as never, { sessionId: "s1" } as never, "device:x");
    return "result" in res ? (res.result as { actions?: TurnStep[] } | null) : null;
  };
  return { clock, hook, tool, session, lastTurn, live, transcript, registry, broker };
}

afterEach(() => {
  resetLiveSteps();
  for (const t of opened.splice(0)) t.remove();
});

const at = (n: number) => new Date(1793620000000 + n * 1000).toISOString();
const use = (id: string, name: string, input: object, n: number, extra = {}) => ({
  type: "assistant",
  timestamp: at(n),
  message: { content: [{ type: "tool_use", id, name, input }] },
  ...extra,
});
const result = (id: string, isError: boolean, n: number) => ({
  type: "user",
  timestamp: at(n),
  message: { content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content: "x" }] },
});

describe("which tool calls run", () => {
  test("a call runs from its tool_use until its tool_result", () => {
    const r = new TimelineReader(CWD, 0);
    r.add(use("a", "Bash", { command: "bun test" }, 1) as never);
    expect(r.running().map((s) => s.step.label)).toEqual(["Running bun test"]);
    r.add(result("a", false, 2) as never);
    expect(r.running()).toEqual([]);
  });

  test("a denied tool ends with its error result, no end hook needed", () => {
    const r = new TimelineReader(CWD, 0);
    r.add(use("den", "Bash", { command: "rm -rf build" }, 1) as never);
    r.add(result("den", true, 2) as never);
    expect(r.running()).toEqual([]);
    expect(r.actions[0]).toMatchObject({ label: "Ran rm -rf build", failed: true });
  });

  test("two running tools with the same label are told apart by id", () => {
    const r = new TimelineReader(CWD, 0);
    r.add(use("d1", "Bash", { command: "grep -rn hello" }, 1) as never);
    r.add(use("d2", "Bash", { command: "grep -rn hello" }, 2) as never);
    expect(r.running().map((s) => s.id)).toEqual(["d1", "d2"]);
    r.add(result("d1", true, 3) as never);
    expect(r.running().map((s) => s.id)).toEqual(["d2"]);
  });

  test("a subagent's calls are not the session's running tools", () => {
    const r = new TimelineReader(CWD, 0);
    r.add(use("ag", "Agent", { description: "Survey" }, 1) as never);
    r.add(use("in", "Bash", { command: "ls" }, 2, { isSidechain: true }) as never);
    expect(r.running().map((s) => s.step.label)).toEqual(["Running an agent: Survey"]);
  });
});

describe("the live step", () => {
  test("a tool denied at the terminal leaves no running step, with no end hook", async () => {
    const t = setup();
    const bash = { command: "rm -rf build" };
    await t.hook("UserPromptSubmit", { prompt: "x" });
    await t.tool("PreToolUse", "den", "Bash", bash);
    expect(t.session().step?.label).toBe("Running rm -rf build");
    const dialog = new AbortController();
    const prompt = t.hook("PermissionRequest", { tool_name: "Bash", tool_input: bash }, dialog.signal);
    expect(t.session().status).toBe("waiting");
    dialog.abort();
    await prompt;
    // Claude Code writes the refusal as the tool's result; no PostToolUse follows.
    t.transcript.hook("PostToolUseFailure", "den", "Bash", {});
    await t.tool("PreToolUse", "rd", "Read", { file_path: `${CWD}/a.ts` });
    expect(t.session().step?.label).toBe("Reading a.ts");
    expect(t.session().status).toBe("working");
    await t.tool("PostToolUse", "rd", "Read", { file_path: `${CWD}/a.ts` });
    t.clock.advance(60);
    expect(t.session().step?.label).toBe("Thinking");
  });

  test("the transcript is read between hooks: a denied tool with no next tool ends at Thinking", async () => {
    const t = setup();
    await t.hook("UserPromptSubmit", { prompt: "x" });
    await t.tool("PreToolUse", "den", "Bash", { command: "rm -rf build" });
    t.transcript.hook("PostToolUseFailure", "den", "Bash", {});
    await waitFor(() => {
      t.clock.advance(60);
      return t.session().step?.label === "Thinking";
    });
  });

  test("an open permission prompt shows its tool before the transcript has the call, and ends with the prompt", async () => {
    const t = setup();
    const bash = { command: "rm -rf build" };
    await t.hook("UserPromptSubmit", { prompt: "x" });
    const dialog = new AbortController();
    const prompt = t.hook("PermissionRequest", { tool_name: "Bash", tool_input: bash }, dialog.signal);
    expect(t.session().step?.label).toBe("Running rm -rf build");
    dialog.abort();
    await prompt;
    t.clock.advance(60);
    expect(t.session().step?.label).toBe("Thinking");
    agentsReport(t.registry, "s1", "busy");
    expect(t.session().status).toBe("working");
  });

  test("a subagent's prompt closing leaves the main prompt's step", async () => {
    const t = setup();
    const bash = { command: "rm -rf build" };
    await t.hook("UserPromptSubmit", { prompt: "x" });
    const main = new AbortController();
    const prompt = t.hook("PermissionRequest", { tool_name: "Bash", tool_input: bash }, main.signal);
    const sub = new AbortController();
    const subPrompt = t.hook(
      "PermissionRequest",
      { tool_name: "Bash", tool_input: { command: "ls" }, agent_id: "a34f" },
      sub.signal,
    );
    sub.abort();
    await subPrompt;
    t.clock.advance(60);
    expect(t.session().step?.label).toBe("Running rm -rf build");
    main.abort();
    await prompt;
  });

  test("a phone Stop on an open prompt never sets working", async () => {
    const t = setup();
    await t.hook("UserPromptSubmit", { prompt: "x" });
    const dialog = new AbortController();
    const prompt = t.hook(
      "PermissionRequest",
      { tool_name: "Bash", tool_input: { command: "ls" } },
      dialog.signal,
    );
    expect(t.session().status).toBe("waiting");
    t.broker.stop("s1", "test");
    await prompt;
    await Promise.resolve();
    expect(t.session().status).toBe("waiting");
  });

  test("a phone Stop with a subagent's prompt also open never sets working", async () => {
    const t = setup();
    await t.hook("UserPromptSubmit", { prompt: "x" });
    const main = t.hook(
      "PermissionRequest",
      { tool_name: "Bash", tool_input: { command: "ls" } },
      new AbortController().signal,
    );
    const sub = t.hook(
      "PermissionRequest",
      { tool_name: "Bash", tool_input: { command: "pwd" }, agent_id: "a34f" },
      new AbortController().signal,
    );
    expect(t.session().status).toBe("waiting");
    t.broker.stop("s1", "test");
    await Promise.all([main, sub]);
    await Promise.resolve();
    expect(t.session().status).toBe("waiting");
  });

  test("two running tools with the same label: the step stays until the second ends", async () => {
    const t = setup();
    const bash = { command: "grep -rn hello" };
    await t.hook("UserPromptSubmit", { prompt: "x" });
    await t.tool("PreToolUse", "d1", "Bash", bash);
    await t.tool("PreToolUse", "d2", "Bash", bash);
    await t.tool("PostToolUseFailure", "d1", "Bash", bash);
    t.clock.advance(60);
    expect(t.session().step?.label).toBe("Running grep -rn hello");
    await t.tool("PostToolUse", "d2", "Bash", bash);
    t.clock.advance(60);
    expect(t.session().step?.label).toBe("Thinking");
  });

  test("a subagent's tools don't change the line", async () => {
    const t = setup();
    await t.hook("UserPromptSubmit", { prompt: "x" });
    await t.tool("PreToolUse", "ag", "Agent", { description: "Print the date" });
    const sub = { agent_id: "a34f" };
    await t.tool("PreToolUse", "in", "Bash", { command: "date" }, sub);
    await t.tool("PostToolUse", "in", "Bash", { command: "date" }, sub);
    expect(t.session().step?.label).toBe("Running an agent: Print the date");
  });

  test("a late end hook after Stop starts nothing", async () => {
    const t = setup();
    await t.hook("UserPromptSubmit", { prompt: "x" });
    await t.tool("PreToolUse", "a", "Read", { file_path: `${CWD}/a.ts` });
    await t.hook("Stop", { last_assistant_message: "Done." });
    const done = t.lastTurn();
    await t.tool("PostToolUse", "a", "Read", { file_path: `${CWD}/a.ts` });
    expect("step" in t.session()).toBe(false);
    expect(t.lastTurn()).toEqual(done);
  });
});

describe("live and finished lists", () => {
  test("the actions a phone saw while the turn ran equal the finished steps", async () => {
    const t = setup();
    await t.hook("UserPromptSubmit", { prompt: "Fix it" });
    await t.tool("PreToolUse", "a", "Grep", { pattern: "total" });
    await t.tool("PostToolUse", "a", "Grep", { pattern: "total" });
    await t.tool("PreToolUse", "b", "Edit", { file_path: `${CWD}/src/cart.ts` });
    await t.tool("PostToolUseFailure", "b", "Edit", { file_path: `${CWD}/src/cart.ts` });
    await t.tool("PreToolUse", "c", "Bash", { command: "bun test" });
    await t.tool("PostToolUse", "c", "Bash", { command: "bun test" });
    const seen = ((await t.live())?.actions ?? []).filter((s) => s.kind !== "thinking");
    await t.hook("Stop", { last_assistant_message: "Done." });
    expect(seen.length).toBe(3);
    expect(t.lastTurn().steps).toEqual(seen);
    expect(t.lastTurn().steps?.map((s) => [s.label, s.failed ?? false])).toEqual([
      ["Searched for “total”", false],
      ["Edited src/cart.ts", true],
      ["Ran bun test", false],
    ]);
  });
});
