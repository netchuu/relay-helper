// A full context: the failed turn says so, the session shows 0% left until it is compacted or cleared, and
// `/compact` is a turn of its own.
import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type RelayEvent, Session, type Turn } from "../../protocol/index.ts";
import type { RelayConfig } from "../src/config.ts";
import { Broker } from "../src/daemon/broker.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { COMPACT_FAILED, COMPACTED, HookHandler, notePhoneTyped } from "../src/daemon/hooks.ts";
import type { PresenceMonitor } from "../src/daemon/presence.ts";
import { Registry } from "../src/daemon/registry.ts";
import { endedContextFull } from "../src/daemon/transcript.ts";
import { CONTEXT_FULL, isContextFullError, resetUsage, usageOf } from "../src/daemon/usage.ts";
import { relayHooks } from "../src/install.ts";

const dirs: string[] = [];
afterEach(() => {
  resetUsage();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup() {
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  let local = 0;
  const hooks = new HookHandler({
    db,
    events,
    registry,
    broker: new Broker(db, events),
    presence: { noteLocalActivity: () => local++ } as unknown as PresenceMonitor,
    config: { previewChars: 600 } as RelayConfig,
  });
  const seen: RelayEvent[] = [];
  events.subscribe((e) => seen.push(e));
  const hook = (event: string, more: Record<string, unknown> = {}) =>
    hooks.handle(
      { payload: { hook_event_name: event, session_id: "s1", cwd: "/Users/me/app", ...more }, env: {} },
      new AbortController().signal,
    );
  const session = () => {
    const last = seen.findLast((e) => e.type === "session.upsert");
    if (last?.type !== "session.upsert") throw new Error("no session sent");
    return Session.parse(last.session);
  };
  const finished = (): Turn[] => seen.flatMap((e) => (e.type === "turn.done" ? [e.turn] : []));
  const started = () => seen.flatMap((e) => (e.type === "turn.started" ? [e] : []));
  const notices = () => seen.filter((e) => e.type === "session.notice");
  const tooLong = () =>
    hook("StopFailure", { error: "invalid_request", last_assistant_message: "Prompt is too long" });
  return { hooks, hook, session, finished, started, notices, tooLong, localActivity: () => local };
}

test("only Claude Code's own context error counts, not another failure or an answer that starts like it", () => {
  expect(isContextFullError("invalid_request", "Prompt is too long")).toBe(true);
  expect(isContextFullError("invalid_request", " prompt is too long.\n")).toBe(true);
  expect(isContextFullError("invalid_request", "API Error: 400", "prompt is too long: 210000 tokens")).toBe(
    true,
  );
  expect(isContextFullError(undefined, "Prompt is too long")).toBe(true);
  expect(isContextFullError("rate_limit", "Prompt is too long")).toBe(false);
  expect(isContextFullError("server_error", "API Error: 500", "prompt is too long")).toBe(false);
  expect(isContextFullError("invalid_request", "API Error: 400 bad tool schema")).toBe(false);
  expect(isContextFullError(undefined, "Prompt is too long for a commit title, so I shortened it.")).toBe(
    false,
  );
  expect(isContextFullError(undefined, "Done.", "prompt is too long")).toBe(false);
});

test("a turn that didn't fit says the context is full and the session shows none left", async () => {
  const t = setup();
  await t.hook("SessionStart");
  t.hooks.statusLine({ session_id: "s1", context_window: { remaining_percentage: 3 } });
  await t.hook("UserPromptSubmit", { prompt: "carry on" });
  await t.tooLong();
  const turn = t.finished().at(-1);
  expect(turn?.summary).toBe(CONTEXT_FULL);
  expect(turn?.failed).toBe(true);
  expect(t.session().usage).toEqual({ contextLeftPercent: 0, contextFull: true });
  expect(t.session().status).toBe("idle");
  // The turn says it; a second notice with the raw error would only repeat it.
  expect(t.notices()).toEqual([]);
});

test("a full context shows without any status line reading, and a stale reading doesn't undo it", async () => {
  const t = setup();
  await t.hook("SessionStart");
  await t.hook("UserPromptSubmit", { prompt: "carry on" });
  await t.tooLong();
  expect(usageOf("s1")).toEqual({ contextLeftPercent: 0, contextFull: true });
  t.hooks.statusLine({ session_id: "s1", context_window: { remaining_percentage: 3 } });
  t.hooks.statusLine({ session_id: "s1", rate_limits: { five_hour: { used_percentage: 40 } } });
  expect(t.session().usage).toEqual({
    contextLeftPercent: 0,
    contextFull: true,
    fiveHour: { usedPercent: 40 },
  });
});

test("another failed turn keeps its own error and its notice", async () => {
  const t = setup();
  await t.hook("SessionStart");
  await t.hook("UserPromptSubmit", { prompt: "carry on" });
  await t.hook("StopFailure", {
    error: "rate_limit",
    last_assistant_message: "API Error: Rate limit reached",
  });
  expect(t.finished().at(-1)?.summary).toBe("You've hit your usage limit.");
  expect(t.notices().length).toBe(1);
  expect(usageOf("s1")).toBeUndefined();
});

test("a rate_limit failure names the reset time the status line gave, in the turn and the notice", async () => {
  const t = setup();
  const resetsAt = Date.now() + 3600_000;
  await t.hook("SessionStart");
  t.hooks.statusLine({
    session_id: "s1",
    rate_limits: { five_hour: { used_percentage: 100, resets_at: Math.round(resetsAt / 1000) } },
  });
  await t.hook("UserPromptSubmit", { prompt: "carry on" });
  await t.hook("StopFailure", {
    error: "rate_limit",
    last_assistant_message: "API Error: Rate limit reached",
  });
  const summary = t.finished().at(-1)?.summary ?? "";
  expect(summary).toMatch(/^You've hit your usage limit\. It resets (\w+ )?at .+\.$/);
  expect(t.notices().map((n) => (n.type === "session.notice" ? n.text : ""))).toEqual([summary]);
});

test("compacting makes room: /compact is a turn that ends when the session is compacted", async () => {
  const t = setup();
  await t.hook("SessionStart");
  await t.hook("UserPromptSubmit", { prompt: "carry on" });
  await t.tooLong();
  await t.hook("PreCompact", { trigger: "manual", custom_instructions: "" });
  expect(t.started().at(-1)?.prompt).toBe("/compact");
  expect(t.session().status).toBe("working");
  // Still full while it compacts.
  expect(t.session().usage?.contextFull).toBe(true);
  await t.hook("SessionStart", { source: "compact" });
  const turn = t.finished().at(-1);
  expect(turn?.id).toBe(t.started().at(-1)?.turnId);
  expect(turn?.summary).toBe(COMPACTED);
  expect(turn?.failed).toBeFalsy();
  expect(t.session().status).toBe("idle");
  expect(t.session().usage).toBeUndefined();
  t.hooks.statusLine({ session_id: "s1", context_window: { remaining_percentage: 91 } });
  expect(t.session().usage).toEqual({ contextLeftPercent: 91 });
});

test("the phone's /compact is the turn's message, with what it asked to keep", async () => {
  const t = setup();
  await t.hook("SessionStart");
  notePhoneTyped("s1", "/compact keep the test plan", false, "send-1");
  await t.hook("PreCompact", { trigger: "manual", custom_instructions: "keep the test plan" });
  const started = t.started().at(-1);
  expect(started?.prompt).toBe("/compact keep the test plan");
  expect(started?.sendId).toBe("send-1");
  expect(t.localActivity()).toBe(0);
});

test("without the PreCompact hook, the phone's /compact still becomes a finished turn", async () => {
  const t = setup();
  await t.hook("SessionStart");
  notePhoneTyped("s1", "/compact", false, "send-2");
  await t.hook("SessionStart", { source: "compact" });
  expect(t.started().at(-1)).toMatchObject({ prompt: "/compact", sendId: "send-2" });
  expect(t.finished().at(-1)?.summary).toBe(COMPACTED);
  expect(t.session().status).toBe("idle");
  // A session compacted at the Mac, with nothing from the phone, gets no turn.
  await t.hook("SessionStart", { source: "compact" });
  expect(t.started().length).toBe(1);
});

test("a /compact typed at the Mac counts as activity there and carries no phone message", async () => {
  const t = setup();
  await t.hook("SessionStart");
  await t.hook("PreCompact", { trigger: "manual" });
  expect(t.started().at(-1)?.sendId).toBeUndefined();
  expect(t.localActivity()).toBe(1);
});

test("compacting by itself in the middle of a turn starts no turn and ends none", async () => {
  const t = setup();
  await t.hook("SessionStart");
  await t.hook("UserPromptSubmit", { prompt: "a long job" });
  await t.hook("PreCompact", { trigger: "auto" });
  await t.hook("PreCompact", { trigger: "manual" });
  await t.hook("SessionStart", { source: "compact" });
  expect(t.started().length).toBe(1);
  expect(t.finished()).toEqual([]);
  expect(t.session().status).toBe("working");
});

test("clearing makes room, and so does any turn that ends well", async () => {
  const t = setup();
  await t.hook("SessionStart");
  await t.hook("UserPromptSubmit", { prompt: "carry on" });
  await t.tooLong();
  await t.hook("SessionStart", { source: "clear" });
  expect(t.session().usage).toBeUndefined();

  await t.hook("UserPromptSubmit", { prompt: "again" });
  await t.tooLong();
  expect(usageOf("s1")?.contextFull).toBe(true);
  // Another failure says nothing about the context.
  await t.hook("UserPromptSubmit", { prompt: "again" });
  await t.hook("StopFailure", { error: "server_error", last_assistant_message: "API Error: 500" });
  expect(usageOf("s1")?.contextFull).toBe(true);
  await t.hook("UserPromptSubmit", { prompt: "again" });
  await t.hook("Stop", { last_assistant_message: "Done." });
  expect(usageOf("s1")).toBeUndefined();
});

test("a session that ends is no longer full", async () => {
  const t = setup();
  await t.hook("SessionStart");
  await t.hook("UserPromptSubmit", { prompt: "carry on" });
  await t.tooLong();
  await t.hook("SessionEnd");
  expect(usageOf("s1")).toBeUndefined();
});

test("Claude Code reports it as an ordinary Stop too: the turn still says the context is full", async () => {
  const t = setup();
  await t.hook("SessionStart");
  await t.hook("UserPromptSubmit", { prompt: "carry on" });
  await t.hook("Stop", { last_assistant_message: "Prompt is too long" });
  expect(t.finished().at(-1)?.summary).toBe(CONTEXT_FULL);
  expect(t.session().usage).toEqual({ contextLeftPercent: 0, contextFull: true });
});

test("a /compact that never finishes is given up as failed, and the chat is still full", async () => {
  const t = setup();
  t.hooks.compactGiveUpMs = 30;
  await t.hook("SessionStart");
  await t.hook("UserPromptSubmit", { prompt: "carry on" });
  await t.tooLong();
  await t.hook("PreCompact", { trigger: "manual" });
  expect(t.session().status).toBe("working");
  await Bun.sleep(80);
  const turn = t.finished().at(-1);
  expect(turn?.summary).toBe(COMPACT_FAILED);
  expect(turn?.failed).toBe(true);
  expect(t.session().status).toBe("idle");
  expect(t.session().usage?.contextFull).toBe(true);
});

test("a /compact that finishes in time is not given up afterwards", async () => {
  const t = setup();
  t.hooks.compactGiveUpMs = 30;
  await t.hook("SessionStart");
  await t.hook("PreCompact", { trigger: "manual" });
  await t.hook("SessionStart", { source: "compact" });
  await Bun.sleep(80);
  expect(t.finished().map((turn) => turn.summary)).toEqual([COMPACTED]);
});

// What Claude Code writes when a prompt doesn't fit: an error entry in the transcript, and no Stop hook.
function transcriptWithError(prompt: string): string {
  const dir = mkdtempSync(join(tmpdir(), "relay-context-full-"));
  dirs.push(dir);
  const path = join(dir, "t.jsonl");
  const at = new Date().toISOString();
  const lines = [
    { type: "user", uuid: "u1", timestamp: at, message: { role: "user", content: prompt } },
    {
      type: "assistant",
      uuid: "a1",
      timestamp: at,
      isApiErrorMessage: true,
      error: "invalid_request",
      message: { model: "<synthetic>", content: [{ type: "text", text: "Prompt is too long" }] },
    },
  ];
  writeFileSync(path, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
  return path;
}

test("no Stop came for the prompt that didn't fit: the phone's /compact still ends that turn and starts its own", async () => {
  const t = setup();
  const transcript_path = transcriptWithError("what does it mean");
  await t.hook("SessionStart", { transcript_path });
  await t.hook("UserPromptSubmit", { prompt: "what does it mean", transcript_path });
  // Claude Code is back at its prompt, but nothing said so: the turn is still open.
  expect(t.finished()).toEqual([]);
  notePhoneTyped("s1", "/compact", false, "send-3");
  await t.hook("PreCompact", { trigger: "manual", custom_instructions: "", transcript_path });
  expect(t.finished().map((turn) => [turn.prompt, turn.summary, turn.failed])).toEqual([
    ["what does it mean", CONTEXT_FULL, true],
  ]);
  expect(t.started().at(-1)).toMatchObject({ prompt: "/compact", sendId: "send-3" });
  expect(t.session().status).toBe("working");
  await t.hook("SessionStart", { source: "compact", transcript_path });
  expect(t.finished().at(-1)?.summary).toBe(COMPACTED);
  expect(t.session().status).toBe("idle");
  expect(t.session().usage).toBeUndefined();
});

test("a /compact while a turn that is not full still runs starts no turn and ends none", async () => {
  const t = setup();
  const dir = mkdtempSync(join(tmpdir(), "relay-context-full-"));
  dirs.push(dir);
  const transcript_path = join(dir, "t.jsonl");
  writeFileSync(
    transcript_path,
    `${JSON.stringify({ type: "assistant", uuid: "a1", timestamp: new Date().toISOString(), message: { content: [{ type: "text", text: "Working on it." }] } })}\n`,
  );
  await t.hook("SessionStart", { transcript_path });
  await t.hook("UserPromptSubmit", { prompt: "a long job", transcript_path });
  await t.hook("PreCompact", { trigger: "manual", transcript_path });
  expect(t.started().length).toBe(1);
  expect(t.finished()).toEqual([]);
});

test("the error only counts while it is the last thing said, and not once the chat was compacted", () => {
  const path = transcriptWithError("carry on");
  const since = Date.now() - 1000;
  expect(endedContextFull(path, since)).toBe(true);
  const at = new Date().toISOString();
  const add = (entry: object) => appendFileSync(path, `${JSON.stringify(entry)}\n`);
  // A command's echo is Claude Code's own entry: the error is still the last thing said.
  add({ type: "user", timestamp: at, message: { content: "<command-name>/compact</command-name>" } });
  expect(endedContextFull(path, since)).toBe(true);
  add({ type: "system", subtype: "compact_boundary", timestamp: at, content: "Conversation compacted" });
  expect(endedContextFull(path, since)).toBe(false);
  expect(endedContextFull(join(path, "missing"), since)).toBe(false);
});

test("an older error, from before this turn, says nothing about it", () => {
  const path = transcriptWithError("carry on");
  expect(endedContextFull(path, Date.now() + 60_000)).toBe(false);
});

test("install wires the hook a /compact fires", () => {
  expect(Object.keys(relayHooks("/bin/relay-hook"))).toContain("PreCompact");
});

test("an empty error_details falls back to the last message", async () => {
  const t = setup();
  await t.hook("SessionStart");
  await t.hook("UserPromptSubmit", { prompt: "carry on" });
  await t.hook("StopFailure", {
    error: "unknown",
    error_details: "",
    last_assistant_message: "API Error: Connection error.",
  });
  expect(t.finished().at(-1)?.summary).toBe("The turn failed: API Error: Connection error.");
});
