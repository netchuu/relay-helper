import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RelayConfig } from "../src/config.ts";
import { Broker } from "../src/daemon/broker.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { HookHandler } from "../src/daemon/hooks.ts";
import { MessageTracker, resetLiveMessages } from "../src/daemon/messages.ts";
import type { PresenceMonitor } from "../src/daemon/presence.ts";
import { Registry } from "../src/daemon/registry.ts";
import { createRpc, type RpcDeps } from "../src/daemon/rpc.ts";
import { StepTracker } from "../src/daemon/steps.ts";
import { TurnStopper } from "../src/daemon/stop.ts";
import { hostInfo } from "../src/platform/index.ts";

const dirs: string[] = [];
afterEach(() => {
  resetLiveMessages();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup() {
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const seen: { type: string; rev?: number; sessionId?: string; turnId?: string }[] = [];
  events.subscribe((e) => seen.push(e as (typeof seen)[number]));
  const registry = new Registry(db, events);
  const broker = new Broker(db, events);
  const steps = new StepTracker(events, { throttleMs: 0, thinkingDelayMs: 10_000 });
  const messages = new MessageTracker(events, { pollMs: 0 });
  const presence = { noteLocalActivity() {} } as unknown as PresenceMonitor;
  const config = { previewChars: 600 } as RelayConfig;
  const stopper = new TurnStopper({ db, events, registry, broker, config, steps, messages });
  const hooks = new HookHandler({ db, events, registry, broker, presence, config, steps, messages, stopper });
  const rpc = createRpc({ db, events, registry, broker, presence, config } as unknown as RpcDeps);
  const dir = mkdtempSync(join(tmpdir(), "relay-rev-"));
  dirs.push(dir);
  const transcript = join(dir, "t.jsonl");
  writeFileSync(transcript, "");
  const line = (entry: Record<string, unknown>) =>
    appendFileSync(transcript, `${JSON.stringify({ uuid: String(Math.random()), ...entry })}\n`);
  const hook = (sessionId: string, event: string, fields: Record<string, unknown> = {}) =>
    hooks.handle(
      {
        payload: {
          hook_event_name: event,
          session_id: sessionId,
          cwd: "/p",
          transcript_path: transcript,
          ...fields,
        },
        env: {},
      },
      new AbortController().signal,
    );
  return { db, events, seen, rpc, hook, line };
}

describe("per-session rev", () => {
  test("every event of a session carries a rev that only rises, and sessions count apart", async () => {
    const s = setup();
    await s.hook("a", "UserPromptSubmit", { prompt: "one", prompt_id: "P1" });
    await s.hook("b", "UserPromptSubmit", { prompt: "other", prompt_id: "Q1" });
    await s.hook("a", "Stop", { prompt_id: "P1", last_assistant_message: "done" });
    const of = (id: string) =>
      s.seen
        .filter(
          (e) =>
            (e.sessionId ??
              (e as unknown as { turn?: { sessionId: string } }).turn?.sessionId ??
              (e as unknown as { session?: { id: string } }).session?.id) === id,
        )
        .map((e) => e.rev);
    const a = of("a");
    expect(a.length).toBeGreaterThan(2);
    expect(a.every((r) => typeof r === "number")).toBe(true);
    expect(a).toEqual([...a].sort((x, y) => (x ?? 0) - (y ?? 0)));
    expect(new Set(a).size).toBe(a.length);
    expect(of("b")[0]).toBe(1);
  });

  test("the rev keeps rising after the helper restarts", () => {
    const s = setup();
    s.events.emit({ type: "session.notice", sessionId: "x", level: "info", text: "1" });
    const again = new EventLog(s.db);
    const e = again.emit({ type: "session.notice", sessionId: "x", level: "info", text: "2" });
    expect((e as { rev?: number }).rev).toBe(2);
    expect(
      again
        .since(0)
        .every((r) => r.type !== "session.notice" || typeof (r as { rev?: number }).rev === "number"),
    ).toBe(true);
  });

  test("events async hooks produce in any order never lower a rev", async () => {
    const s = setup();
    await s.hook("a", "UserPromptSubmit", { prompt: "go", prompt_id: "P1" });
    const hooks = [
      s.hook("a", "PostToolUse", {
        prompt_id: "P1",
        tool_name: "Bash",
        tool_use_id: "t1",
        tool_input: { command: "ls" },
      }),
      s.hook("a", "PreToolUse", {
        prompt_id: "P1",
        tool_name: "Bash",
        tool_use_id: "t1",
        tool_input: { command: "ls" },
      }),
    ];
    await Promise.all(hooks);
    const revs = s.seen
      .filter((e) => e.sessionId === "a" || e.type === "session.upsert")
      .map((e) => e.rev ?? 0);
    expect(revs).toEqual([...revs].sort((x, y) => x - y));
  });

  test("a reply read before an event has a lower rev than that event", async () => {
    const s = setup();
    await s.hook("a", "UserPromptSubmit", { prompt: "go", prompt_id: "P1" });
    const before = (await s.rpc("session.live", { sessionId: "a" }, "device:x")) as {
      result: { rev: number };
    };
    const e = s.events.emit({ type: "session.notice", sessionId: "a", level: "info", text: "later" });
    expect(before.result.rev).toBeLessThan((e as { rev: number }).rev);
    const after = (await s.rpc(
      "session.turns",
      { sessionId: "a", limit: 5, withLive: true },
      "device:x",
    )) as {
      result: { rev: number; live: { rev: number } };
    };
    expect(after.result.rev).toBe((e as { rev: number }).rev);
    expect(after.result.live.rev).toBe(after.result.rev);
  });

  test("rename and pin replies carry the session's rev", async () => {
    const s = setup();
    await s.hook("a", "UserPromptSubmit", { prompt: "go", prompt_id: "P1" });
    const renamed = (await s.rpc("session.rename", { sessionId: "a", name: "Mine" }, "device:x")) as {
      result: { rev: number };
    };
    const pinned = (await s.rpc("session.pin", { sessionId: "a", pinned: true }, "device:x")) as {
      result: { rev: number };
    };
    expect(pinned.result.rev).toBeGreaterThan(renamed.result.rev);
    expect(pinned.result.rev).toBe(s.events.rev("a"));
  });

  test("a late tool hook of an ended turn is not a step of the turn running now", async () => {
    const s = setup();
    s.line({ type: "user", promptId: "P1", promptSource: "typed", message: { content: "one" } });
    await s.hook("a", "UserPromptSubmit", { prompt: "one", prompt_id: "P1" });
    await s.hook("a", "Stop", { prompt_id: "P1", last_assistant_message: "done" });
    s.line({ type: "user", promptId: "P2", promptSource: "typed", message: { content: "two" } });
    await s.hook("a", "UserPromptSubmit", { prompt: "two", prompt_id: "P2" });
    const steps = () => s.seen.filter((e) => e.type === "turn.step").length;
    const before = steps();
    await s.hook("a", "PreToolUse", {
      prompt_id: "P1",
      tool_name: "Bash",
      tool_use_id: "late",
      tool_input: { command: "ls" },
    });
    expect(steps()).toBe(before);
    await s.hook("a", "PreToolUse", {
      prompt_id: "P2",
      tool_name: "Bash",
      tool_use_id: "now",
      tool_input: { command: "ls" },
    });
    expect(steps()).toBeGreaterThan(before);
  });

  test("a Claude Code without prompt_id still gets revs and its tool hooks run as before", async () => {
    const s = setup();
    await s.hook("a", "UserPromptSubmit", { prompt: "go" });
    const before = s.seen.filter((e) => e.type === "turn.step").length;
    await s.hook("a", "PreToolUse", { tool_name: "Bash", tool_use_id: "t", tool_input: { command: "ls" } });
    expect(s.seen.filter((e) => e.type === "turn.step").length).toBeGreaterThan(before);
    expect(s.seen.every((e) => e.rev === undefined || e.rev > 0)).toBe(true);
    expect(s.events.rev("a")).toBeGreaterThan(0);
  });

  test("the helper says it has prompt-id turns and rev", async () => {
    const host = await hostInfo();
    expect(host.capabilities).toEqual(expect.arrayContaining(["promptIdTurns", "rev"]));
  });
});
