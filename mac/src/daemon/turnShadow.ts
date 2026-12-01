import { log } from "../log.ts";
import type { DB } from "./db.ts";
import { redact } from "./redact.ts";
import { type ReaderTurn, TurnReader } from "./turnReader.ts";

export interface TurnRow {
  id: string;
  prompt: string | null;
  started_at: number | null;
  ended_at: number | null;
  failed: number;
  stopped: number;
}

export interface HookNote {
  event: string;
  promptId: string | null;
  at: number;
}

export interface Disagreement {
  kind: string;
  /** What makes the same disagreement the same one, so it is logged once. */
  key: string;
  detail: Record<string, unknown>;
}

interface Window {
  /** Only turns that started after this are compared: the reader also sees history from before the helper looked. */
  since: number;
  now: number;
  /** A turn is given this long to reach the database before the two are compared. */
  graceMs: number;
}

const norm = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
const normRedacted = (s: string) => norm(redact(s));

function sameText(a: string, b: string): boolean {
  if (!a || !b) return false;
  return a === b || a.startsWith(b) || b.startsWith(a);
}

function rowFor(turn: ReaderTurn, rows: TurnRow[], used: Set<string>): TurnRow | undefined {
  const texts = [turn.prompt, ...turn.merged].map(normRedacted);
  return rows.find(
    (r) =>
      !used.has(r.id) &&
      r.started_at !== null &&
      Math.abs(r.started_at - turn.startedAt) < 60_000 &&
      texts.some((t) => sameText(t, norm(r.prompt))),
  );
}

/** Where the reader's turns and the database's rows differ. Only reads. */
export function compareTurns(
  turns: ReaderTurn[],
  rows: TurnRow[],
  hooks: HookNote[],
  w: Window,
): Disagreement[] {
  const out: Disagreement[] = [];
  const used = new Set<string>();
  const ripe = (at: number) => at <= w.now - w.graceMs;
  for (const t of turns) {
    if (t.startedAt < w.since || !ripe(t.startedAt)) continue;
    const row = rowFor(t, rows, used);
    const base = { promptId: t.promptId, turnKind: t.kind, origin: t.turnOrigin, source: t.promptSource };
    if (!row) {
      out.push({ kind: "turn-not-in-db", key: `miss:${t.promptId}`, detail: base });
      continue;
    }
    used.add(row.id);
    for (const m of t.merged) {
      const merged = rows.find(
        (r) => !used.has(r.id) && r.started_at !== null && sameText(normRedacted(m), norm(r.prompt)),
      );
      if (merged) used.add(merged.id);
    }
    if (t.end && t.endedAt !== null && ripe(t.endedAt) && row.ended_at === null)
      out.push({
        kind: "end-not-in-db",
        key: `end:${t.promptId}`,
        detail: { ...base, end: t.end, row: row.id },
      });
    if (!t.end && row.ended_at !== null && ripe(row.ended_at))
      out.push({
        kind: "open-in-transcript",
        key: `open:${t.promptId}:${row.ended_at}`,
        detail: { ...base, row: row.id },
      });
    if (t.end && row.ended_at !== null) {
      if ((t.end === "failed") !== (row.failed === 1))
        out.push({
          kind: "failed-differs",
          key: `failed:${t.promptId}`,
          detail: { ...base, end: t.end, failure: t.failure, rowFailed: row.failed, row: row.id },
        });
      if ((t.end === "stopped") !== (row.stopped === 1))
        out.push({
          kind: "stopped-differs",
          key: `stopped:${t.promptId}`,
          detail: { ...base, end: t.end, rowStopped: row.stopped, row: row.id },
        });
    }
  }
  const first = turns.find((t) => t.startedAt >= w.since)?.startedAt ?? Number.POSITIVE_INFINITY;
  for (const r of rows) {
    if (used.has(r.id) || r.started_at === null || r.started_at < w.since || !ripe(r.started_at)) continue;
    if (r.started_at < first - 60_000) continue;
    out.push({ kind: "row-not-in-transcript", key: `row:${r.id}`, detail: { row: r.id } });
  }
  for (const h of hooks) {
    if ((h.event !== "Stop" && h.event !== "StopFailure") || !ripe(h.at)) continue;
    if (!h.promptId) {
      out.push({
        kind: "stop-without-prompt-id",
        key: `noid:${h.event}:${h.at}`,
        detail: { event: h.event },
      });
      continue;
    }
    const t = turns.find((x) => x.promptId === h.promptId);
    if (!t)
      out.push({
        kind: "stop-prompt-unknown",
        key: `stop:${h.promptId}`,
        detail: { event: h.event, promptId: h.promptId },
      });
    else if (!t.end)
      out.push({
        kind: "stop-turn-open",
        key: `stopopen:${h.promptId}`,
        detail: { event: h.event, promptId: h.promptId },
      });
  }
  return out;
}

interface Watched {
  reader: TurnReader;
  path: string;
  since: number;
  hooks: HookNote[];
  logged: Set<string>;
}

const HOOKS_KEPT = 50;

/**
 * Shadow mode: follows each session's transcript with the turn reader and logs where its turns differ from the
 * rows the hooks wrote. It changes nothing a user sees.
 */
export class TurnShadow {
  private readonly watched = new Map<string, Watched>();
  /** Tests shorten both. */
  graceMs = 3000;
  compareDelayMs = 4000;
  now: () => number = Date.now;

  constructor(private readonly db: DB) {}

  /** A hook arrived: reads the new transcript lines and notes the hook's prompt_id. */
  onHook(sessionId: string, event: string, transcript: string | null, promptId: string | null): void {
    try {
      if (!transcript) return;
      let w = this.watched.get(sessionId);
      if (!w || w.path !== transcript) {
        w = {
          reader: new TurnReader(),
          path: transcript,
          since: this.now() - 60_000,
          hooks: [],
          logged: new Set(),
        };
        this.watched.set(sessionId, w);
      }
      w.reader.read(transcript);
      if (event === "UserPromptSubmit" || event === "Stop" || event === "StopFailure") {
        w.hooks.push({ event, promptId, at: this.now() });
        if (w.hooks.length > HOOKS_KEPT) w.hooks.shift();
      }
      if (event === "StopFailure")
        log.info("turn shadow: StopFailure hook", { sessionId, hasPromptId: promptId !== null });
      if (event === "Stop" || event === "StopFailure") {
        const timer = setTimeout(() => this.compare(sessionId), this.compareDelayMs);
        timer.unref?.();
      }
    } catch (err) {
      log.debug("turn shadow: read failed", { sessionId, error: String(err) });
    }
  }

  /** Reads again, compares with the database and logs each disagreement once. Returns the new ones. */
  compare(sessionId: string): Disagreement[] {
    const w = this.watched.get(sessionId);
    if (!w) return [];
    try {
      w.reader.read(w.path);
      if (w.reader.support === "unsupported") {
        if (!w.logged.has("unsupported")) log.info("turn shadow: transcript has no promptId", { sessionId });
        w.logged.add("unsupported");
        return [];
      }
      const rows = this.db
        .query<TurnRow, [string]>(
          "SELECT id, prompt, started_at, ended_at, failed, stopped FROM turns WHERE session_id = ? ORDER BY started_at",
        )
        .all(sessionId);
      const found = compareTurns(w.reader.turns, rows, w.hooks, {
        since: w.since,
        now: this.now(),
        graceMs: this.graceMs,
      });
      const fresh = found.filter((d) => !w.logged.has(d.key));
      for (const d of fresh) {
        w.logged.add(d.key);
        log.warn("turn shadow: disagreement", {
          sessionId,
          support: w.reader.support,
          kind: d.kind,
          ...d.detail,
        });
      }
      return fresh;
    } catch (err) {
      log.debug("turn shadow: compare failed", { sessionId, error: String(err) });
      return [];
    }
  }

  watching(sessionId: string): boolean {
    return this.watched.has(sessionId);
  }

  forget(sessionId: string): void {
    this.watched.delete(sessionId);
  }
}
