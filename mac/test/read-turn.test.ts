import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTurn } from "../src/daemon/transcript.ts";

const iso = (at: number) => new Date(at).toISOString();
const user = (uuid: string, at: number, text: string, promptId: string, extra: object = {}) => ({
  type: "user",
  uuid,
  promptId,
  timestamp: iso(at),
  message: { content: text },
  ...extra,
});
const reply = (uuid: string, at: number, text: string) => ({
  type: "assistant",
  uuid,
  timestamp: iso(at),
  message: { content: [{ type: "text", text }] },
});
const marker = (uuid: string, at: number) => ({
  type: "user",
  uuid,
  timestamp: iso(at),
  message: { content: [{ type: "text", text: "[Request interrupted by user]" }] },
});

describe("readTurn, with prompt ids", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const file = (lines: object[]) => {
    const dir = mkdtempSync(join(tmpdir(), "relay-read-turn-"));
    dirs.push(dir);
    const path = join(dir, "t.jsonl");
    writeFileSync(path, lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
    return path;
  };

  test("a stopped turn is interrupted and the next turn with the same words is not", () => {
    const path = file([
      user("u1", 1000, "continue", "p1"),
      reply("a1", 2000, "Working on it."),
      marker("m1", 3000),
      user("u2", 5000, "continue", "p2"),
      reply("a2", 6000, "Done."),
    ]);
    const first = readTurn(path, 1000, undefined, null, "continue");
    expect(first).toMatchObject({ interrupted: true, text: "Working on it.", endedAt: 3000, anchored: true });
    const second = readTurn(path, 5000, undefined, null, "continue");
    expect(second).toMatchObject({ interrupted: false, text: "Done.", anchored: true });
  });

  test("a prompt merged into the running turn is part of its one answer", () => {
    const path = file([
      user("u1", 1000, "first", "p1"),
      reply("a1", 2000, "Part one."),
      {
        type: "attachment",
        uuid: "q1",
        parentUuid: "a1",
        timestamp: iso(2500),
        attachment: { type: "queued_command", prompt: "second" },
      },
      reply("a2", 3000, "Part two."),
      { type: "system", subtype: "turn_duration", uuid: "d1", timestamp: iso(3100) },
    ]);
    const turn = readTurn(path, 1000, undefined, null, "first");
    expect(turn?.text).toBe("Part two.");
    expect(turn?.messages.map((m) => m.raw)).toEqual(["Part one.", "Part two."]);
    expect(turn?.interrupted).toBe(false);
  });

  test("the turn before a prompt whose entry isn't written yet is not its turn", () => {
    const path = file([user("u1", 1000, "first", "p1"), reply("a1", 2000, "Done."), marker("m1", 3000)]);
    const turn = readTurn(path, 4000, undefined, null, "second");
    expect(turn).toMatchObject({ interrupted: false, text: "", anchored: false });
  });

  test("a later prompt cuts the turn off at its start", () => {
    const path = file([
      user("u1", 1000, "first", "p1"),
      reply("a1", 2000, "One."),
      user("u2", 3000, "second", "p2"),
      reply("a2", 4000, "Two."),
    ]);
    expect(readTurn(path, 1000, 2500, null, "first")?.text).toBe("One.");
    expect(readTurn(path, 3000, undefined, null, "second")?.text).toBe("Two.");
  });

  test("a prompt queued during streaming with the same words reads its own turn", () => {
    const path = file([
      user("u1", 1000, "continue", "p1"),
      reply("a1", 2000, "Old answer."),
      reply("a1b", 3000, "Still old."),
      user("u2", 3500, "continue", "p2"),
      reply("a2", 4000, "New answer."),
    ]);
    expect(readTurn(path, 2500, undefined, null, "continue")).toMatchObject({
      text: "New answer.",
      anchored: true,
    });
  });

  test("after Esc a queued prompt reads finished, not the stopped turn", () => {
    const path = file([
      user("u1", 1000, "go", "p1"),
      reply("a1", 2000, "Partial."),
      marker("m1", 2800),
      user("u2", 3000, "go", "p2"),
      reply("a2", 4000, "Full."),
    ]);
    expect(readTurn(path, 2500, undefined, null, "go")).toMatchObject({ interrupted: false, text: "Full." });
  });

  test("a queued prompt whose entry isn't written yet doesn't get the running turn's answer", () => {
    const path = file([user("u1", 1000, "yes", "p1"), reply("a1", 2000, "Earlier answer.")]);
    expect(readTurn(path, 2500, undefined, null, "yes")).toMatchObject({ text: "", anchored: false });
  });
});
