// A finished agent's report and a running shell's latest lines, asked for by task id.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackgroundOutput, RpcSchemas } from "../../protocol/index.ts";
import { BackgroundTracker, notifiedResult, resetBackground } from "../src/daemon/background.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { Registry } from "../src/daemon/registry.ts";
import { createRpc, type RpcDeps } from "../src/daemon/rpc.ts";

const AGENT = { id: "a345fef3c1ecfb88a", type: "subagent", status: "running", description: "Check it" };
const SHELL = { id: "bn6nhog3e", type: "shell", status: "running", command: "npm run dev" };
const note = (id: string, result: string) =>
  `<task-notification>\n<task-id>${id}</task-id>\n<tool-use-id>toolu_1</tool-use-id>\n<output-file>/tmp/x/${id}.output</output-file>\n<status>completed</status>\n<summary>Agent finished</summary>\n<result>${result}</result>\n<usage><tool_uses>0</tool_uses></usage>\n</task-notification>`;

let root: string;
let tracker: BackgroundTracker;
let call: (method: string, params: object) => Promise<unknown>;

const tasksDir = (session = "s1") => {
  const dir = join(root, "claude-501", "-tmp-proj", session, "tasks");
  mkdirSync(dir, { recursive: true });
  return dir;
};

beforeEach(() => {
  resetBackground();
  root = mkdtempSync(join(tmpdir(), "relay-bgout-"));
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  registry.touch("s1", { cwd: "/tmp/x", name: "x" });
  tracker = new BackgroundTracker(events, { throttleMs: 0, tasksRoot: root });
  const rpc = createRpc({
    db,
    events,
    registry,
    broker: { listOpen: () => [] },
    background: tracker,
  } as unknown as RpcDeps);
  call = async (method, params) => (await rpc(method as never, params, "device:a")) as unknown;
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("a finished agent's result", () => {
  test("is what its notification reported", async () => {
    tracker.stopped("s1", [AGENT]);
    tracker.notified("s1", note(AGENT.id, "Found 2 bugs.\n\nBoth fixed."));
    const res = (await call("session.backgroundOutput", { sessionId: "s1", taskId: AGENT.id })) as {
      result: unknown;
    };
    expect(BackgroundOutput.parse(res.result)).toEqual({ result: "Found 2 bugs.\n\nBoth fixed." });
  });

  test("keeps tags inside the report and redacts secrets", () => {
    tracker.notified(
      "s1",
      note("t1", "Use <result>x</result> not sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789"),
    );
    const out = tracker.output("s1", "t1").result ?? "";
    expect(out).toStartWith("Use <result>x</result> not");
    expect(out).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
  });

  test("a report cut at the limit says so; a second report replaces the first", () => {
    tracker.notified("s1", note("t1", "word ".repeat(1000)));
    expect(tracker.output("s1", "t1").resultCut).toBe(true);
    tracker.notified("s1", note("t1", "Second."));
    expect(tracker.output("s1", "t1")).toEqual({ result: "Second." });
  });

  test("is empty for a task that has none, and goes with the session", () => {
    expect(tracker.output("s1", "nope")).toEqual({});
    tracker.notified("s1", note("t1", "Done."));
    tracker.clear("s1");
    expect(tracker.output("s1", "t1")).toEqual({});
  });

  test("a running agent has none yet", () => {
    tracker.stopped("s1", [AGENT]);
    expect(tracker.output("s1", AGENT.id)).toEqual({});
  });

  test("notifiedResult reads to the last closing tag", () => {
    expect(notifiedResult("<result>a</result> <result>b</result>")).toBe("a</result> <result>b");
    expect(notifiedResult("<task-notification></task-notification>")).toBeNull();
  });
});

describe("a running shell's latest output", () => {
  test("is the last lines of its file, redacted, without control codes", () => {
    tracker.stopped("s1", [SHELL]);
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
    writeFileSync(join(tasksDir(), `${SHELL.id}.output`), `${lines.join("\n")}\n\u001b[32mready\u001b[0m\n`);
    const out = tracker.output("s1", SHELL.id);
    expect(out.output?.split("\n")).toEqual([...lines.slice(-19), "ready"]);
    expect(out.outputCut).toBe(true);
  });

  test("shows new lines the next time it is asked", () => {
    tracker.stopped("s1", [SHELL]);
    const file = join(tasksDir(), `${SHELL.id}.output`);
    writeFileSync(file, "one\n");
    expect(tracker.output("s1", SHELL.id)).toEqual({ output: "one" });
    writeFileSync(file, "one\ntwo\n");
    expect(tracker.output("s1", SHELL.id)).toEqual({ output: "one\ntwo" });
  });

  test("reads only the end of a huge file", () => {
    tracker.stopped("s1", [SHELL]);
    writeFileSync(join(tasksDir(), `${SHELL.id}.output`), `${"x".repeat(5_000_000)}\nlast line\n`);
    expect(tracker.output("s1", SHELL.id).output).toBe("last line");
  });

  test("is empty before it prints, and when the file is not there", () => {
    tracker.stopped("s1", [SHELL]);
    expect(tracker.output("s1", SHELL.id)).toEqual({});
    writeFileSync(join(tasksDir(), `${SHELL.id}.output`), "\n");
    expect(tracker.output("s1", SHELL.id)).toEqual({});
  });

  test("never follows a link, so an agent's transcript stays closed", () => {
    tracker.stopped("s1", [{ ...SHELL, id: "linked" }]);
    const secret = join(root, "secret.txt");
    writeFileSync(secret, "private\n");
    symlinkSync(secret, join(tasksDir(), "linked.output"));
    expect(tracker.output("s1", "linked")).toEqual({});
  });

  test("an id that climbs out of the folder finds nothing", () => {
    tracker.stopped("s1", [{ ...SHELL, id: "../../../secret" }]);
    writeFileSync(join(root, "secret.output"), "private\n");
    expect(tracker.output("s1", "../../../secret")).toEqual({});
  });
});

test("the request needs a session and a task", async () => {
  expect(RpcSchemas["session.backgroundOutput"].safeParse({ sessionId: "s1" }).success).toBe(false);
  await expect(call("session.backgroundOutput", { sessionId: "gone", taskId: "x" })).resolves.toMatchObject({
    error: { code: "not_found" },
  });
});
