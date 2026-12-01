import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TurnReader } from "../src/daemon/turnReader.ts";

const fixture = (name: string) => join(import.meta.dir, "fixtures", "turns", `${name}.jsonl`);
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function read(path: string): TurnReader {
  const r = new TurnReader();
  r.read(path);
  return r;
}

test("a plain turn: one prompt, its answer, finished by the stop hook summary", () => {
  const r = read(fixture("plain-turn"));
  expect(r.support).toBe("ok");
  expect(r.turns).toHaveLength(1);
  const [t] = r.turns;
  expect(t?.prompt).toContain("echo hi");
  expect(t?.promptSource).toBe("typed");
  expect(t?.turnOrigin).toBe("human");
  expect(t?.end).toBe("finished");
  expect(t?.answer).toBe("finished");
  expect(t?.merged).toEqual([]);
});

test("prompts typed during a tool call merge into the running turn", () => {
  const r = read(fixture("merged-queued"));
  expect(r.turns).toHaveLength(1);
  expect(r.turns[0]?.merged).toEqual(["say second", "say third"]);
  expect(r.turns[0]?.end).toBe("finished");
  expect(r.turns[0]?.answer).toBe("first\n\nsecond\n\nthird");
});

test("a prompt queued during text runs later as its own turn", () => {
  const r = read(fixture("later-run-queued"));
  expect(r.turns).toHaveLength(2);
  const [first, second] = r.turns;
  expect(first?.promptId).not.toBe(second?.promptId);
  expect(first?.end).toBe("finished");
  expect(second?.prompt).toBe("now say queued-two");
  expect(second?.promptSource).toBe("queued");
  expect(second?.answer).toBe("queued-two");
  expect(second?.end).toBe("finished");
  expect(first?.merged).toEqual([]);
});

test("Esc with queued prompts stops the turn, and the queued prompts run together as the next one", () => {
  const r = read(fixture("esc-queued-prompts"));
  expect(r.turns).toHaveLength(2);
  expect(r.turns[0]?.end).toBe("stopped");
  expect(r.turns[0]?.merged).toEqual([]);
  expect(r.turns[1]?.prompt).toBe("queued two");
  expect(r.turns[1]?.merged).toEqual(["queued three"]);
  expect(r.turns[1]?.end).toBe("finished");
});

test("Esc while Claude is answering stops the turn and keeps what it wrote", () => {
  const r = read(fixture("esc-putback"));
  expect(r.turns).toHaveLength(1);
  expect(r.turns[0]?.end).toBe("stopped");
  expect(r.turns[0]?.answer).toStartWith("**The Fox");
});

test("a task notification is a turn of its own, with its origin", () => {
  const r = read(fixture("task-notification"));
  expect(r.turns).toHaveLength(2);
  const note = r.turns[1];
  expect(note?.turnOrigin).toBe("task_notification");
  expect(note?.promptSource).toBe("system");
  expect(note?.answer).toBe("Done.");
  expect(r.turns.map((t) => t.end)).toEqual(["finished", "finished"]);
});

test("a scheduled turn keeps its origin", () => {
  const r = read(fixture("scheduled-turn"));
  expect(r.turns).toHaveLength(1);
  expect(r.turns[0]?.turnOrigin).toBe("scheduled");
  expect(r.turns[0]?.prompt).toBe("reply with the word tick");
  expect(r.turns[0]?.answer).toBe("tick");
  expect(r.turns[0]?.end).toBe("finished");
});

test("a local command ends at its output; a ! command too, without a promptId", () => {
  const cmd = read(fixture("local-command"));
  expect(cmd.turns.map((t) => [t.kind, t.end])).toEqual([["command", "finished"]]);
  const bash = read(fixture("bash-command"));
  expect(bash.support).toBe("ok");
  expect(bash.turns.map((t) => [t.kind, t.end])).toEqual([["bash", "finished"]]);
});

test("a command whose output is a system entry ends there", () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-turn-reader-"));
  dirs.push(dir);
  const path = join(dir, "t.jsonl");
  const entry = (o: object) =>
    JSON.stringify({ sessionId: "s", timestamp: "2026-12-01T12:00:00.000Z", ...o });
  writeFileSync(
    path,
    `${[
      entry({
        uuid: "a",
        promptId: "p1",
        type: "user",
        message: { content: "<command-name>/x</command-name>" },
      }),
      entry({
        uuid: "b",
        parentUuid: "a",
        type: "system",
        subtype: "local_command",
        content: "<local-command-stderr>Error</local-command-stderr>",
      }),
    ].join("\n")}\n`,
  );
  expect(read(path).turns.map((t) => [t.kind, t.end])).toEqual([["command", "finished"]]);
});

test("/compact ends at the compact boundary", () => {
  const r = read(fixture("compact"));
  expect(r.turns.map((t) => [t.kind, t.end])).toEqual([
    ["prompt", "finished"],
    ["compact", "finished"],
  ]);
});

test("a prompt that does not fit the context fails the turn as context_full", () => {
  const r = read(fixture("context-full"));
  expect(r.turns[0]?.end).toBe("failed");
  expect(r.turns[0]?.failure).toBe("context_full");
});

test("a dead process leaves the turn open", () => {
  const r = read(fixture("dead-process"));
  expect(r.turns).toHaveLength(1);
  expect(r.turns[0]?.end).toBeNull();
});

test("API retries are counted and do not end the turn", () => {
  const r = read(fixture("api-unreachable"));
  expect(r.turns).toHaveLength(1);
  expect(r.turns[0]?.promptSource).toBe("sdk");
  expect(r.turns[0]?.apiErrors).toBeGreaterThan(1);
  expect(r.turns[0]?.end).toBeNull();
});

test("a transcript without promptId reports unsupported and starts a turn at each prompt", () => {
  const r = read(join(import.meta.dir, "fixtures", "transcripts", "queued-pair.jsonl"));
  expect(r.support).toBe("unsupported");
  expect(r.turns.map((t) => t.prompt.slice(0, 8))).toEqual(["Write a ", "Say A.", "Say B."]);
  expect(r.turns.map((t) => t.end)).toEqual(["finished", null, "finished"]);
});

test("a growing file is read incrementally and a half-written line waits", () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-turn-reader-"));
  dirs.push(dir);
  const path = join(dir, "t.jsonl");
  const lines = readFileSync(fixture("later-run-queued"), "utf8").trimEnd().split("\n");
  const cut = lines.findIndex((l) => l.includes('"subtype":"stop_hook_summary"'));
  writeFileSync(path, `${lines.slice(0, cut).join("\n")}\n`);
  const r = new TurnReader();
  r.read(path);
  expect(r.turns[0]?.end).toBeNull();
  const half = lines[cut] ?? "";
  appendFileSync(path, half.slice(0, 40));
  r.read(path);
  expect(r.turns[0]?.end).toBeNull();
  appendFileSync(path, `${half.slice(40)}\n${lines.slice(cut + 1).join("\n")}\n`);
  r.read(path);
  expect(r.turns).toHaveLength(2);
  expect(r.turns.map((t) => t.end)).toEqual(["finished", "finished"]);
});

test("a file that shrinks is read again from the start", () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-turn-reader-"));
  dirs.push(dir);
  const path = join(dir, "t.jsonl");
  writeFileSync(path, readFileSync(fixture("later-run-queued")));
  const r = new TurnReader();
  r.read(path);
  expect(r.turns).toHaveLength(2);
  writeFileSync(path, readFileSync(fixture("plain-turn")));
  r.read(path);
  expect(r.turns).toHaveLength(1);
});

test("lines that are not entries are skipped", () => {
  const r = new TurnReader();
  for (const l of ["", "not json", "null", "42", "[]", "{}"]) r.feed(l);
  expect(r.turns).toEqual([]);
  expect(r.support).toBe("unknown");
});

test("typed prompts that share a turn index after an unfinished turn stay separate turns", () => {
  const r = new TurnReader();
  const typed = (id: string, text: string) =>
    r.feed(
      JSON.stringify({
        sessionId: "s",
        timestamp: "2026-12-01T12:00:00.000Z",
        uuid: id,
        promptId: id,
        type: "user",
        promptSource: "typed",
        turnPosition: { promptIndex: 1, turnIndex: 48 },
        message: { content: text },
      }),
    );
  typed("a", "first");
  typed("b", "contine");
  typed("c", "again");
  expect(r.turns.map((t) => t.prompt)).toEqual(["first", "contine", "again"]);
  expect(r.turns.every((t) => t.merged.length === 0)).toBe(true);
});

test("a character cut by a read boundary is decoded whole", () => {
  const dir = mkdtempSync(join(tmpdir(), "turn-reader-"));
  dirs.push(dir);
  const path = join(dir, "t.jsonl");
  const line = Buffer.from(
    JSON.stringify({
      type: "user",
      uuid: "u1",
      promptId: "p1",
      timestamp: "2026-01-01T00:00:00Z",
      message: { content: "привет мир" },
    }).concat("\n"),
  );
  const cut = line.indexOf(Buffer.from("привет")) + 3;
  writeFileSync(path, line.subarray(0, cut));
  const r = new TurnReader();
  r.read(path);
  appendFileSync(path, line.subarray(cut));
  r.read(path);
  expect(r.turns[0]?.prompt).toBe("привет мир");
});
