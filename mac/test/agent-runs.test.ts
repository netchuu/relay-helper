import { describe, expect, test } from "bun:test";
import type { TurnStep } from "../../protocol/index.ts";
import { AgentRuns, isAgentTool, textOf } from "../src/daemon/agents.ts";

const T0 = Date.parse("2026-11-09T10:00:00.000Z");

const step = (id: string, label = "Ran an agent: Review"): TurnStep => ({ kind: "agent", label, at: T0, id });

describe("isAgentTool", () => {
  test("only Task and Agent", () => {
    expect(isAgentTool("Task")).toBe(true);
    expect(isAgentTool("Agent")).toBe(true);
    for (const n of ["Workflow", "task", "agent", "", "Task ", "Bash"]) expect(isAgentTool(n)).toBe(false);
  });
});

describe("textOf", () => {
  test("a string stays as it is", () => {
    expect(textOf("hello")).toBe("hello");
    expect(textOf("")).toBe("");
  });

  test("text blocks join with a newline and other blocks are left out", () => {
    expect(
      textOf([
        { type: "text", text: "one" },
        { type: "image", source: {} },
        { type: "text", text: "two" },
      ]),
    ).toBe("one\n\ntwo");
  });

  test("malformed input gives an empty text", () => {
    for (const bad of [undefined, null, 5, true, {}, { type: "text", text: "x" }])
      expect(textOf(bad)).toBe("");
    expect(textOf([null, undefined, 3, "str", { type: "text" }, { type: "text", text: 7 }, {}]).trim()).toBe(
      "",
    );
  });
});

describe("AgentRuns", () => {
  test("a started call runs until its result", () => {
    const runs = new AgentRuns(null, null);
    expect(runs.empty).toBe(true);
    const s = step("a1");
    runs.start(s, "Agent", { prompt: "review" }, "u1");
    expect(runs.empty).toBe(false);
    expect(s.running).toBe(true);
    expect(s.label).toBe("Running an agent: Review");
    expect(runs.result("a1", "All good", T0 + 5000)).toBe(true);
    expect(s.running).toBeUndefined();
    expect(s.label).toBe("Ran an agent: Review");
    expect(s.durationMs).toBe(5000);
  });

  test("starting the same call twice keeps the first step", () => {
    const runs = new AgentRuns(null, null);
    const first = step("a1");
    const second = step("a1");
    runs.start(first, "Agent", undefined, undefined);
    runs.start(second, "Agent", undefined, undefined);
    expect(second.running).toBeUndefined();
    runs.start(step(""), "Agent", undefined, undefined);
    expect(runs.empty).toBe(false);
  });

  test("a launched-only result keeps a background agent running until its notification", () => {
    const runs = new AgentRuns(null, null);
    const s = step("a1");
    runs.start(s, "Agent", {}, "u1");
    runs.result("a1", "Async agent launched successfully", T0 + 1000);
    expect(s.running).toBe(true);
    const changed = runs.notification(
      "<task-notification><tool-use-id>a1</tool-use-id></task-notification>",
      T0 + 9000,
    );
    expect(changed).toEqual([s]);
    expect(s.running).toBeUndefined();
    expect(s.durationMs).toBe(9000);
  });

  test("a second result or a repeated notification changes nothing", () => {
    const runs = new AgentRuns(null, null);
    const s = step("a1");
    runs.start(s, "Agent", {}, undefined);
    expect(runs.result("a1", "done", T0 + 1000)).toBe(true);
    expect(runs.result("a1", "again", T0 + 2000)).toBe(false);
    expect(s.durationMs).toBe(1000);
    runs.notification("<tool-use-id>a1</tool-use-id>", T0 + 3000);
    expect(s.durationMs).toBe(3000);
    expect(runs.notification("<tool-use-id>a1</tool-use-id>", T0 + 8000)).toEqual([]);
    expect(s.durationMs).toBe(3000);
  });

  test("results and notifications for unknown calls or without ids are ignored", () => {
    const runs = new AgentRuns(null, null);
    expect(runs.result("nope", "x", T0)).toBe(false);
    expect(runs.notification("<tool-use-id>nope</tool-use-id>", T0)).toEqual([]);
    expect(runs.notification("no ids here", T0)).toEqual([]);
    expect(runs.notification("", Number.NaN)).toEqual([]);
  });

  test("an unreadable time falls back to now", () => {
    const runs = new AgentRuns(null, null);
    const s = step("a1");
    s.at = Date.now() - 2000;
    runs.start(s, "Agent", {}, undefined);
    runs.result("a1", "ok", Number.NaN);
    expect(s.running).toBeUndefined();
    expect(s.durationMs).toBeGreaterThanOrEqual(2000);
  });

  test("a workflow keeps running after its launch result", () => {
    const runs = new AgentRuns(null, null);
    const s = step("w1", "Ran the deploy workflow");
    runs.start(s, "Workflow", {}, "u1");
    runs.result("w1", "Workflow started", T0 + 1000);
    expect(s.running).toBe(true);
    expect(s.label).toBe("Running the deploy workflow");
    runs.notification("<tool-use-id>w1</tool-use-id>", T0 + 4000);
    expect(s.running).toBeUndefined();
    expect(s.label).toBe("Ran the deploy workflow");
  });

  test("finalize ends what still runs when the turn is over", () => {
    const runs = new AgentRuns(null, null);
    const s = step("a1");
    runs.start(s, "Agent", {}, undefined);
    runs.finalize();
    expect(s.running).toBeUndefined();
    expect(s.label).toBe("Ran an agent: Review");
  });

  test("sidechain entries count as the owner's steps", () => {
    const runs = new AgentRuns(null, null);
    const s = step("a1");
    runs.start(s, "Agent", { prompt: "look at it" }, "u1");
    const changed = runs.sidechain({
      type: "assistant",
      uuid: "e1",
      parentUuid: "u1",
      timestamp: new Date(T0 + 1000).toISOString(),
      message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "/a/lib.ts" } }] },
    } as never);
    expect(changed).toEqual([s]);
    expect(s.stepCount).toBe(1);
    expect(s.children?.length).toBe(1);
  });

  test("a sidechain entry with no owner changes nothing", () => {
    const runs = new AgentRuns(null, null);
    expect(runs.sidechain({ type: "user", uuid: "e1", parentUuid: "zzz" } as never)).toEqual([]);
    runs.start(step("a1"), "Agent", {}, "u1");
    runs.start(step("a2"), "Agent", {}, "u1");
    expect(runs.sidechain({ type: "user", uuid: "e2", parentUuid: "u1", message: {} } as never)).toEqual([]);
  });

  test("refresh without transcripts changes nothing", () => {
    const runs = new AgentRuns(null, null);
    expect(runs.refresh()).toEqual([]);
    runs.start(step("a1"), "Agent", {}, undefined);
    expect(runs.refresh()).toEqual([]);
  });
});
