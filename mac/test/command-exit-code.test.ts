import { describe, expect, test } from "bun:test";
import { TimelineReader } from "../src/daemon/timeline.ts";

// A shell command's step says how it ended: 0 when it went well, the code when it failed, nothing otherwise.

const CWD = "/Users/me/Projects/my-app";
const iso = (at: number) => new Date(at).toISOString();
const bash = (id: string, at: number) => ({
  type: "assistant",
  uuid: `a-${id}`,
  timestamp: iso(at),
  message: { content: [{ type: "tool_use", id, name: "Bash", input: { command: "bun test" } }] },
});
const result = (id: string, at: number, content: string, isError: boolean, toolUseResult: unknown = {}) => ({
  type: "user",
  uuid: `r-${id}`,
  timestamp: iso(at),
  message: { content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content }] },
  toolUseResult,
});

describe("exit code", () => {
  test("a command that ended well says 0", () => {
    const r = new TimelineReader(CWD, 0);
    r.add(bash("ok", 10));
    r.add(result("ok", 20, "2 pass", false, { stdout: "2 pass", stderr: "" }));
    expect(r.actions[0]?.exitCode).toBe(0);
  });

  test("a failed command says the code of its Exit code line", () => {
    const r = new TimelineReader(CWD, 0);
    r.add(bash("f", 10));
    r.add(result("f", 20, "Exit code 137\nKilled", true, "Error: Exit code 137"));
    expect(r.actions[0]).toMatchObject({ failed: true, exitCode: 137 });
  });

  test("a non-zero exit reported without an error and an interrupted command say nothing", () => {
    const r = new TimelineReader(CWD, 0);
    r.add(bash("g", 10));
    r.add(
      result("g", 20, "", false, { stdout: "", stderr: "", returnCodeInterpretation: "No matches found" }),
    );
    r.add(bash("i", 30));
    r.add(result("i", 40, "partial", false, { stdout: "partial", interrupted: true }));
    expect(r.actions.map((s) => s.exitCode)).toEqual([undefined, undefined]);
  });

  test("a refused call, a background launch and a call still waiting say nothing", () => {
    const r = new TimelineReader(CWD, 0);
    r.add(bash("no", 10));
    r.add(result("no", 20, "The user doesn't want to proceed", true, "Error: refused"));
    r.add(bash("bg", 30));
    r.add(result("bg", 40, "", false, { stdout: "", backgroundTaskId: "bx1" }));
    r.add(bash("wait", 50));
    expect(r.actions.map((s) => s.exitCode)).toEqual([undefined, undefined, undefined]);
  });
});
