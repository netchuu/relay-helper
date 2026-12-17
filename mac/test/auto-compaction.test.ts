// Claude Code compacts by itself in the middle of a turn and fires SessionStart there: the turn and the session go on.
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RelayEvent, Turn } from "../../protocol/index.ts";
import type { RelayConfig } from "../src/config.ts";
import { Broker } from "../src/daemon/broker.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { COMPACT_FAILED, COMPACTED, type HookEnvelope, HookHandler } from "../src/daemon/hooks.ts";
import { SessionLedger } from "../src/daemon/ledger.ts";
import { Registry } from "../src/daemon/registry.ts";
import { TurnStopper } from "../src/daemon/stop.ts";
import { CONTEXT_FULL, resetUsage } from "../src/daemon/usage.ts";

const PROMPT = "continue";
const dirs: string[] = [];
let clock = 0;
const advance = (ms: number) => {
  clock += ms;
  setSystemTime(new Date(clock));
};
beforeEach(() => {
  clock = Date.parse("2026-01-10T12:00:00Z");
  advance(0);
});
afterEach(() => {
  setSystemTime();
  resetUsage();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "relay-compaction-"));
  dirs.push(dir);
  const transcript = join(dir, "t.jsonl");
  writeFileSync(transcript, "");
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  const ledger = new SessionLedger();
  registry.useLedger(ledger);
  const broker = new Broker(db, events, () => {});
  const seen: RelayEvent[] = [];
  events.subscribe((e) => seen.push(e));
  const config = { previewChars: 600 } as RelayConfig;
  const stopper = new TurnStopper({
    db,
    events,
    registry,
    broker,
    config,
    transcriptPath: () => transcript,
  });
  const presence = { noteLocalActivity: () => {}, get: () => ({ present: false }) } as never;
  const hooks = new HookHandler({ db, events, registry, broker, presence, config, stopper, ledger });
  const hook = async (event: string, fields: Record<string, unknown> = {}) => {
    advance(10);
    await hooks.handle(
      {
        payload: {
          hook_event_name: event,
          session_id: "s1",
          cwd: dir,
          transcript_path: transcript,
          ...fields,
        },
        env: {},
      } as HookEnvelope,
      new AbortController().signal,
    );
  };
  let last: string | null = null;
  let entries = 0;
  const write = (entry: Record<string, unknown>) => {
    advance(10);
    const uuid = `e${++entries}`;
    const promptId = entry.type === "user" ? "p1" : undefined;
    const line = { uuid, parentUuid: last, promptId, timestamp: new Date().toISOString(), ...entry };
    appendFileSync(transcript, `${JSON.stringify(line)}\n`);
    last = uuid;
  };
  const prompt = (text = PROMPT) => write({ type: "user", message: { role: "user", content: text } });
  const compacted = () => {
    write({ type: "system", subtype: "compact_boundary", parentUuid: null, logicalParentUuid: last });
    write({
      type: "user",
      isCompactSummary: true,
      message: { role: "user", content: "This session is being continued. Summary: tests were being fixed." },
    });
  };
  const toolStep = (id: string) => {
    write({
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id, name: "Bash", input: { command: "ls" } }],
      },
    });
    write({
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "a.txt" }] },
    });
  };
  const answer = (text: string) =>
    write({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
  const compactByItself = async () => {
    await hook("PreCompact", { trigger: "auto" });
    advance(60_000);
    compacted();
    await hook("SessionStart", { source: "compact" });
  };
  /** The next `claude agents` look and the sweep that follows it. */
  const sweep = (status: "busy" | "idle" = "busy") => {
    advance(5_000);
    ledger.snapshot([{ sessionId: "s1", pid: 4242, kind: "interactive", status }], Date.now());
    advance(1);
    registry.followLedger();
    stopper.endLeftover();
  };
  const turns = () => db.query("SELECT prompt FROM turns WHERE session_id = 's1'").all();
  const started = () => seen.filter((e) => e.type === "turn.started");
  const done = (): Turn[] => seen.flatMap((e) => (e.type === "turn.done" ? [e.turn] : []));
  const status = () => registry.get("s1")?.status;
  return {
    hooks,
    hook,
    prompt,
    toolStep,
    answer,
    compacted,
    compactByItself,
    sweep,
    turns,
    started,
    done,
    status,
  };
}

async function running() {
  const t = setup();
  await t.hook("SessionStart");
  await t.hook("UserPromptSubmit", { prompt: PROMPT, prompt_id: "p1" });
  t.prompt();
  return t;
}

test("compacting before the first answer keeps the prompt, the later steps and the answer on one turn", async () => {
  const t = await running();
  await t.compactByItself();
  expect(t.status()).toBe("working");
  t.sweep();
  expect(t.done()).toEqual([]);
  expect(t.turns()).toEqual([{ prompt: PROMPT }]);
  t.toolStep("a");
  t.answer("All tests pass.");
  await t.hook("Stop", { last_assistant_message: "All tests pass.", prompt_id: "p1" });
  expect(t.done()).toMatchObject([{ prompt: PROMPT, summary: "All tests pass." }]);
  expect(t.done()[0]?.steps?.map((s) => s.label)).toEqual(["Ran ls"]);
  expect(t.done()[0]?.putBack).toBeUndefined();
  expect(t.started().length).toBe(1);
  expect(t.status()).toBe("idle");
});

test("compacting after a step leaves the session working, also after a busy snapshot", async () => {
  const t = await running();
  t.toolStep("a");
  await t.compactByItself();
  expect(t.status()).toBe("working");
  t.sweep();
  expect(t.status()).toBe("working");
  expect(t.done()).toEqual([]);
});

test("compacting with no turn open starts and ends none, and the session stays idle", async () => {
  const t = setup();
  await t.hook("SessionStart");
  await t.compactByItself();
  expect(t.status()).toBe("idle");
  t.sweep("idle");
  expect(t.status()).toBe("idle");
  expect(t.started()).toEqual([]);
  expect(t.done()).toEqual([]);
});

test("/compact is a turn that ends compacted and leaves the session idle, also with a busy snapshot", async () => {
  const t = setup();
  await t.hook("SessionStart");
  await t.hook("PreCompact", { trigger: "manual" });
  expect(t.status()).toBe("working");
  await t.hook("SessionStart", { source: "compact" });
  expect(t.done()).toMatchObject([{ prompt: "/compact", summary: COMPACTED }]);
  expect(t.status()).toBe("idle");
  t.sweep();
  expect(t.status()).toBe("idle");
});

test("/compact after a prompt that didn't fit ends both turns and leaves the session idle", async () => {
  const t = await running();
  t.answer("Prompt is too long");
  await t.hook("StopFailure", { error: "invalid_request", last_assistant_message: "Prompt is too long" });
  await t.hook("PreCompact", { trigger: "manual" });
  await t.hook("SessionStart", { source: "compact" });
  expect(t.done().map((turn) => turn.summary)).toEqual([CONTEXT_FULL, COMPACTED]);
  expect(t.status()).toBe("idle");
});

test("a /compact that never finishes is given up and leaves the session idle", async () => {
  const t = setup();
  t.hooks.compactGiveUpMs = 1;
  await t.hook("SessionStart");
  await t.hook("PreCompact", { trigger: "manual" });
  await Bun.sleep(20);
  expect(t.done()).toMatchObject([{ summary: COMPACT_FAILED }]);
  expect(t.status()).toBe("idle");
});

test("Esc right after sending still puts the prompt back", async () => {
  const t = await running();
  t.sweep("idle");
  expect(t.done()).toMatchObject([{ prompt: PROMPT, putBack: true }]);
  expect(t.turns()).toEqual([]);
});
