import { expect, test } from "bun:test";
import { TURN_STEP_IO_LINES, TURN_STEP_IO_MAX, TurnStep } from "../../protocol/index.ts";
import { fitEvent } from "../src/daemon/promptFit.ts";
import { actionFields, TimelineReader, withoutOutput } from "../src/daemon/timeline.ts";

// Every kind of step carries its input and result for a detail view: redacted, the start kept.

const CWD = "/Users/me/app";
const TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
let n = 0;
const iso = () => new Date(1_790_000_000_000 + ++n * 1000).toISOString();

function run(name: string, input: object, result: unknown, isError = false): TurnStep {
  const id = `toolu_${++n}`;
  const reader = new TimelineReader(CWD);
  reader.add({
    type: "assistant",
    uuid: `a${n}`,
    timestamp: iso(),
    message: { content: [{ type: "tool_use", id, name, input }] },
  });
  reader.add({
    type: "user",
    uuid: `u${n}`,
    timestamp: iso(),
    message: { content: [{ type: "tool_result", tool_use_id: id, content: result, is_error: isError }] },
  });
  const step = reader.actions[0] as TurnStep;
  expect(TurnStep.safeParse(step).success).toBe(true);
  return step;
}

test("an MCP call has its arguments as pretty JSON, a one-line detail and its result", () => {
  const step = run("mcp__render__list_logs", { resource: ["srv-1"], limit: 2 }, [
    { type: "text", text: '{"logs":[]}' },
  ]);
  expect(step.kind).toBe("other");
  expect(step.tool).toBe("list_logs");
  expect(step.detail).toBe('{"resource":["srv-1"],"limit":2}');
  expect(step.input).toBe('{\n  "resource": [\n    "srv-1"\n  ],\n  "limit": 2\n}');
  expect(step.result).toBe('{"logs":[]}');
});

test("a secret inside an argument is redacted in the input, the detail and the result", () => {
  const step = run("mcp__x__call", { header: `Bearer ${TOKEN}`, note: `a\nb ${TOKEN}` }, `ok ${TOKEN}`);
  for (const text of [step.input, step.detail, step.result]) {
    expect(text).toBeDefined();
    expect(text).not.toContain(TOKEN);
  }
});

test("an edit shows its removed and added lines, a write its content", () => {
  const edit = run(
    "Edit",
    { file_path: `${CWD}/src/cart.ts`, old_string: "a\nb", new_string: "c" },
    "The file has been updated.",
  );
  expect(edit.input).toBe("- a\n- b\n+ c");
  expect(edit.detail).toBe("src/cart.ts");
  const write = run("Write", { file_path: `${CWD}/notes.md`, content: "# Notes\nline" }, "File created");
  expect(write.input).toBe("# Notes\nline");
});

test("a read keeps its path as detail and the start of the file as result", () => {
  const step = run("Read", { file_path: `${CWD}/src/cart.ts` }, "1\tconst a = 1\n2\tconst b = 2");
  expect(step.detail).toBe("src/cart.ts");
  expect(step.input).toBeUndefined();
  expect(step.result).toBe("1\tconst a = 1\n2\tconst b = 2");
});

test("a search has its pattern and matches", () => {
  const step = run("Grep", { pattern: "total", path: `${CWD}/src` }, "src/cart.ts\nsrc/money.ts");
  expect(step.detail).toBe("total in src");
  expect(step.result).toBe("src/cart.ts\nsrc/money.ts");
});

test("a web fetch has its URL and prompt, a web search its query", () => {
  const fetched = run("WebFetch", { url: "https://example.com/docs", prompt: "What mode?" }, "Half to even.");
  expect(fetched.detail).toBe("https://example.com/docs");
  expect(fetched.input).toBe("https://example.com/docs\n\nWhat mode?");
  expect(fetched.result).toBe("Half to even.");
  const searched = run("WebSearch", { query: "bun test timeout" }, "Results");
  expect(searched.detail).toBe("bun test timeout");
  expect(searched.input).toBe("bun test timeout");
});

test("an agent has its prompt and its report; a background launch's own note is no report", () => {
  const done = run("Agent", { description: "Check it", prompt: "Look.\nReport." }, "Two places round.");
  expect(done.input).toBe("Look.\nReport.");
  expect(done.result).toBe("Two places round.");
  const background = run(
    "Agent",
    { description: "Check it", prompt: "Look.", run_in_background: true },
    "Async agent launched successfully.\nagentId: a1",
  );
  expect(background.input).toBe("Look.");
  expect(background.result).toBeUndefined();
});

test("a long result keeps its start and says it was cut", () => {
  const lines = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n");
  const step = run("mcp__x__big", { a: 1 }, lines);
  expect(step.resultCut).toBe(true);
  expect(step.result?.split("\n").length).toBeLessThanOrEqual(TURN_STEP_IO_LINES);
  expect(step.result?.startsWith("line 0\n")).toBe(true);
  const wide = run("mcp__x__wide", { a: 1 }, "x".repeat(TURN_STEP_IO_MAX * 3));
  expect(wide.result?.length).toBeLessThanOrEqual(TURN_STEP_IO_MAX);
  expect(wide.resultCut).toBe(true);
});

test("an error result is kept, and a blank one adds nothing", () => {
  expect(run("mcp__x__fail", { a: 1 }, "Not found", true).result).toBe("Not found");
  expect(run("mcp__x__empty", { a: 1 }, "  \n").result).toBeUndefined();
});

test("a tool with no input has no input fields", () => {
  const fields = actionFields("mcp__x__ping", {}, CWD);
  expect(fields.input).toBeUndefined();
  expect(fields.detail).toBeUndefined();
});

test("phones that don't reassemble pieces get steps without input and result", () => {
  const step = run("mcp__x__call", { a: 1 }, "out");
  const plain = withoutOutput(step);
  expect(plain.input).toBeUndefined();
  expect(plain.result).toBeUndefined();
  expect(plain.detail).toBe(step.detail);
  const done = fitEvent({ type: "turn.done", turn: { steps: [step] } }) as unknown as {
    turn: { steps: TurnStep[] };
  };
  expect(done.turn.steps[0]?.result).toBeUndefined();
});
