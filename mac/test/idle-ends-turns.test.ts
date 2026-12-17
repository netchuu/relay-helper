import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RelayEvent, Turn } from "../../protocol/index.ts";
import type { RelayConfig } from "../src/config.ts";
import { Broker } from "../src/daemon/broker.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { type HookEnvelope, HookHandler } from "../src/daemon/hooks.ts";
import { Registry } from "../src/daemon/registry.ts";
import { TurnStopper } from "../src/daemon/stop.ts";
import { agentsReport } from "./support/daemon.ts";

// Every turn that ends sends turn.done once, whichever of the Stop hook and the idle rule gets there first.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "relay-idle-"));
  dirs.push(dir);
  const transcript = join(dir, "t.jsonl");
  writeFileSync(transcript, "");
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  const broker = new Broker(db, events, () => {});
  const seen: RelayEvent[] = [];
  events.subscribe((e) => seen.push(e));
  const config = { previewChars: 600, preferTyping: true } as RelayConfig;
  const stopper = new TurnStopper({ db, events, registry, broker, config, transcriptPath: () => transcript });
  const presence = { noteLocalActivity: () => {}, get: () => ({ present: false }) } as never;
  const hooks = new HookHandler({ db, events, registry, broker, presence, config, stopper });
  const hook = (event: string, fields: Record<string, unknown> = {}) =>
    hooks.handle(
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
  const write = (...lines: object[]) =>
    appendFileSync(transcript, lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
  const done = () => seen.filter((e) => e.type === "turn.done").map((e) => (e as { turn: Turn }).turn);
  return { registry, stopper, hook, write, done };
}

const at = () => new Date().toISOString();
const user = (uuid: string, promptId: string, text: string) => ({
  type: "user",
  uuid,
  promptId,
  timestamp: at(),
  message: { content: text },
});
const reply = (uuid: string, parentUuid: string, text: string) => ({
  type: "assistant",
  uuid,
  parentUuid,
  timestamp: at(),
  message: { content: [{ type: "text", text }], stop_reason: "end_turn" },
});
const end = (uuid: string, parentUuid: string) => ({
  type: "system",
  subtype: "turn_duration",
  uuid,
  parentUuid,
  timestamp: at(),
});

test("a prompt that replaces a turn ends it too, once the session is idle", async () => {
  const s = setup();
  await s.hook("SessionStart");
  await s.hook("UserPromptSubmit", { prompt: "first", prompt_id: "p1" });
  s.write(user("u1", "p1", "first"));
  await s.hook("UserPromptSubmit", { prompt: "second", prompt_id: "p2" });
  s.write(user("u2", "p2", "second"), reply("a2", "u2", "Second answer."));
  await s.hook("Stop", { prompt_id: "p2", last_assistant_message: "Second answer." });
  const turns = s.done();
  expect(turns.map((t) => t.prompt)).toEqual(["second", "first"]);
  expect(turns[0]?.replaced).toBeUndefined();
  expect(turns[1]).toMatchObject({ replaced: true, summary: "" });
  s.stopper.endLeftover();
  expect(s.done()).toHaveLength(2);
});

test("the idle rule ends a turn whose Stop never came, and a late Stop records nothing more", async () => {
  const s = setup();
  await s.hook("SessionStart");
  await s.hook("UserPromptSubmit", { prompt: "go", prompt_id: "p1" });
  s.write(user("u1", "p1", "go"), reply("a1", "u1", "Done."), end("e1", "a1"));
  agentsReport(s.registry, "s1", "idle");
  s.stopper.endLeftover();
  expect(s.done().map((t) => [t.prompt, t.summary])).toEqual([["go", "Done."]]);
  await s.hook("Stop", { prompt_id: "p1", last_assistant_message: "Done." });
  expect(s.done()).toHaveLength(1);
});

test("a Stop first, then the idle rule: one turn.done", async () => {
  const s = setup();
  await s.hook("SessionStart");
  await s.hook("UserPromptSubmit", { prompt: "go", prompt_id: "p1" });
  s.write(user("u1", "p1", "go"), reply("a1", "u1", "Done."), end("e1", "a1"));
  await s.hook("Stop", { prompt_id: "p1", last_assistant_message: "Done." });
  agentsReport(s.registry, "s1", "idle");
  s.stopper.endLeftover();
  expect(s.done().map((t) => t.summary)).toEqual(["Done."]);
});

test("a turn with no end entry yet waits while the session is idle", async () => {
  const s = setup();
  await s.hook("SessionStart");
  await s.hook("UserPromptSubmit", { prompt: "go", prompt_id: "p1" });
  s.write(user("u1", "p1", "go"), reply("a1", "u1", "Done."));
  agentsReport(s.registry, "s1", "idle");
  s.stopper.endLeftover();
  expect(s.done()).toEqual([]);
  s.write(end("e1", "a1"));
  s.stopper.endLeftover();
  expect(s.done()).toHaveLength(1);
});
