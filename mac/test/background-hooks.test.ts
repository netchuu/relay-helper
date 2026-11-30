// Background work through the hooks: agent activity, a shell's title, and an ended session's upsert.
import { afterEach, expect, test } from "bun:test";
import type { RelayEvent } from "../../protocol/index.ts";
import type { RelayConfig } from "../src/config.ts";
import {
  BackgroundTracker,
  backgroundOf,
  resetBackground,
  runsInBackground,
} from "../src/daemon/background.ts";
import { Broker } from "../src/daemon/broker.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { HookHandler } from "../src/daemon/hooks.ts";
import type { PresenceMonitor } from "../src/daemon/presence.ts";
import { Registry } from "../src/daemon/registry.ts";

const SHELL = {
  id: "bonwwqtte",
  type: "shell",
  status: "running",
  description: "Wait two minutes",
  command: "sleep 120",
};
const AGENT = {
  id: "a009ac2509eecfda6",
  type: "subagent",
  status: "running",
  description: "Count to three slowly",
  agent_type: "general-purpose",
};
afterEach(() => resetBackground());
function setup() {
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  const broker = new Broker(db, events);
  const presence = { noteLocalActivity() {} } as unknown as PresenceMonitor;
  const hooks = new HookHandler({
    db,
    events,
    registry,
    broker,
    presence,
    config: { previewChars: 600 } as RelayConfig,
    background: new BackgroundTracker(events, { throttleMs: 0 }),
  });
  const seen: RelayEvent[] = [];
  events.subscribe((e) => seen.push(e));
  const hook = (event: string, fields: Record<string, unknown> = {}) =>
    hooks.handle(
      { payload: { hook_event_name: event, session_id: "s1", cwd: "/Users/me/app", ...fields }, env: {} },
      new AbortController().signal,
    );
  return { hook, registry, seen };
}

test("an agent's PostToolUse gives its activity", async () => {
  const t = setup();
  await t.hook("Stop", { last_assistant_message: "ok", background_tasks: [AGENT] });
  await t.hook("PostToolUse", {
    tool_use_id: "u1",
    tool_name: "Bash",
    tool_input: { command: "sleep 15" },
    tool_response: {},
    agent_id: AGENT.id,
  });
  expect(backgroundOf("s1")[0]?.activity?.label).toBe("Running sleep 15");
});

test("a shell's title is never empty, whatever its command", async () => {
  const t = setup();
  const cmds = ["| grep x", "> out.log", "&& ls", "cd /tmp && ", "FOO=1 ", "2>&1"];
  await t.hook("Stop", {
    last_assistant_message: "ok",
    background_tasks: cmds.map((command, i) => ({ id: `c${i}`, type: "shell", status: "running", command })),
  });
  const titles = backgroundOf("s1").map((x) => x.title);
  console.log(JSON.stringify(titles));
  for (const title of titles) expect(title.trim()).not.toBe("");
});

test("an ended session's upsert (reconcile) carries no stale background", async () => {
  const t = setup();
  await t.hook("Stop", { last_assistant_message: "ok", background_tasks: [SHELL] });
  t.registry.setStatus("s1", "ended");
  const up = t.seen.filter((e) => e.type === "session.upsert").at(-1);
  expect(up?.type === "session.upsert" && up.session.status).toBe("ended");
  expect(up?.type === "session.upsert" && up.session.background).toBeUndefined();
});

test("an agent's tool call just before the Stop that first lists it is its activity", async () => {
  const t = setup();
  await t.hook("UserPromptSubmit", { prompt: "Start an agent" });
  await t.hook("PreToolUse", {
    tool_use_id: "u1",
    tool_name: "Bash",
    tool_input: { command: "sleep 15" },
    agent_id: AGENT.id,
    agent_type: "general-purpose",
  });
  await t.hook("Stop", { last_assistant_message: "ok", background_tasks: [AGENT] });
  expect(backgroundOf("s1")[0]?.activity?.label).toBe("Running sleep 15");
});

test("an agent's prompt, seen when it started, is on its background task", async () => {
  const t = setup();
  await t.hook("UserPromptSubmit", { prompt: "Start an agent" });
  await t.hook("PreToolUse", {
    tool_use_id: "u9",
    tool_name: "Agent",
    tool_input: {
      description: AGENT.description,
      prompt: "Count to three.\nSay each number.",
      run_in_background: true,
    },
  });
  await t.hook("Stop", { last_assistant_message: "ok", background_tasks: [AGENT] });
  const task = backgroundOf("s1")[0];
  expect(task?.prompt).toBe("Count to three.\nSay each number.");
  await t.hook("Stop", { last_assistant_message: "ok", background_tasks: [AGENT] });
  expect(backgroundOf("s1")[0]?.prompt).toBe("Count to three.\nSay each number.");
});

test("agents that share a description each get their own prompt", async () => {
  const t = setup();
  await t.hook("UserPromptSubmit", { prompt: "Start two agents" });
  for (const [id, prompt] of [
    ["u1", "Prompt A"],
    ["u2", "Prompt B"],
  ]) {
    await t.hook("PreToolUse", {
      tool_use_id: id,
      tool_name: "Agent",
      tool_input: { description: "Review", prompt, run_in_background: true },
    });
  }
  const mk = (id: string) => ({ id, type: "agent", status: "running", description: "Review" });
  await t.hook("Stop", { last_assistant_message: "ok", background_tasks: [mk("a1"), mk("a2")] });
  expect(backgroundOf("s1").map((x) => [x.id, x.prompt])).toEqual([
    ["a1", "Prompt A"],
    ["a2", "Prompt B"],
  ]);
});

test("a foreground agent with the same description doesn't lend its prompt", async () => {
  const t = setup();
  await t.hook("UserPromptSubmit", { prompt: "Start two agents" });
  await t.hook("PreToolUse", {
    tool_use_id: "u1",
    tool_name: "Agent",
    tool_input: { description: "Review", prompt: "FOREGROUND" },
  });
  await t.hook("PreToolUse", {
    tool_use_id: "u2",
    tool_name: "Agent",
    tool_input: { description: "Review", prompt: "BACKGROUND", run_in_background: true },
  });
  const task = { id: "a1", type: "agent", status: "running", description: "Review" };
  await t.hook("Stop", { last_assistant_message: "ok", background_tasks: [task] });
  expect(backgroundOf("s1")[0]?.prompt).toBe("BACKGROUND");
});

test("a workflow is listed with its own kind, and every non-shell task counts as running", async () => {
  const t = setup();
  const workflow = { id: "w1", type: "workflow", status: "running", description: "Build issue 12" };
  await t.hook("Stop", { last_assistant_message: "ok", background_tasks: [SHELL, AGENT, workflow] });
  expect(backgroundOf("s1").map((x) => x.kind)).toEqual(["shell", "agent", "workflow"]);
  expect(runsInBackground("s1")).toBe(true);
});
