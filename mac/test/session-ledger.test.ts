import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AgentRow,
  parseAgentRows,
  SessionLedger,
  ShadowCheck,
  takeSnapshot,
  worthLooking,
} from "../src/daemon/ledger.ts";

const rows = JSON.parse(
  readFileSync(join(import.meta.dir, "../../protocol/fixtures/agents-rows.json"), "utf8"),
) as Record<string, AgentRow>;
const id = (row: AgentRow, over: Partial<AgentRow> = {}): AgentRow => ({ ...row, ...over, sessionId: "s1" });
const busy = id(rows.interactiveBusy as AgentRow);
const idle = id(rows.interactiveIdle as AgentRow);

test("an idle row and a busy row set the status and the kind", () => {
  const l = new SessionLedger();
  l.snapshot([busy], 10);
  expect(l.status("s1")).toBe("working");
  expect(l.kind("s1")).toBe("interactive");
  l.snapshot([idle], 20);
  expect(l.status("s1")).toBe("idle");
});

test("a hook that arrives while a snapshot runs wins over it", () => {
  const l = new SessionLedger();
  l.snapshot([idle], 10);
  l.hook("s1", "UserPromptSubmit", {}, 150);
  l.snapshot([idle], 100);
  expect(l.status("s1")).toBe("working");
  l.snapshot([busy], 200);
  expect(l.get("s1")?.observedAt).toBe(200);
});

test("Esc without a hook: the next snapshot says idle", () => {
  const l = new SessionLedger();
  l.hook("s1", "UserPromptSubmit", {}, 10);
  l.hook("s1", "PreToolUse", {}, 12);
  expect(l.status("s1")).toBe("working");
  l.snapshot([idle], 20);
  expect(l.status("s1")).toBe("idle");
});

test("compacting by itself leaves the state as it was, before and after it", () => {
  const l = new SessionLedger();
  for (const [event, status] of [
    ["Stop", "idle"],
    ["UserPromptSubmit", "working"],
  ] as const) {
    l.hook("s1", event, {}, 10);
    l.hook("s1", "PreCompact", { trigger: "auto" }, 20);
    l.hook("s1", "SessionStart", { source: "compact" }, 30);
    expect(l.status("s1")).toBe(status);
  }
});

test("a /compact that fires no Stop ends with the next idle snapshot", () => {
  const l = new SessionLedger();
  l.hook("s1", "PreCompact", { trigger: "manual" }, 10);
  expect(l.status("s1")).toBe("working");
  l.snapshot([idle], 20);
  expect(l.status("s1")).toBe("idle");
});

test("a failed turn (context full) is idle, and stays idle on a busy snapshot", () => {
  const l = new SessionLedger();
  l.hook("s1", "UserPromptSubmit", {}, 10);
  l.hook("s1", "StopFailure", { error: "invalid_request" }, 20);
  expect(l.status("s1")).toBe("idle");
  l.snapshot([busy], 30);
  expect(l.status("s1")).toBe("idle");
});

test("a busy session stays working across a long silence with no timer", () => {
  const l = new SessionLedger();
  l.hook("s1", "UserPromptSubmit", {}, 10);
  l.snapshot([busy], 20);
  l.snapshot([busy], 20 + 8 * 3_600_000);
  expect(l.status("s1")).toBe("working");
});

test("busy only because of background shells is idle until a new turn starts", () => {
  const l = new SessionLedger();
  l.hook("s1", "UserPromptSubmit", {}, 10);
  l.hook("s1", "Stop", { background_tasks: [{ id: "b1" }] }, 20);
  l.snapshot([busy], 30);
  expect(l.status("s1")).toBe("idle");
  l.hook("s1", "UserPromptSubmit", {}, 40);
  l.snapshot([busy], 50);
  expect(l.status("s1")).toBe("working");
});

test("a permission request is waiting, and the next tool means it went on", () => {
  const l = new SessionLedger();
  l.hook("s1", "PermissionRequest", {}, 10);
  expect(l.status("s1")).toBe("waiting");
  l.hook("s1", "PostToolUse", {}, 20);
  expect(l.status("s1")).toBe("working");
  l.hook("s1", "Notification", { notification_type: "permission_prompt" }, 30);
  expect(l.status("s1")).toBe("waiting");
});

test("a waiting daemon row keeps what it waits for", () => {
  const l = new SessionLedger();
  l.snapshot([id(rows.daemonBlocked as AgentRow)], 10);
  expect(l.get("s1")).toMatchObject({
    status: "waiting",
    waitingFor: "permission prompt",
    kind: "background",
    pid: 57646,
  });
  l.snapshot([id(rows.daemonWorking as AgentRow)], 20);
  expect(l.get("s1")?.waitingFor).toBeUndefined();
  expect(l.status("s1")).toBe("working");
});

test("stopped, failed and exited daemon rows end the session, and a later hook wakes it", () => {
  const exitedDone = { ...(rows.daemonDone as AgentRow), pid: undefined, status: undefined };
  for (const row of [rows.daemonStopped, rows.daemonFailed, exitedDone] as AgentRow[]) {
    const l = new SessionLedger();
    l.snapshot([id(row)], 10);
    expect(l.status("s1")).toBe("ended");
    l.snapshot([id(row)], 20);
    expect(l.status("s1")).toBe("ended");
    l.hook("s1", "UserPromptSubmit", {}, 30);
    expect(l.status("s1")).toBe("working");
  }
});

test("a daemon session whose task is done but whose process lives is idle, not ended", () => {
  const l = new SessionLedger();
  l.snapshot([id(rows.daemonDone as AgentRow)], 10);
  expect(l.status("s1")).toBe("idle");
  expect(l.get("s1")?.pid).toBe(60627);
  l.snapshot([id(rows.daemonDone as AgentRow)], 20);
  expect(l.status("s1")).toBe("idle");
});

test("a done daemon session that vanishes from the list ends after two snapshots", () => {
  const l = new SessionLedger();
  l.snapshot([id(rows.daemonDone as AgentRow)], 10);
  l.snapshot([], 20);
  expect(l.status("s1")).toBe("idle");
  l.snapshot([], 30);
  expect(l.status("s1")).toBe("ended");
});

test("SessionEnd ends it, and no snapshot revives it", () => {
  const l = new SessionLedger();
  l.hook("s1", "SessionEnd", { reason: "other" }, 50);
  l.snapshot([busy], 40);
  expect(l.status("s1")).toBe("ended");
  l.snapshot([busy], 60);
  expect(l.status("s1")).toBe("ended");
});

test("an interactive row missing from two snapshots in a row has ended, one is not enough", () => {
  const l = new SessionLedger();
  l.snapshot([busy], 10);
  l.snapshot([], 20);
  expect(l.status("s1")).toBe("working");
  l.snapshot([busy], 30);
  l.snapshot([], 40);
  expect(l.status("s1")).toBe("working");
  l.snapshot([], 50);
  expect(l.status("s1")).toBe("ended");
});

test("a snapshot that started before a hook does not count towards missing", () => {
  const l = new SessionLedger();
  l.snapshot([busy], 10);
  l.hook("s1", "PreToolUse", {}, 100);
  l.snapshot([], 50);
  l.snapshot([], 60);
  expect(l.status("s1")).toBe("working");
});

test("parseAgentRows keeps the fields and drops rows without a session id", () => {
  const text = JSON.stringify([rows.daemonFailed, { pid: 1, kind: "interactive" }, rows.daemonBlocked]);
  expect(parseAgentRows(text).map((r) => r.sessionId)).toEqual([
    (rows.daemonFailed as AgentRow).sessionId,
    (rows.daemonBlocked as AgentRow).sessionId,
  ]);
  expect(() => parseAgentRows("{}")).toThrow();
});

test("takeSnapshot stamps the snapshot with the time it started, not when it returned", async () => {
  const l = new SessionLedger();
  let t = 100;
  const list = async () => {
    l.hook("s1", "UserPromptSubmit", {}, 150);
    t = 200;
    return JSON.stringify([idle]);
  };
  expect(await takeSnapshot(l, list, () => t)).toBe(true);
  expect(l.status("s1")).toBe("working");
  expect(
    await takeSnapshot(
      l,
      async () => "nope",
      () => t,
    ),
  ).toBe(false);
});

test("the shadow check logs one line per disagreement that holds for two looks", () => {
  const l = new SessionLedger();
  const lines: string[] = [];
  const check = new ShadowCheck(l, (line) => lines.push(line));
  l.snapshot([idle], 10);
  const reg = [{ id: "s1", status: "working", kind: "interactive" }];
  expect(check.check(reg)).toEqual([]);
  expect(check.check(reg)).toHaveLength(1);
  expect(check.check(reg)).toEqual([]);
  expect(lines[0]).toContain("ledger=idle registry=working");
  expect(check.check([{ id: "s1", status: "idle", kind: "interactive" }])).toEqual([]);
  expect(check.check([{ id: "s1", status: "idle", kind: "background" }])).toEqual([]);
  expect(check.check([{ id: "s1", status: "idle", kind: "background" }])).toHaveLength(1);
});

test("the shadow check treats an unknown registry kind as no claim", () => {
  const l = new SessionLedger();
  const check = new ShadowCheck(l, () => {});
  l.snapshot([idle], 10);
  const reg = [{ id: "s1", status: "idle", kind: "unknown" }];
  check.check(reg);
  expect(check.check(reg)).toEqual([]);
});

test("the shadow check logs a session the registry ended while the ledger sees it working", () => {
  const l = new SessionLedger();
  const check = new ShadowCheck(l, () => {});
  l.snapshot([busy], 10);
  const reg = [{ id: "s1", status: "ended", kind: "interactive" }];
  check.check(reg);
  expect(check.check(reg)[0]).toContain("ledger=working registry=ended");
});

test("a snapshot that still lists a session ended by SessionEnd does not wake it", () => {
  const l = new SessionLedger();
  l.hook("s1", "SessionEnd", {}, 10);
  l.snapshot([idle], 20);
  expect(l.status("s1")).toBe("ended");
  l.hook("s1", "SessionStart", {}, 30);
  expect(l.status("s1")).toBe("idle");
});

test("snapshots are taken only while a live session exists", () => {
  expect(worthLooking([])).toBe(false);
  expect(worthLooking([{ id: "a", status: "ended" }])).toBe(false);
  expect(worthLooking([{ id: "a", status: "idle" }])).toBe(true);
});

test("a background agent's tool call after the turn ended does not open a turn", () => {
  const l = new SessionLedger();
  l.hook("s1", "UserPromptSubmit", {}, 10);
  l.hook("s1", "Stop", {}, 20);
  l.hook("s1", "PreToolUse", { agent_id: "a1" }, 30);
  l.hook("s1", "PostToolUse", { agent_id: "a1" }, 40);
  expect(l.status("s1")).toBe("idle");
  l.snapshot([busy], 50);
  expect(l.status("s1")).toBe("idle");
});

test("a background agent's tool call does not close or change an open turn", () => {
  const l = new SessionLedger();
  l.hook("s1", "UserPromptSubmit", {}, 10);
  l.hook("s1", "PostToolUse", { agent_id: "a1" }, 20);
  l.snapshot([busy], 30);
  expect(l.status("s1")).toBe("working");
});

test("a daemon row that has a state and no status yet is read from the state", () => {
  const l = new SessionLedger();
  l.snapshot([id(rows.daemonStarting as AgentRow)], 10);
  expect(l.status("s1")).toBe("working");
  l.snapshot([id(rows.daemonStarting as AgentRow, { state: "blocked" })], 20);
  expect(l.status("s1")).toBe("waiting");
});

test("a session known only from hooks has no kind, so the shadow check makes no claim about it", () => {
  const l = new SessionLedger();
  const check = new ShadowCheck(l, () => {});
  l.hook("s1", "SessionEnd", {}, 10);
  expect(l.kind("s1")).toBeUndefined();
  const reg = [{ id: "s1", status: "ended", kind: "background" }];
  check.check(reg);
  expect(check.check(reg)).toEqual([]);
});

test("the shadow check compares the kind of live sessions only", () => {
  const l = new SessionLedger();
  const check = new ShadowCheck(l, () => {});
  l.snapshot([busy], 10);
  const live = [{ id: "s1", status: "working", kind: "background" }];
  check.check(live);
  expect(check.check(live)[0]).toContain("kind ledger=interactive registry=background");
  l.snapshot([id(rows.daemonStopped as AgentRow)], 20);
  const ended = [{ id: "s1", status: "ended", kind: "interactive" }];
  check.check(ended);
  expect(check.check(ended)).toEqual([]);
});

test("a hook handled late does not replace a newer hook, with or without a snapshot between", () => {
  const l = new SessionLedger();
  const start = l.arrival();
  l.hook("s1", "UserPromptSubmit", {}, 20);
  l.hook("s1", "SessionStart", { source: "resume" }, 35, start);
  expect(l.status("s1")).toBe("working");
  l.snapshot([busy], 40);
  l.hook("s1", "SessionStart", { source: "resume" }, 45, start);
  expect(l.status("s1")).toBe("working");
});

test("a hook newer than the last hook applies, also over a snapshot taken while it waited", () => {
  const l = new SessionLedger();
  l.hook("s1", "UserPromptSubmit", {}, 10);
  const start = l.arrival();
  l.snapshot([busy], 30);
  l.hook("s1", "SessionStart", { source: "resume" }, 40, start);
  expect(l.status("s1")).toBe("idle");
});

test("a snapshot that started while a hook waited does not replace it", () => {
  for (const row of [{ status: "waiting", waitingFor: "old dialog" }, { state: "stopped" }]) {
    const l = new SessionLedger();
    l.hook("s1", "PermissionRequest", {}, 5);
    const start = l.arrival();
    l.hook("s1", "SessionStart", { source: "resume" }, 35, start);
    l.snapshot([{ sessionId: "s1", kind: "interactive", pid: 1, ...row }], 25);
    expect(l.status("s1")).toBe("idle");
    expect(l.get("s1")?.waitingFor).toBeUndefined();
  }
});

test("hooks are ordered by arrival, not by the clock", () => {
  const l = new SessionLedger();
  const start = l.arrival();
  l.hook("s1", "UserPromptSubmit", {}, 100);
  l.hook("s1", "SessionStart", { source: "resume" }, 100, start);
  expect(l.status("s1")).toBe("working");
  l.hook("s1", "Stop", {}, 50);
  expect(l.status("s1")).toBe("idle");
});

test("a turn the helper opens after a Stop is working, and a busy snapshot keeps it so", () => {
  const l = new SessionLedger();
  l.hook("s1", "Stop", {}, 10);
  l.turnStarted("s1", 20);
  expect(l.status("s1")).toBe("working");
  l.snapshot([{ sessionId: "s1", kind: "interactive", pid: 1, status: "busy" }], 30);
  expect(l.status("s1")).toBe("working");
  l.hook("s1", "Stop", {}, 40);
  expect(l.status("s1")).toBe("idle");
});

test("a turn the helper opens does not revive an ended session", () => {
  const l = new SessionLedger();
  l.hook("s1", "SessionEnd", {}, 10);
  l.turnStarted("s1", 20);
  expect(l.status("s1")).toBe("ended");
});
