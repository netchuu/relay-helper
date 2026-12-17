import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import { StepTranscript } from "./support/step-transcript.ts";

// A prompt that starts while the 20 s `claude agents --json` check is running is newer than that check's idle
// report. Applying the report cleared the turn's trackers, so the phone showed no live steps until the next prompt.

const dirs: string[] = [];
const transcripts: StepTranscript[] = [];
afterEach(() => {
  resetLiveSteps();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const t of transcripts.splice(0)) t.remove();
});

function setup(status: string) {
  resetLiveSteps();
  const dir = mkdtempSync(join(tmpdir(), "relay-late-"));
  dirs.push(dir);
  const bin = join(dir, "claude");
  const gate = join(dir, "gate");
  writeFileSync(
    bin,
    `#!/bin/sh\nwhile [ ! -f '${gate}' ]; do sleep 0.02; done\necho '[{"sessionId":"s1","cwd":"/Users/me/project","status":"${status}"}]'\n`,
  );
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
      { payload: { hook_event_name: event, session_id: "s1", cwd: "/Users/me/project", ...fields }, env: {} },
      new AbortController().signal,
    );
  const session = () => registry.get("s1");
  const release = () => writeFileSync(gate, "");
  return { bin, registry, hook, session, events, release };
}

test("an idle report taken before the latest prompt leaves the turn working, with its live steps", async () => {
  const t = setup("idle");
  await t.hook("SessionStart");
  const tr = new StepTranscript();
  transcripts.push(tr);
  tr.prompt("go");
  const reconciling = t.registry.reconcile(t.bin);
  await t.hook("UserPromptSubmit", { prompt: "go", transcript_path: tr.path });
  t.release();
  await reconciling;
  expect(t.session()?.status).toBe("working");
  tr.hook("PreToolUse", "a", "Read", { file_path: "/Users/me/project/a.ts" });
  await t.hook("PreToolUse", {
    transcript_path: tr.path,
    tool_use_id: "a",
    tool_name: "Read",
    tool_input: { file_path: "/Users/me/project/a.ts" },
  });
  const labels = t.events.since(0).flatMap((e) => (e.type === "turn.step" ? [e.step.label] : []));
  expect(labels).toContain("Reading a.ts");
  const upsert = t.events.since(0).findLast((e) => e.type === "session.upsert");
  expect(upsert?.type === "session.upsert" && upsert.session.status).toBe("working");
});

test("a session that really went idle is still set idle by the next check", async () => {
  const t = setup("idle");
  await t.hook("UserPromptSubmit", { prompt: "go" });
  expect(t.session()?.status).toBe("working");
  t.release();
  // A check counts when it started after the last hook.
  await Bun.sleep(2);
  await t.registry.reconcile(t.bin);
  expect(t.session()?.status).toBe("idle");
});
