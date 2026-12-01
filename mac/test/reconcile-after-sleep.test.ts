import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RelayConfig } from "../src/config.ts";
import { Broker } from "../src/daemon/broker.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { HookHandler } from "../src/daemon/hooks.ts";
import type { PresenceMonitor } from "../src/daemon/presence.ts";
import { Registry } from "../src/daemon/registry.ts";
import { resetLiveSteps, StepTracker } from "../src/daemon/steps.ts";

// The Mac sleeps with a turn running: the transcript's last line is older than the stale limit, yet Claude Code
// still reports the session busy and its turn is open.

const ID = "11111111-2222-4333-8444-555555555555";
const CWD = "/Users/me/project";
const dirs: string[] = [];
const home = process.env.HOME;
afterEach(() => {
  resetLiveSteps();
  process.env.HOME = home;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(transcriptAgeMs: number, status = "busy") {
  resetLiveSteps();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "relay-sleep-")));
  dirs.push(dir);
  process.env.HOME = dir;
  const projects = join(dir, ".claude", "projects", CWD.replace(/[^A-Za-z0-9-]/g, "-"));
  mkdirSync(projects, { recursive: true });
  const at = new Date(Date.now() - transcriptAgeMs).toISOString();
  writeFileSync(
    join(projects, `${ID}.jsonl`),
    `{"type":"user","timestamp":"${at}","message":{"role":"user","content":"build"}}\n`,
  );
  const bin = join(dir, "claude");
  writeFileSync(bin, `#!/bin/sh\necho '[{"sessionId":"${ID}","cwd":"${CWD}","status":"${status}"}]'\n`);
  chmodSync(bin, 0o755);
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  const broker = new Broker(db, events);
  const steps = new StepTracker(events, { throttleMs: 0, thinkingDelayMs: 30 });
  const presence = {
    noteLocalActivity() {},
    get: () => ({ mode: "auto", away: false }),
  } as unknown as PresenceMonitor;
  const hooks = new HookHandler({
    db,
    events,
    registry,
    broker,
    presence,
    config: { previewChars: 600 } as RelayConfig,
    steps,
  });
  const hook = (event: string, fields: Record<string, unknown> = {}) =>
    hooks.handle(
      { payload: { hook_event_name: event, session_id: ID, cwd: CWD, ...fields }, env: {} },
      new AbortController().signal,
    );
  return { bin, registry, hook, session: () => registry.get(ID) };
}

async function start(t: ReturnType<typeof setup>) {
  await t.hook("SessionStart");
  await t.hook("UserPromptSubmit", { prompt: "build" });
  await t.hook("PreToolUse", { tool_use_id: "a", tool_name: "Bash", tool_input: { command: "make" } });
}

test("a busy session with an open turn stays working when its transcript is older than the stale limit", async () => {
  const t = setup(35 * 60_000);
  await start(t);
  await t.registry.reconcile(t.bin);
  expect(t.session()?.status).toBe("working");
  await t.hook("PostToolUse", { tool_use_id: "a", tool_name: "Bash", tool_input: {}, tool_response: {} });
  expect(t.session()?.status).toBe("working");
});

test("a busy session whose turns all ended is idle once the transcript is stale", async () => {
  const t = setup(35 * 60_000);
  await start(t);
  await t.hook("Stop");
  await t.registry.reconcile(t.bin);
  expect(t.session()?.status).toBe("idle");
});
