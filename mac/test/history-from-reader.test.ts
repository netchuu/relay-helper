import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Turn } from "../../protocol/index.ts";
import { openDb } from "../src/daemon/db.ts";
import { turnFromTranscript } from "../src/daemon/render.ts";
import { timelineFields } from "../src/daemon/steps.ts";
import {
  recentTurns,
  startlessRows,
  transcriptTurns,
  withoutRecordedCopies,
} from "../src/daemon/transcript.ts";

const dir = join(import.meta.dir, "fixtures");
const CWD = "/Users/me/Projects/scratch";
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function scratch(lines: string[], partial = ""): string {
  const d = mkdtempSync(join(tmpdir(), "relay-history-"));
  dirs.push(d);
  const path = join(d, "t.jsonl");
  writeFileSync(path, lines.map((l) => `${l}\n`).join("") + partial);
  return path;
}

const lines = (file: string) => readFileSync(file, "utf8").trimEnd().split("\n");
const isEnd = (l: string) => /"subtype":"(turn_duration|stop_hook_summary)"/.test(l);

const whole = [
  ["turns", "plain-turn"],
  ["turns", "merged-queued"],
  ["turns", "later-run-queued"],
  ["turns", "esc-queued-prompts"],
  ["transcripts", "queued-pair"],
  ["transcripts", "stop"],
  ["transcripts", "subagent"],
  ["transcripts", "image"],
].map(([folder, name]) => ({ name: name as string, file: join(dir, folder as string, `${name}.jsonl`) }));

describe("the same transcript gives the same turn live, finished and in history", () => {
  for (const { name, file } of whole) {
    test(name, () => {
      const all = lines(file);
      const history = transcriptTurns("s", file, { limit: 50, previewChars: 600, working: false, cwd: CWD });
      const newest = history[0];
      expect(newest).toBeDefined();
      const startedAt = newest?.startedAt ?? null;

      const finished = turnFromTranscript(file, startedAt, CWD);
      expect(finished).not.toBeNull();
      expect(timelineFields(finished?.steps ?? [], finished?.thoughts ?? [])).toEqual({
        ...(newest?.steps ? { steps: newest.steps } : {}),
        ...(newest?.stepsMore ? { stepsMore: newest.stepsMore } : {}),
        ...(newest?.thoughts ? { thoughts: newest.thoughts } : {}),
      });
      expect(finished?.stats.toolCalls).toBe(newest?.stats.toolCalls ?? 0);
      expect(finished?.stats.filesEdited).toEqual(newest?.stats.filesEdited ?? []);

      // Live: the file stops before the turn's end entry, with the next line half written. A subagent's steps
      // come from files beside the transcript, so a copy of it can't show them.
      if (name === "subagent") return;
      const lastEnd = all.findLastIndex(isEnd);
      const cut = lastEnd < 0 ? all.length : lastEnd;
      const live = turnFromTranscript(
        scratch(all.slice(0, cut), (all[cut] ?? "").slice(0, 30)),
        startedAt,
        CWD,
      );
      expect(live?.steps).toEqual(finished?.steps ?? []);
      expect(live?.messages.map((m) => m.raw)).toEqual(finished?.messages.map((m) => m.raw) ?? []);
      expect(live?.stats.toolCalls).toBe(finished?.stats.toolCalls ?? 0);
    });
  }
});

describe("history takes its turns from the reader", () => {
  test("each turn holds its own lines, so a queued prompt that runs later is a turn of its own", () => {
    const turns = recentTurns(join(dir, "turns", "later-run-queued.jsonl"));
    expect(turns).toHaveLength(2);
    expect(turns[1]?.entries.some((e) => e.type === "assistant")).toBe(true);
    const history = transcriptTurns("s", join(dir, "turns", "later-run-queued.jsonl"), {
      limit: 10,
      previewChars: 600,
      working: false,
    });
    expect(history.map((t) => t.prompt)).toEqual(["now say queued-two", turns[0]?.prompt ?? null]);
  });

  test("a turn Relay recorded under its prompt id is left out of the transcript's copy", () => {
    const file = join(dir, "turns", "later-run-queued.jsonl");
    const [first, second] = recentTurns(file);
    const history = transcriptTurns("s", file, {
      limit: 10,
      previewChars: 600,
      working: false,
      recorded: new Set([second?.promptId ?? ""]),
    });
    expect(history.map((t) => t.prompt)).toEqual([first?.prompt ?? null]);
  });

  test("a transcript before promptId existed still shows every prompt", () => {
    const history = transcriptTurns("s", join(dir, "transcripts", "queued-pair.jsonl"), {
      limit: 10,
      previewChars: 600,
      working: false,
    });
    expect(history).toHaveLength(2);
  });

  test("lines appended to a running turn are part of the same turn", () => {
    const all = lines(join(dir, "turns", "plain-turn.jsonl"));
    const path = scratch(all.slice(0, 2));
    const before = recentTurns(path);
    appendFileSync(path, `${all.slice(2).join("\n")}\n`);
    expect(recentTurns(path)).toHaveLength(before.length);
  });
});

describe("a Stop with no open turn", () => {
  test("a turn on the last typed prompt keeps its steps and messages", () => {
    const all = lines(join(dir, "turns", "plain-turn.jsonl"));
    const cut = all.findLastIndex(isEnd);
    const file = scratch(all.slice(0, cut));
    const closed = turnFromTranscript(join(dir, "turns", "plain-turn.jsonl"), null, CWD, false);
    const turn = turnFromTranscript(file, null, CWD, false);
    expect(turn?.stats.toolCalls).toBeGreaterThan(0);
    expect(turn?.steps).toEqual(closed?.steps ?? []);
    expect(turn?.messages.length).toBeGreaterThan(0);
  });
});

describe("startless rows recorded before prompt ids", () => {
  test("only rows with no prompt id match a transcript copy by answer", () => {
    const db = openDb(":memory:");
    const row = (id: string) =>
      db
        .query(
          "INSERT INTO turns (id, session_id, started_at, ended_at, summary) VALUES (?, 's', NULL, 100000, 'Done.')",
        )
        .run(id);
    row("old");
    row("new");
    db.query("INSERT INTO turn_prompt_ids (turn_id, session_id, prompt_id) VALUES ('new', 's', 'p1')").run();
    const left = startlessRows(db, "s");
    expect(left).toHaveLength(1);
    const copy = { summary: "Done.", endedAt: 99_600 } as Turn;
    expect(withoutRecordedCopies([copy], left)).toEqual([]);
    expect(withoutRecordedCopies([copy], startlessRows(openDb(":memory:"), "s"))).toEqual([copy]);
  });
});
