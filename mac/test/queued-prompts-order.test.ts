import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Turn } from "../../protocol/index.ts";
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
import { phoneMessagesWithPhotos, transcriptTurns } from "../src/daemon/transcript.ts";

const dirs: string[] = [];
afterEach(() => {
  resetLiveMessages();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "relay-queued-"));
  dirs.push(dir);
  const path = join(dir, "t.jsonl");
  writeFileSync(path, "");
  return path;
}
const append = (path: string, ...lines: object[]) =>
  appendFileSync(path, lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
const iso = (ms: number) => new Date(ms).toISOString();
const user = (t: string, extra: object = {}) => ({
  type: "user",
  uuid: `u-${t}`,
  timestamp: iso(Date.now()),
  message: { content: t },
  ...extra,
});
const answer = (t: string) => ({
  type: "assistant",
  uuid: `a-${t}`,
  timestamp: iso(Date.now()),
  message: { model: "claude-opus-5-5", content: [{ type: "text", text: t }] },
});

function setup() {
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  const broker = new Broker(db, events);
  const steps = new StepTracker(events, { throttleMs: 0, thinkingDelayMs: 10_000 });
  const messages = new MessageTracker(events);
  const presence = { noteLocalActivity() {} } as unknown as PresenceMonitor;
  const config = { previewChars: 600 } as RelayConfig;
  const stopper = new TurnStopper({ db, events, registry, broker, config, steps, messages });
  const hooks = new HookHandler({ db, events, registry, broker, presence, config, steps, messages, stopper });
  const rpc = createRpc({ db, events, registry, broker, presence, config } as unknown as RpcDeps);
  const hook = (event: string, fields: Record<string, unknown> = {}) =>
    hooks.handle(
      { payload: { hook_event_name: event, session_id: "s1", cwd: "/p", ...fields }, env: {} },
      new AbortController().signal,
    );
  const turns = async () => {
    const res = (await rpc("session.turns", { sessionId: "s1", limit: 20 }, "device:x")) as {
      result: Turn[];
    };
    return res.result.reverse();
  };
  const order = async () => (await turns()).map((x) => [x.prompt, x.summary]);
  return { hook, hooks, turns, order, events, db };
}

const att = (p: string) => ({
  type: "attachment",
  uuid: `q-${p}`,
  timestamp: iso(Date.now()),
  attachment: { type: "queued_command", prompt: p },
});
const queue = async (t: ReturnType<typeof setup>, path: string) => {
  await t.hook("UserPromptSubmit", { prompt: "essay", transcript_path: path });
  append(path, user("essay"));
  await Bun.sleep(5);
  await t.hook("UserPromptSubmit", { prompt: "A", transcript_path: path });
  await Bun.sleep(5);
  await t.hook("UserPromptSubmit", { prompt: "B", transcript_path: path });
};

describe("prompts queued during a turn", () => {
  test("one turn runs them: the chat lists essay, A, B and the last carries the answer", async () => {
    const t = setup();
    const path = tempFile();
    await queue(t, path);
    append(
      path,
      user("A", { promptSource: "queued" }),
      user("B", { promptSource: "queued" }),
      answer("the answer"),
    );
    await t.hook("Stop", { last_assistant_message: "the answer", transcript_path: path });
    expect(await t.order()).toEqual([
      ["essay", ""],
      ["A", ""],
      ["B", "the answer"],
    ]);
  });

  test("taken mid-turn as attachments", async () => {
    const t = setup();
    const path = tempFile();
    await queue(t, path);
    append(path, answer("part one"), att("A"), att("B"), answer("the answer"));
    await t.hook("Stop", { last_assistant_message: "the answer", transcript_path: path });
    expect(await t.order()).toEqual([
      ["essay", ""],
      ["A", ""],
      ["B", "the answer"],
    ]);
  });

  test("the first answer's Stop comes after the queue: the later turns stay after it", async () => {
    const t = setup();
    const path = tempFile();
    await queue(t, path);
    append(
      path,
      answer("essay done"),
      user("A", { promptSource: "queued" }),
      user("B", { promptSource: "queued" }),
    );
    await t.hook("Stop", { last_assistant_message: "essay done", transcript_path: path });
    append(path, answer("the answer"));
    await t.hook("Stop", { last_assistant_message: "the answer", transcript_path: path });
    const turns = await t.turns();
    expect(turns.map((x) => [x.prompt, x.summary])).toEqual([
      ["essay", "essay done"],
      ["A", ""],
      ["B", "the answer"],
    ]);
    expect(turns.some((x) => x.stopped)).toBe(false);
    for (let i = 1; i < turns.length; i++)
      expect(turns[i]?.endedAt).toBeGreaterThanOrEqual(turns[i - 1]?.endedAt ?? 0);
  });

  test("two phone sends while busy keep their order and each its send id", async () => {
    const t = setup();
    const path = tempFile();
    await t.hook("UserPromptSubmit", { prompt: "essay", transcript_path: path });
    append(path, user("essay"), answer("essay done"));
    t.hooks.sent.noteText("s1", "from phone one", { sendId: "send-1" });
    t.hooks.sent.noteText("s1", "from phone two", { sendId: "send-2" });
    await t.hook("UserPromptSubmit", { prompt: "from phone one", transcript_path: path });
    await t.hook("UserPromptSubmit", { prompt: "from phone two", transcript_path: path });
    append(
      path,
      user("from phone one", { promptSource: "queued" }),
      user("from phone two", { promptSource: "queued" }),
    );
    await t.hook("Stop", { last_assistant_message: "essay done", transcript_path: path });
    append(path, answer("both done"));
    await t.hook("Stop", { last_assistant_message: "both done", transcript_path: path });
    expect(await t.order()).toEqual([
      ["essay", "essay done"],
      ["from phone one", ""],
      ["from phone two", "both done"],
    ]);
  });

  test("a Mac message between a phone send and the turn's end keeps the typed order", async () => {
    const t = setup();
    const path = tempFile();
    await t.hook("UserPromptSubmit", { prompt: "essay", transcript_path: path });
    append(path, user("essay"), answer("essay done"));
    t.hooks.sent.noteText("s1", "from the phone", { sendId: "send-1" });
    await t.hook("UserPromptSubmit", { prompt: "from the phone", transcript_path: path });
    await Bun.sleep(5);
    await t.hook("UserPromptSubmit", { prompt: "at the mac", transcript_path: path });
    append(
      path,
      user("from the phone", { promptSource: "queued" }),
      user("at the mac", { promptSource: "queued" }),
    );
    await t.hook("Stop", { last_assistant_message: "essay done", transcript_path: path });
    append(path, answer("both done"));
    await t.hook("Stop", { last_assistant_message: "both done", transcript_path: path });
    expect(await t.order()).toEqual([
      ["essay", "essay done"],
      ["from the phone", ""],
      ["at the mac", "both done"],
    ]);
  });
});

const recordedEntries = (name: string): Record<string, unknown>[] =>
  readFileSync(join(import.meta.dir, "fixtures", "transcripts", `${name}.jsonl`), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
/** A recorded session's entries written as they happen now, in the same order. */
const replayed = (name: string): Record<string, unknown>[] =>
  recordedEntries(name).map((e, i) => ({ ...e, timestamp: iso(Date.now() + i) }));
const promptOf = (e: Record<string, unknown>) => (e.message as { content?: unknown } | undefined)?.content;
const userPrompts = (name: string) =>
  recordedEntries(name)
    .filter((e) => e.type === "user" && typeof promptOf(e) === "string")
    .map((e) => promptOf(e) as string);

describe("recorded sessions: prompts typed during an answer", () => {
  test("two prompts the answer's end pushes forward keep their order and one answer", async () => {
    const t = setup();
    const path = tempFile();
    const [story, a, b] = userPrompts("queued-pair") as [string, string, string];
    const entries = replayed("queued-pair");
    await t.hook("UserPromptSubmit", { prompt: story, transcript_path: path });
    await Bun.sleep(5);
    await t.hook("UserPromptSubmit", { prompt: a, transcript_path: path });
    await Bun.sleep(5);
    await t.hook("UserPromptSubmit", { prompt: b, transcript_path: path });
    append(path, ...entries);
    const first = entries.find((e) => e.type === "assistant") as unknown as {
      message: { content: { text: string }[] };
    };
    await t.hook("Stop", { last_assistant_message: first.message.content[0]?.text, transcript_path: path });
    await t.hook("Stop", { last_assistant_message: "A\nB", transcript_path: path });
    const turns = await t.turns();
    expect(turns.map((x) => [x.prompt, x.summary === "" ? "" : "answer"])).toEqual([
      [story, "answer"],
      [a, ""],
      [b, "answer"],
    ]);
    expect(turns.some((x) => x.stopped)).toBe(false);
  });

  test("the events the phone gets leave no queued prompt without a turn", async () => {
    const t = setup();
    const path = tempFile();
    const [story, a, b] = userPrompts("queued-pair") as [string, string, string];
    await t.hook("UserPromptSubmit", { prompt: story, transcript_path: path });
    await Bun.sleep(5);
    await t.hook("UserPromptSubmit", { prompt: a, transcript_path: path });
    await Bun.sleep(5);
    await t.hook("UserPromptSubmit", { prompt: b, transcript_path: path });
    const entries = replayed("queued-pair");
    append(path, ...entries);
    const first = entries.find((e) => e.type === "assistant") as unknown as {
      message: { content: { text: string }[] };
    };
    await t.hook("Stop", { last_assistant_message: first.message.content[0]?.text, transcript_path: path });
    await t.hook("Stop", { last_assistant_message: "A\nB", transcript_path: path });
    const sent = t.events
      .since(0)
      .map((e): string => e.type)
      .filter((x) => x === "turn.started" || x === "turn.done");
    // The shape the phone's tests replay (protocol/fixtures/queued-prompts.json).
    const fixture = JSON.parse(
      readFileSync(join(import.meta.dir, "..", "..", "protocol", "fixtures", "queued-prompts.json"), "utf8"),
    ) as { type: string }[];
    expect(sent as string[]).toEqual(fixture.map((e) => e.type));
  });

  test("a phone send and then a Mac message before the first turn starts keep their order", async () => {
    const t = setup();
    const path = tempFile();
    t.hooks.sent.noteText("s1", "from the phone", { sendId: "send-1" });
    await t.hook("UserPromptSubmit", { prompt: "from the phone", transcript_path: path });
    await Bun.sleep(5);
    await t.hook("UserPromptSubmit", { prompt: "at the mac", transcript_path: path });
    append(path, user("from the phone"), user("at the mac", { promptSource: "queued" }), answer("both done"));
    await t.hook("Stop", { last_assistant_message: "both done", transcript_path: path });
    expect(await t.order()).toEqual([
      ["from the phone", ""],
      ["at the mac", "both done"],
    ]);
  });

  test("a send as the turn ends starts a turn of its own after the finished one", async () => {
    const t = setup();
    const path = tempFile();
    await t.hook("UserPromptSubmit", { prompt: "essay", transcript_path: path });
    append(path, user("essay"), answer("essay done"));
    await t.hook("Stop", { last_assistant_message: "essay done", transcript_path: path });
    t.hooks.sent.noteText("s1", "right after", { sendId: "send-1" });
    await t.hook("UserPromptSubmit", { prompt: "right after", transcript_path: path });
    append(path, user("right after"), answer("second done"));
    await t.hook("Stop", { last_assistant_message: "second done", transcript_path: path });
    const turns = await t.turns();
    expect(turns.map((x) => [x.prompt, x.summary])).toEqual([
      ["essay", "essay done"],
      ["right after", "second done"],
    ]);
    expect(turns.some((x) => x.stopped)).toBe(false);
  });

  test("the recorded photo session: the Mac message keeps its own answer and no photo joins it", () => {
    const path = tempFile();
    append(path, ...replayed("queued-photo"));
    const turns = transcriptTurns("s1", path, { limit: 10, previewChars: 600, working: false }).reverse();
    const prompts = turns.map((x) => x.prompt ?? "");
    expect(prompts).toContain("at the mac");
    expect(prompts.some((p) => p.startsWith("at the mac\n"))).toBe(false);
  });
});

describe("a photo's path reported as its own prompt", () => {
  const photo = "/Users/me/.relay/attachments/a1/photo.jpg";
  const sent = [`look at this\n${photo}`];

  test("stays in the bubble of its text, with a Mac message after it", async () => {
    const t = setup();
    const path = tempFile();
    t.hooks.sent.noteText("s1", `look at this\n${photo}`, { sendId: "send-1" });
    await t.hook("UserPromptSubmit", { prompt: "look at this", transcript_path: path });
    await t.hook("UserPromptSubmit", { prompt: photo, transcript_path: path });
    await t.hook("UserPromptSubmit", { prompt: "at the mac", transcript_path: path });
    append(path, user("look at this"), user(photo), answer("seen"));
    await t.hook("Stop", { last_assistant_message: "seen", transcript_path: path });
    const turns = await t.turns();
    expect(turns.map((x) => x.prompt)).toEqual(["look at this", "at the mac"]);
  });

  test("the transcript's history joins the path to the text the phone sent it with", () => {
    const path = tempFile();
    append(path, user("look at this"), user(photo), answer("seen"), user("thanks"), answer("welcome"));
    const turns = transcriptTurns("s1", path, {
      limit: 10,
      previewChars: 600,
      working: false,
      phoneMessages: sent,
    }).reverse();
    expect(turns.map((x) => [x.prompt, x.summary])).toEqual([
      [`look at this\n${photo}`, "seen"],
      ["thanks", "welcome"],
    ]);
  });

  test("two photos in separate entries end with one Stop, and a later tool hook opens no photo turn", async () => {
    const t = setup();
    const path = tempFile();
    const second = "/Users/me/.relay/attachments/a1/second.jpg";
    t.hooks.sent.noteText("s1", `look at this\n${photo}\n${second}`, { sendId: "send-1" });
    await t.hook("UserPromptSubmit", { prompt: "look at this", transcript_path: path });
    await t.hook("UserPromptSubmit", { prompt: `${photo}\n${second}`, transcript_path: path });
    append(
      path,
      user("look at this"),
      user("[Image #1]\n[Image #2]"),
      user(`[Image: source: ${photo}]`, { isMeta: true }),
      user(`[Image: source: ${second}]`, { isMeta: true }),
      answer("seen"),
    );
    await t.hook("Stop", { last_assistant_message: "seen", transcript_path: path });
    expect(t.db.query("SELECT status FROM sessions WHERE id = 's1'").get()).toEqual({ status: "idle" });
    await t.hook("PreToolUse", { tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "x1" });
    const turns = await t.turns();
    expect(turns.map((x) => x.prompt)).toEqual(["look at this"]);
    // The tool hook says Claude is busy, though it opens no turn.
    expect(t.db.query("SELECT status FROM sessions WHERE id = 's1'").get()).toEqual({ status: "working" });
  });

  test("a Mac message in between keeps the photo out of its bubble", () => {
    const path = tempFile();
    append(path, user("look at this"), user("at the mac"), user(photo), answer("seen"));
    const turns = transcriptTurns("s1", path, {
      limit: 10,
      previewChars: 600,
      working: false,
      phoneMessages: sent,
    }).reverse();
    expect(turns.map((x) => x.prompt)).not.toContain(`at the mac\n${photo}`);
    expect(turns.map((x) => x.prompt)).toEqual([photo]);
  });

  test("a Mac message that starts the phone's text does not take the photo", () => {
    const path = tempFile();
    append(path, user("look at this"), user("look"), user(photo), answer("seen"));
    const turns = transcriptTurns("s1", path, {
      limit: 10,
      previewChars: 600,
      working: false,
      phoneMessages: sent,
    }).reverse();
    expect(turns.map((x) => x.prompt)).not.toContain(`look\n${photo}`);
  });

  test("two photos sent with one message stay in its bubble", () => {
    const path = tempFile();
    const second = "/Users/me/.relay/attachments/a1/second.jpg";
    append(path, user("look at this"), user(photo), user(second), answer("seen"));
    const turns = transcriptTurns("s1", path, {
      limit: 10,
      previewChars: 600,
      working: false,
      phoneMessages: [`look at this\n${photo}\n${second}`],
    });
    expect(turns.map((x) => x.prompt)).toEqual([`look at this\n${photo}\n${second}`]);
  });

  test("a queued photo-only send after queued text stays a message of its own", () => {
    const path = tempFile();
    append(path, user("A"), user(photo), answer("seen"));
    const turns = transcriptTurns("s1", path, {
      limit: 10,
      previewChars: 600,
      working: false,
      phoneMessages: ["A", photo],
    });
    expect(turns.map((x) => x.prompt)).toEqual([photo]);
  });

  const typedPhoto = async (t: ReturnType<typeof setup>, path: string) => {
    t.db
      .query(
        "INSERT INTO attachments (id, session_id, name, mime, size, sha256, path, created_at, finished_at) VALUES ('a1', 's1', 'photo.jpg', 'image/jpeg', 10, 'x', ?, ?, ?)",
      )
      .run(photo, Date.now(), Date.now());
    t.hooks.sent.noteText("s1", `look at this\n${photo}`, { sendId: "send-1" });
    for (const [i, content] of ["look at this", photo].entries())
      append(path, { type: "user", uuid: `u${i}`, timestamp: iso(Date.now()), message: { content } });
    await t.hook("UserPromptSubmit", { prompt: "look at this", transcript_path: path });
    await t.hook("UserPromptSubmit", { prompt: photo, transcript_path: path });
  };

  test("Claude answers the path as its own turn: two Stops keep the photo's prompt", async () => {
    const t = setup();
    const path = tempFile();
    await typedPhoto(t, path);
    await t.hook("Stop", { last_assistant_message: "what?", transcript_path: path });
    await t.hook("Stop", { last_assistant_message: "a red square", transcript_path: path });
    expect(await t.order()).toEqual([
      ["look at this", "what?"],
      [photo, "a red square"],
    ]);
  });

  test("work between the two Stops is the photo's turn: working, with its steps", async () => {
    const t = setup();
    const path = tempFile();
    await typedPhoto(t, path);
    await t.hook("Stop", { last_assistant_message: "what?", transcript_path: path });
    expect(t.db.query("SELECT status FROM sessions WHERE id = 's1'").get()).toEqual({ status: "idle" });
    await Bun.sleep(20);
    const read = { tool_name: "Read", tool_input: { file_path: photo } };
    await t.hook("PreToolUse", { ...read, tool_use_id: "r1" });
    expect(t.db.query("SELECT status FROM sessions WHERE id = 's1'").get()).toEqual({ status: "working" });
    await t.hook("PostToolUse", { ...read, tool_use_id: "r1", tool_response: "ok" });
    append(path, {
      type: "assistant",
      uuid: "a-read",
      timestamp: iso(Date.now()),
      message: {
        model: "claude-opus-5-5",
        content: [{ type: "tool_use", id: "r1", name: "Read", input: read.tool_input }],
      },
    });
    await t.hook("Stop", { last_assistant_message: "a red square", transcript_path: path });
    const turn = (await t.turns()).find((x) => x.prompt === photo);
    expect(turn?.summary).toBe("a red square");
    expect(turn?.steps?.map((x) => x.kind)).toEqual(["read"]);
    expect(turn?.stats?.durationMs).toBeGreaterThanOrEqual(20);
  });

  test("one Stop answers text and path together: a later tool hook starts no turn for the photo", async () => {
    const t = setup();
    const path = tempFile();
    await typedPhoto(t, path);
    append(path, user("look at this"), user(photo), answer("a red square"));
    await t.hook("Stop", { last_assistant_message: "a red square", transcript_path: path });
    const bash = { tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "b1" };
    expect(t.db.query("SELECT status FROM sessions WHERE id = 's1'").get()).toEqual({ status: "idle" });
    await t.hook("PreToolUse", bash);
    expect(t.db.query("SELECT count(*) AS n FROM turns WHERE ended_at IS NULL").get()).toEqual({ n: 0 });
    expect((await t.turns()).map((x) => x.prompt)).toEqual(["look at this"]);
  });

  test("one Stop answers text and path but the transcript is late: a later tool hook starts no photo turn", async () => {
    const t = setup();
    const path = tempFile();
    await typedPhoto(t, path);
    await t.hook("Stop", { last_assistant_message: "a red square", transcript_path: path });
    append(path, user("look at this"), user(photo), answer("a red square"));
    expect(t.db.query("SELECT status FROM sessions WHERE id = 's1'").get()).toEqual({ status: "idle" });
    await t.hook("PreToolUse", { tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "b1" });
    expect(t.db.query("SELECT count(*) AS n FROM turns WHERE ended_at IS NULL").get()).toEqual({ n: 0 });
  });

  test("a path in a text-block entry counts too: a later tool hook starts no turn for the photo", async () => {
    const t = setup();
    const path = tempFile();
    await typedPhoto(t, path);
    append(
      path,
      user("look at this"),
      { type: "user", uuid: "u-blocks", message: { content: [{ type: "text", text: photo }] } },
      answer("a red square"),
    );
    await t.hook("Stop", { last_assistant_message: "a red square", transcript_path: path });
    expect(t.db.query("SELECT status FROM sessions WHERE id = 's1'").get()).toEqual({ status: "idle" });
    await t.hook("PreToolUse", { tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "b1" });
    expect((await t.turns()).map((x) => x.prompt)).toEqual(["look at this"]);
  });

  test("two Stops with both answers already in the file: the first leaves the photo's prompt", async () => {
    const t = setup();
    const path = tempFile();
    await typedPhoto(t, path);
    append(path, user("look at this"), answer("what?"), user(photo), answer("a red square"));
    await t.hook("Stop", { last_assistant_message: "what?", transcript_path: path });
    await t.hook("Stop", { last_assistant_message: "a red square", transcript_path: path });
    expect(await t.order()).toEqual([
      ["look at this", "what?"],
      [photo, "a red square"],
    ]);
  });

  test("two Stops with the same answer: the first leaves the photo's prompt", async () => {
    const t = setup();
    const path = tempFile();
    await typedPhoto(t, path);
    append(path, user("look at this"), answer("Done."), user(photo), answer("Done."));
    await t.hook("Stop", { last_assistant_message: "Done.", transcript_path: path });
    await t.hook("Stop", { last_assistant_message: "Done.", transcript_path: path });
    expect(await t.order()).toEqual([
      ["look at this", "Done."],
      [photo, "Done."],
    ]);
  });

  test("the history join is built from what the hooks recorded", async () => {
    const t = setup();
    const path = tempFile();
    await typedPhoto(t, path);
    await t.hook("Stop", { last_assistant_message: "seen", transcript_path: path });
    expect(phoneMessagesWithPhotos(t.db, "s1")).toEqual([`look at this\n${photo}`]);
  });
});

describe("recorded session: Esc while prompts are queued", () => {
  test("the answer being written ends stopped, the queued prompts keep their order and carry no Stopped", async () => {
    const t = setup();
    const path = tempFile();
    const [story, a, b] = userPrompts("queued-stop") as [string, string, string];
    await t.hook("UserPromptSubmit", { prompt: story, transcript_path: path });
    await Bun.sleep(5);
    await t.hook("UserPromptSubmit", { prompt: a, transcript_path: path });
    await Bun.sleep(5);
    await t.hook("UserPromptSubmit", { prompt: b, transcript_path: path });
    append(path, ...replayed("queued-stop"));
    await t.hook("Stop", { last_assistant_message: "A.\nB.", transcript_path: path });
    const turns = await t.turns();
    expect(turns.map((x) => [x.prompt, x.stopped === true, x.summary === ""])).toEqual([
      [story, true, false],
      [a, false, true],
      [b, false, false],
    ]);
    expect(turns[2]?.summary).toBe("A.\nB.");
    // The shape the phone's tests replay (protocol/fixtures/queued-stop.json).
    const fixture = JSON.parse(
      readFileSync(join(import.meta.dir, "..", "..", "protocol", "fixtures", "queued-stop.json"), "utf8"),
    ) as { type: string; turn?: { stopped?: boolean } }[];
    const sent = t.events.since(0).filter((e) => e.type === "turn.started" || e.type === "turn.done");
    expect(sent.map((e) => `${e.type} ${e.type === "turn.done" && e.turn.stopped === true}`)).toEqual(
      fixture.map((e) => `${e.type} ${e.turn?.stopped === true}`),
    );
  });
});
