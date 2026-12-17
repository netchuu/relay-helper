// History further back than the part of a long transcript the helper keeps read.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { transcriptReadStats, transcriptTurns, transcriptTurnText } from "../src/daemon/transcript.ts";

const MB = 1024 * 1024;
const dir = mkdtempSync(join(tmpdir(), "relay-older-turns-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let clock = Date.parse("2026-01-01T00:00:00Z");
function line(entry: Record<string, unknown>) {
  clock += 1000;
  return JSON.stringify({ timestamp: new Date(clock).toISOString(), ...entry });
}

/** A turn whose work takes `size` bytes between the prompt and the answer. */
function turn(n: number, size: number): string[] {
  const text = (value: string) => ({ role: "assistant", content: [{ type: "text", text: value }] });
  return [
    line({
      type: "user",
      uuid: `u${n}`,
      promptId: `p${n}`,
      message: { role: "user", content: `prompt ${n}` },
    }),
    ...Array.from({ length: Math.ceil(size / (64 * 1024)) }, () =>
      line({ type: "assistant", isSidechain: true, message: text("x".repeat(64 * 1024)) }),
    ),
    line({ type: "assistant", uuid: `a${n}`, message: text(`answer ${n}`) }),
  ];
}

function transcript(name: string, sizes: number[]): string {
  const path = join(dir, `${name}.jsonl`);
  writeFileSync(path, `${sizes.flatMap((size, n) => turn(n, size)).join("\n")}\n`);
  return path;
}

const page = (path: string, before?: number, limit = 4) =>
  transcriptTurns("s", path, { limit, previewChars: 600, working: false, before });

/** Pages back as the phone does, from the newest page to the empty one. */
function all(path: string, limit = 4) {
  const turns = page(path, undefined, limit);
  for (;;) {
    const more = page(path, turns.at(-1)?.startedAt as number, limit);
    if (!more.length) return turns;
    turns.push(...more);
  }
}

const expected = (count: number) =>
  Array.from({ length: count }, (_, i) => [`prompt ${count - 1 - i}`, `answer ${count - 1 - i}`]);

describe("history older than the tail", () => {
  test("pages list every turn once, with its own answer", () => {
    const path = transcript("many", Array<number>(24).fill(0.9 * MB));
    expect(all(path).map((t) => [t.prompt, t.summary])).toEqual(expected(24));
  });

  test("a turn longer than what is read at a time comes whole", () => {
    const path = transcript("long", [0, 14 * MB, 0, 7 * MB]);
    expect(all(path, 1).map((t) => [t.prompt, t.summary])).toEqual(expected(4));
  });

  test("a page stops reading once it is full", () => {
    const path = transcript("big", Array<number>(48).fill(0.9 * MB));
    const newest = page(path);
    const read = transcriptReadStats.bytes;
    expect(page(path, newest.at(-1)?.startedAt as number)).toHaveLength(4);
    expect(transcriptReadStats.bytes - read).toBeLessThan(statSync(path).size / 3);
  });

  test("an old turn's whole answer can be asked for", () => {
    const path = transcript("full", [0, 7 * MB, 0]);
    page(path);
    expect(transcriptTurnText(path, "u0")).toBe("answer 0");
  });
});
