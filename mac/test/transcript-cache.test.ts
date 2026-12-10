import { afterEach, expect, test } from "bun:test";
import { appendFileSync, copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { transcriptReadStats, transcriptTurns } from "../src/daemon/transcript.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), "relay-transcript-cache-"));
  dirs.push(d);
  return d;
};

const at = (n: number) => new Date(Date.UTC(2026, 10, 9, 10, 0, 0) + n * 1000).toISOString();
const exchange = (n: number, word = "answer", pad = 0) =>
  `${[
    JSON.stringify({
      type: "user",
      uuid: `u${n}`,
      promptId: `p${n}`,
      timestamp: at(n * 2),
      message: { role: "user", content: `question ${n}` },
    }),
    JSON.stringify({
      type: "assistant",
      uuid: `a${n}`,
      parentUuid: `u${n}`,
      promptId: `p${n}`,
      timestamp: at(n * 2 + 1),
      message: { role: "assistant", content: [{ type: "text", text: `${word} ${n} ${"x".repeat(pad)}` }] },
    }),
  ].join("\n")}\n`;

const page = (path: string, limit = 5) =>
  transcriptTurns("s", path, { limit, previewChars: 200, working: false });
const summaries = (path: string, limit = 5) => page(path, limit).map((t) => t.summary.split(" x")[0]);

test("a second page of an unchanged transcript does not read the file", () => {
  const path = join(scratch(), "a.jsonl");
  writeFileSync(path, Array.from({ length: 20 }, (_, i) => exchange(i)).join(""));
  const first = summaries(path);
  const before = transcriptReadStats.bytes;
  expect(summaries(path)).toEqual(first);
  expect(transcriptReadStats.bytes).toBe(before);
});

test("an appended transcript reads only the new bytes", () => {
  const path = join(scratch(), "a.jsonl");
  writeFileSync(path, Array.from({ length: 20 }, (_, i) => exchange(i)).join(""));
  summaries(path);
  const more = exchange(20);
  appendFileSync(path, more);
  const before = transcriptReadStats.bytes;
  expect(summaries(path)[0]).toBe("answer 20");
  const read = transcriptReadStats.bytes - before;
  expect(read).toBeGreaterThanOrEqual(Buffer.byteLength(more));
  expect(read).toBeLessThanOrEqual(Buffer.byteLength(more) + 256);
});

test("a line still being written is read once it is complete", () => {
  const path = join(scratch(), "a.jsonl");
  writeFileSync(path, exchange(0));
  summaries(path);
  const next = exchange(1);
  const cut = next.length - 20;
  appendFileSync(path, next.slice(0, cut));
  expect(summaries(path)).toEqual(["answer 0"]);
  appendFileSync(path, next.slice(cut));
  expect(summaries(path)).toEqual(["answer 1", "answer 0"]);
});

test("a truncated or rewritten transcript is parsed again from scratch", () => {
  const path = join(scratch(), "a.jsonl");
  writeFileSync(path, Array.from({ length: 10 }, (_, i) => exchange(i)).join(""));
  summaries(path);
  writeFileSync(path, exchange(0, "short"));
  expect(summaries(path)).toEqual(["short 0"]);
  // Rewritten to a longer file whose earlier bytes differ.
  writeFileSync(path, Array.from({ length: 30 }, (_, i) => exchange(i, "again")).join(""));
  expect(summaries(path, 2)).toEqual(["again 29", "again 28"]);
  writeFileSync(path, Array.from({ length: 31 }, (_, i) => exchange(i, "other")).join(""));
  expect(summaries(path, 2)).toEqual(["other 30", "other 29"]);
});

test("a page from a 6 MB transcript is faster once the transcript is held", () => {
  const path = join(scratch(), "big.jsonl");
  const rows = Array.from({ length: 2900 }, (_, i) => exchange(i, "big", 2000)).join("");
  writeFileSync(path, rows);
  const t0 = performance.now();
  const first = summaries(path);
  const cold = performance.now() - t0;
  const t1 = performance.now();
  const second = summaries(path);
  const warm = performance.now() - t1;
  console.log(`6 MB page: ${cold.toFixed(1)} ms read from the file, ${warm.toFixed(1)} ms held`);
  expect(second).toEqual(first);
  expect(warm).toBeLessThan(cold);
});

const all = (path: string) => page(path, 100000).map((t) => t.summary.split(" x")[0]);
const copyOf = (path: string) => {
  const other = join(scratch(), "copy.jsonl");
  copyFileSync(path, other);
  return other;
};

test("a small transcript that grows past the window answers like a fresh read", () => {
  const path = join(scratch(), "a.jsonl");
  writeFileSync(path, Array.from({ length: 20 }, (_, i) => exchange(i, "answer", 10000)).join(""));
  all(path);
  appendFileSync(path, Array.from({ length: 1200 }, (_, i) => exchange(20 + i, "answer", 10000)).join(""));
  const cached = all(path);
  expect(cached).toEqual(all(copyOf(path)));
  expect(cached.length).toBeLessThan(1000);
});

test("a tail-read transcript that keeps growing answers like a fresh read", () => {
  const path = join(scratch(), "a.jsonl");
  writeFileSync(path, Array.from({ length: 800 }, (_, i) => exchange(i, "answer", 10000)).join(""));
  all(path);
  appendFileSync(path, Array.from({ length: 150 }, (_, i) => exchange(800 + i, "answer", 10000)).join(""));
  const cached = all(path);
  expect(cached).toEqual(all(copyOf(path)));
  appendFileSync(path, exchange(950, "answer", 10000));
  expect(all(path)).toEqual(all(copyOf(path)));
});
