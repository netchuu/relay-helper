import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RelayConfig } from "../src/config.ts";
import { Broker } from "../src/daemon/broker.ts";
import { atLedgerFloor, claudeNotice } from "../src/daemon/claudeFloor.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { HookHandler } from "../src/daemon/hooks.ts";
import { type AgentRow, SessionLedger } from "../src/daemon/ledger.ts";
import type { PresenceMonitor } from "../src/daemon/presence.ts";
import { promptStatusSync } from "../src/daemon/promptStatus.ts";
import { Registry } from "../src/daemon/registry.ts";
import { resetLiveSteps, StepTracker } from "../src/daemon/steps.ts";

const rows = JSON.parse(
  readFileSync(join(import.meta.dir, "../../protocol/fixtures/agents-rows.json"), "utf8"),
) as Record<string, AgentRow>;
const row = (r: string, over: Partial<AgentRow> = {}): AgentRow => ({
  ...(rows[r] as AgentRow),
  ...over,
  sessionId: "s1",
});

function setup(ledgerOn = true) {
  resetLiveSteps();
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  const ledger = new SessionLedger();
  if (ledgerOn) registry.useLedger(ledger);
  const hooks = new HookHandler({
    db,
    events,
    registry,
    broker: new Broker(db, events),
    presence: {
      noteLocalActivity() {},
      get: () => ({ mode: "auto", away: false }),
    } as unknown as PresenceMonitor,
    config: { previewChars: 600 } as RelayConfig,
    steps: new StepTracker(events, { throttleMs: 0, thinkingDelayMs: 30 }),
    ledger,
  });
  const hook = (event: string, fields: Record<string, unknown> = {}) =>
    hooks.handle(
      { payload: { hook_event_name: event, session_id: "s1", cwd: "/p", ...fields }, env: {} },
      new AbortController().signal,
    );
  // Hooks run on the real clock, so a snapshot's start is counted from a point after it.
  const base = Date.now() + 10_000;
  const look = (r: AgentRow[], at: number) => {
    ledger.snapshot(r, base + at);
    registry.followLedger();
  };
  return { registry, ledger, hook, look };
}

test("the floor is a version number compared by parts", () => {
  expect(atLedgerFloor("2.1.333 (Claude Code)")).toBe(true);
  expect(atLedgerFloor("2.1.1000")).toBe(true);
  expect(atLedgerFloor("2.2.0")).toBe(true);
  expect(atLedgerFloor("2.1.332")).toBe(false);
  expect(atLedgerFloor("1.9.999")).toBe(false);
  expect(atLedgerFloor("")).toBe(false);
});

test("a session that ended without a hook ends at the second snapshot that lacks it", async () => {
  const t = setup();
  await t.hook("SessionStart");
  t.look([row("interactiveIdle")], 100);
  expect(t.registry.get("s1")?.status).toBe("idle");
  t.look([], 200);
  expect(t.registry.get("s1")?.status).toBe("idle");
  t.look([], 300);
  expect(t.registry.get("s1")?.status).toBe("ended");
});

test("a daemon session blocked on a prompt shows waiting from its row", async () => {
  const t = setup();
  await t.hook("UserPromptSubmit", { prompt: "go" });
  t.look([row("daemonBlocked")], 100);
  expect(t.registry.get("s1")?.status).toBe("waiting");
  expect(t.registry.get("s1")?.kind).toBe("background");
  t.look([row("daemonWorking")], 200);
  expect(t.registry.get("s1")?.status).toBe("working");
});

test("a prompt that starts while a snapshot runs is not undone by the older idle row", async () => {
  const t = setup();
  await t.hook("SessionStart");
  t.look([row("interactiveIdle")], 100);
  const status = () => t.registry.get("s1")?.status;
  t.look([row("interactiveIdle")], 100);
  t.ledger.hook("s1", "UserPromptSubmit", {}, Date.now() + 10_150);
  t.registry.followLedger(["s1"], true);
  expect(status()).toBe("working");
  t.look([row("interactiveIdle")], 120);
  expect(status()).toBe("working");
});

test("a busy row after a Stop is a background shell, not a turn", async () => {
  const t = setup();
  await t.hook("UserPromptSubmit", { prompt: "go" });
  await t.hook("Stop", { last_assistant_message: "done" });
  t.look([row("interactiveBusy")], Date.now() + 10);
  expect(t.registry.get("s1")?.status).toBe("idle");
});

test("a helper-decided end is not undone by an older row", async () => {
  const t = setup();
  await t.hook("SessionStart");
  t.look([row("interactiveIdle")], 100);
  t.registry.end("s1", "closed");
  t.look([row("interactiveIdle")], 200);
  expect(t.registry.get("s1")?.status).toBe("ended");
});

test("a snapshot's end is undone when a later snapshot lists the session", async () => {
  const t = setup();
  await t.hook("SessionStart");
  t.look([row("interactiveIdle")], 100);
  t.look([], 200);
  t.look([], 300);
  expect(t.registry.get("s1")?.status).toBe("ended");
  t.look([row("interactiveBusy")], 400);
  expect(t.registry.get("s1")?.status).toBe("working");
});

test("a session the ledger never heard of starts from its row, not from idle or ended", async () => {
  const t = setup(false);
  await t.hook("UserPromptSubmit", { prompt: "go" });
  expect(t.registry.get("s1")?.status).toBe("working");
  t.registry.useLedger(t.ledger);
  t.registry.followLedger();
  expect(t.registry.get("s1")?.status).toBe("working");
  t.ledger.snapshot([row("interactiveBusy")], Date.now() + 10);
  t.registry.followLedger();
  expect(t.registry.get("s1")?.status).toBe("working");
});

test("the helper's prompt bookkeeping stays out of a session the ledger decides", async () => {
  const t = setup();
  await t.hook("SessionStart");
  const broker = { hasOpen: () => true, openDialogOf: () => null };
  promptStatusSync(t.registry, broker as unknown as Broker)("s1");
  expect(t.registry.get("s1")?.status).toBe("idle");
});

test("below the floor the registry keeps its own logic", async () => {
  const t = setup(false);
  await t.hook("SessionStart");
  const broker = { hasOpen: () => true, openDialogOf: () => null };
  promptStatusSync(t.registry, broker as unknown as Broker)("s1");
  expect(t.registry.get("s1")?.status).toBe("waiting");
});

test("the 20 s look finds sessions and feeds the ledger like a snapshot", async () => {
  const t = setup();
  const dir = mkdtempSync(join(tmpdir(), "relay-floor-"));
  const bin = join(dir, "claude");
  writeFileSync(
    bin,
    `#!/bin/sh\necho '[{"sessionId":"s2","cwd":"/p","kind":"interactive","status":"busy"}]'\n`,
  );
  chmodSync(bin, 0o755);
  try {
    await t.hook("SessionStart");
    await t.registry.reconcile(bin);
    expect(t.registry.get("s1")?.status).toBe("idle");
    expect(t.registry.get("s2")?.status).toBe("working");
    t.look([{ sessionId: "s2", kind: "interactive", pid: 1, status: "busy" }], 100);
    expect(t.registry.get("s2")?.status).toBe("working");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("after a restart a finished turn with a busy background shell stays idle", async () => {
  const t = setup(false);
  await t.hook("UserPromptSubmit", { prompt: "go" });
  await t.hook("Stop", { last_assistant_message: "done" });
  const fresh = new SessionLedger();
  t.registry.useLedger(fresh);
  fresh.snapshot([row("interactiveBusy")], Date.now() + 10);
  t.registry.followLedger();
  expect(t.registry.get("s1")?.status).toBe("idle");
});

test("the 20 s look brings back a session two snapshots wrongly ended", async () => {
  const t = setup();
  const dir = mkdtempSync(join(tmpdir(), "relay-floor-"));
  const bin = join(dir, "claude");
  writeFileSync(
    bin,
    `#!/bin/sh\necho '[{"sessionId":"s1","cwd":"/p","kind":"interactive","status":"idle","pid":1}]'\n`,
  );
  chmodSync(bin, 0o755);
  try {
    await t.hook("SessionStart");
    const now = Date.now();
    const snap = (r: AgentRow[], at: number) => {
      t.ledger.snapshot(r, now + at);
      t.registry.followLedger();
    };
    snap([{ sessionId: "s1", kind: "interactive", pid: 1, status: "idle" }], 1);
    snap([], 2);
    snap([], 3);
    expect(t.registry.get("s1")?.status).toBe("ended");
    await Bun.sleep(10);
    await t.registry.reconcile(bin);
    expect(t.registry.get("s1")?.status).toBe("idle");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Claude Code below the floor gets a plain notice, a newer or unreadable one none", () => {
  expect(claudeNotice("2.1.200 (Claude Code)")).toBe(
    'Claude Code 2.1.200 is too old for Relay. Relay needs 2.1.333 or newer. To update, run "claude update" on the computer.',
  );
  expect(claudeNotice("2.1.333 (Claude Code)")).toBeNull();
  expect(claudeNotice("3.0.0")).toBeNull();
  expect(claudeNotice(null)).toBeNull();
  expect(claudeNotice("garbage")).toBeNull();
});

test("a background agent's permission, answered after the turn ended, leaves the chat idle", async () => {
  const { registry, hook, look } = setup();
  await hook("UserPromptSubmit", { prompt: "start the agents" });
  await hook("Stop", { last_assistant_message: "started" });
  void hook("PermissionRequest", { tool_name: "Bash", tool_input: { command: "ls" }, agent_id: "a1" });
  expect(registry.get("s1")?.status).toBe("waiting");
  registry.promptAnswered("s1");
  expect(registry.get("s1")?.status).toBe("idle");
  // Claude Code calls the session busy for as long as the agent runs.
  look([row("interactiveBusy")], 1000);
  expect(registry.get("s1")?.status).toBe("idle");
});
