import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatFolders, transcriptPathFor, transcriptTurns } from "../src/daemon/transcript.ts";

const SID = "0b8c2f4e-5a6d-4c1e-9f3a-7d2e1b4c6a80";
let root: string;
let oldHome: string | undefined;
let oldConfig: string | undefined;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "relay-transcript-loc-")));
  oldHome = process.env.HOME;
  oldConfig = process.env.CLAUDE_CONFIG_DIR;
  process.env.HOME = join(root, "home");
  delete process.env.CLAUDE_CONFIG_DIR;
});

afterEach(() => {
  process.env.HOME = oldHome;
  if (oldConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = oldConfig;
  rmSync(root, { recursive: true, force: true });
});

function transcriptIn(configDir: string, body = ""): string {
  const dir = join(configDir, "projects", "-work-app");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${SID}.jsonl`);
  writeFileSync(path, body);
  return path;
}

test("the path the hook gave is used wherever the config directory is", () => {
  const path = transcriptIn(join(root, "elsewhere", "claude-config"));
  expect(transcriptPathFor({ transcript: path })).toBe(path);
});

test("a session without a hook path has no transcript, even when ~/.claude has a file for it", () => {
  transcriptIn(join(root, "home", ".claude"));
  expect(transcriptPathFor({ transcript: null })).toBeNull();
});

test("a path that is not a transcript file in a projects folder is refused", () => {
  const other = join(root, "notes.jsonl");
  writeFileSync(other, "");
  const text = join(root, "projects", "x", "a.txt");
  mkdirSync(join(root, "projects", "x"), { recursive: true });
  writeFileSync(text, "");
  expect(transcriptPathFor({ transcript: other })).toBeNull();
  expect(transcriptPathFor({ transcript: text })).toBeNull();
  expect(transcriptPathFor({ transcript: join(root, "projects", "x", "missing.jsonl") })).toBeNull();
});

test("a link into a projects folder resolves to its target, so it can't point outside", () => {
  const outside = join(root, "secret.jsonl");
  writeFileSync(outside, "");
  const dir = join(root, "projects", "x");
  mkdirSync(dir, { recursive: true });
  symlinkSync(outside, join(dir, "link.jsonl"));
  expect(transcriptPathFor({ transcript: join(dir, "link.jsonl") })).toBeNull();
});

test("a projects folder that is a link to a folder with another name still works", () => {
  const config = join(root, "config");
  const target = join(root, "Data", "cc-projects", "-work");
  mkdirSync(target, { recursive: true });
  mkdirSync(config, { recursive: true });
  symlinkSync(join(root, "Data", "cc-projects"), join(config, "projects"));
  writeFileSync(join(target, `${SID}.jsonl`), "");
  const found = transcriptPathFor({ transcript: join(config, "projects", "-work", `${SID}.jsonl`) });
  expect(found).toBe(join(target, `${SID}.jsonl`));
});

test("a 10 MB transcript under CLAUDE_CONFIG_DIR gives its recent turns", () => {
  const config = join(root, "config");
  process.env.CLAUDE_CONFIG_DIR = config;
  const entry = (type: string, uuid: string, at: number, content: unknown) =>
    `${JSON.stringify({ type, uuid, timestamp: new Date(at).toISOString(), message: { content } })}\n`;
  const filler = entry("user", "pad", 1_000, "x".repeat(10_000)).repeat(1_100);
  const start = Date.parse("2026-12-01T10:00:00Z");
  const body =
    filler +
    entry("user", "u1", start, "last question") +
    entry("assistant", "a1", start + 1_000, [{ type: "text", text: "last answer" }]);
  const path = transcriptIn(config, body);
  expect(body.length).toBeGreaterThan(10 * 1024 * 1024);
  expect(chatFolders("/work/app")).toEqual([join(config, "projects", "-work-app")]);
  const found = transcriptPathFor({ transcript: path });
  expect(found).toBe(path);
  const turns = transcriptTurns("s1", found as string, { limit: 1, previewChars: 600, working: false });
  expect(turns.map((t) => [t.prompt, t.summary])).toEqual([["last question", "last answer"]]);
});
