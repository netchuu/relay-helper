import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/daemon/db.ts";
import { TurnReader } from "../src/daemon/turnReader.ts";
import { compareTurns, type HookNote, type TurnRow, TurnShadow } from "../src/daemon/turnShadow.ts";

const fixture = (name: string) => join(import.meta.dir, "fixtures", "turns", `${name}.jsonl`);
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function turnsOf(name: string) {
  const r = new TurnReader();
  r.read(fixture(name));
  return r.turns;
}

const row = (over: Partial<TurnRow> & { id: string }): TurnRow => ({
  prompt: null,
  started_at: null,
  ended_at: null,
  failed: 0,
  stopped: 0,
  ...over,
});

function window(turns: { endedAt: number | null }[]) {
  const last = Math.max(...turns.map((t) => t.endedAt ?? 0));
  return { since: 0, now: last + 60_000, graceMs: 3000 };
}

test("matching rows give no disagreement, and merged prompts need no row of their own", () => {
  const turns = turnsOf("merged-queued");
  const t = turns[0];
  if (!t) throw new Error("no turn");
  const rows = [
    row({ id: "a", prompt: t.prompt, started_at: t.startedAt + 500, ended_at: t.endedAt }),
    row({ id: "b", prompt: "say second", started_at: t.startedAt + 6000, ended_at: t.endedAt }),
    row({ id: "c", prompt: "say third", started_at: t.startedAt + 7000, ended_at: t.endedAt }),
  ];
  expect(compareTurns(turns, rows, [], window(turns))).toEqual([]);
});

test("a turn the database lacks, and a row the transcript lacks", () => {
  const turns = turnsOf("plain-turn");
  const t = turns[0];
  if (!t) throw new Error("no turn");
  const ghost = row({
    id: "ghost",
    prompt: "never typed",
    started_at: t.startedAt + 100,
    ended_at: t.endedAt,
  });
  const found = compareTurns(turns, [ghost], [], window(turns)).map((d) => d.kind);
  expect(found).toEqual(["turn-not-in-db", "row-not-in-transcript"]);
});

test("an ended turn whose row is still open, once the grace has passed", () => {
  const turns = turnsOf("plain-turn");
  const t = turns[0];
  if (!t) throw new Error("no turn");
  const open = row({ id: "r", prompt: t.prompt, started_at: t.startedAt, ended_at: null });
  expect(compareTurns(turns, [open], [], window(turns)).map((d) => d.kind)).toEqual(["end-not-in-db"]);
  const soon = { since: 0, now: (t.endedAt ?? 0) + 1000, graceMs: 3000 };
  expect(compareTurns(turns, [open], [], soon)).toEqual([]);
});

test("a stop and a failure that differ from the transcript", () => {
  const stopped = turnsOf("esc-putback");
  const s = stopped[0];
  if (!s) throw new Error("no turn");
  const asFinished = row({
    id: "s",
    prompt: s.prompt,
    started_at: s.startedAt,
    ended_at: s.endedAt,
    stopped: 0,
  });
  expect(compareTurns(stopped, [asFinished], [], window(stopped)).map((d) => d.kind)).toEqual([
    "stopped-differs",
  ]);
  const full = turnsOf("context-full");
  const f = full[0];
  if (!f) throw new Error("no turn");
  const ok = row({ id: "f", prompt: f.prompt, started_at: f.startedAt, ended_at: f.endedAt, failed: 0 });
  expect(compareTurns(full, [ok], [], window(full)).map((d) => d.kind)).toEqual(["failed-differs"]);
});

test("a Stop hook is checked against the turn it names, and a missing prompt_id is noted", () => {
  const turns = turnsOf("later-run-queued");
  const [a, b] = turns;
  if (!a || !b) throw new Error("no turns");
  const rows = [
    row({ id: "a", prompt: a.prompt, started_at: a.startedAt, ended_at: a.endedAt }),
    row({ id: "b", prompt: b.prompt, started_at: b.startedAt, ended_at: b.endedAt }),
  ];
  const at = (b.endedAt ?? 0) + 1;
  const hooks: HookNote[] = [
    { event: "Stop", promptId: a.promptId, at },
    { event: "Stop", promptId: b.promptId, at },
    { event: "Stop", promptId: "unknown-id", at },
    { event: "StopFailure", promptId: null, at },
  ];
  const found = compareTurns(turns, rows, hooks, window(turns));
  expect(found.map((d) => d.kind)).toEqual(["stop-prompt-unknown", "stop-without-prompt-id"]);
});

test("the shadow logs a disagreement once and says nothing for a transcript without promptId", () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-shadow-"));
  dirs.push(dir);
  const db = openDb(join(dir, "relay.db"));
  const shadow = new TurnShadow(db);
  const first = turnsOf("plain-turn")[0];
  if (!first) throw new Error("no turn");
  shadow.compareDelayMs = 60_000;
  shadow.now = () => first.startedAt;
  shadow.onHook("s1", "UserPromptSubmit", fixture("plain-turn"), first.promptId);
  shadow.now = () => (first.endedAt ?? 0) + 60_000;
  expect(shadow.compare("s1").map((d) => d.kind)).toEqual(["turn-not-in-db"]);
  shadow.onHook("s1", "Stop", fixture("plain-turn"), first.promptId);
  db.query("INSERT INTO turns (id, session_id, prompt, started_at) VALUES ('t1', 's1', ?, ?)").run(
    first.prompt,
    first.startedAt,
  );
  expect(shadow.compare("s1").map((d) => d.kind)).toEqual(["end-not-in-db"]);
  expect(shadow.compare("s1")).toEqual([]);

  shadow.onHook("old", "Stop", join(import.meta.dir, "fixtures", "transcripts", "queued-pair.jsonl"), null);
  expect(shadow.compare("old")).toEqual([]);
  db.close();
});

test("a forgotten session keeps no reader, and the registry forgets a session it ends", () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-shadow-"));
  dirs.push(dir);
  const db = openDb(join(dir, "relay.db"));
  const shadow = new TurnShadow(db);
  shadow.compareDelayMs = 60_000;
  shadow.onHook("s1", "UserPromptSubmit", fixture("plain-turn"), null);
  expect(shadow.watching("s1")).toBe(true);
  shadow.forget("s1");
  expect(shadow.watching("s1")).toBe(false);
  expect(shadow.compare("s1")).toEqual([]);
  db.close();
});

test("a prompt with a secret matches its redacted row", () => {
  const reader = new TurnReader();
  reader.feed(
    JSON.stringify({
      type: "user",
      uuid: "u1",
      promptId: "p1",
      timestamp: "2026-01-01T00:00:00Z",
      message: { content: "use key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 please" },
    }),
  );
  const t = reader.turns[0];
  if (!t) throw new Error("no turn");
  const rows = [row({ id: "a", prompt: "use key [redacted:anthropic-key] please", started_at: t.startedAt })];
  const w = { since: 0, now: t.startedAt + 60_000, graceMs: 3000 };
  expect(compareTurns(reader.turns, rows, [], w).map((d) => d.kind)).toEqual([]);
});
