import { closeSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { Turn, TurnStats, TurnStep } from "../../../protocol/index.ts";
import { textOf } from "./agents.ts";
import type { DB } from "./db.ts";
import { PHONE_PREFIX, splitAttachmentPaths } from "./inject.ts";
import { finishedMessages, messageFrom, type RawMessage, turnMessageFields } from "./messages.ts";
import { redact } from "./redact.ts";
import { compact, withoutIdeContext } from "./render.ts";
import { TranscriptSteps, timelineFields } from "./steps.ts";
import { cleanText, isCommandEntry } from "./timeline.ts";
import { type ReaderTurn, type TranscriptLine, TurnReader } from "./turnReader.ts";
import { isContextFullError } from "./usage.ts";

/** Past turns read (redacted, read-only) from Claude Code's transcript, for sessions Relay didn't record. */

// Read per call: Bun's homedir() ignores a HOME set after start, which tests rely on.
const projectsDir = () =>
  join(process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME || homedir(), ".claude"), "projects");
/** Large transcripts are read from the end: the recent turns are what the phone shows. */
const TAIL_BYTES = 6 * 1024 * 1024;
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

export const TRANSCRIPT_TURN_PREFIX = "tx:";

/** The folders under ~/.claude/projects where Claude Code keeps the chats started in `cwd`. */
export function chatFolders(cwd: string): string[] {
  const names = new Set([cwd.replace(/[^A-Za-z0-9-]/g, "-")]);
  try {
    names.add(realpathSync(cwd).replace(/[^A-Za-z0-9-]/g, "-"));
  } catch {
    // A folder that is gone has only its own name.
  }
  return [...names].map((n) => join(projectsDir(), n));
}

/** The session's transcript as the hook gave it: a .jsonl file in a `projects/<folder>/` directory, wherever the config directory is. */
export function transcriptPathFor(session: { transcript: string | null }): string | null {
  if (!session.transcript) return null;
  try {
    const projects = dirname(dirname(session.transcript));
    if (basename(projects) !== "projects") return null;
    const real = realpathSync(session.transcript);
    if (real.startsWith(`${realpathSync(projects)}/`) && real.endsWith(".jsonl") && statSync(real).isFile())
      return real;
  } catch {
    // Missing: no transcript.
  }
  return null;
}

const activityCache = new Map<string, { mtimeMs: number; size: number; at: number | null }>();

/** Newest entry timestamp in the transcript (epoch ms); file times are unreliable, Claude Code sometimes touches all. Cached by size and mtime. */
export function transcriptLastActivity(path: string): number | null {
  try {
    const st = statSync(path);
    const cached = activityCache.get(path);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.at;
    const length = Math.min(st.size, 64 * 1024);
    const buf = Buffer.alloc(length);
    const fd = openSync(path, "r");
    try {
      readSync(fd, buf, 0, length, st.size - length);
    } finally {
      closeSync(fd);
    }
    let at: number | null = null;
    for (const m of buf.toString("utf8").matchAll(/"timestamp":"([^"]+)"/g)) {
      const t = Date.parse(m[1] as string);
      if (Number.isFinite(t) && (at === null || t > at)) at = t;
    }
    activityCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, at });
    return at;
  } catch {
    return null;
  }
}

export interface Entry {
  type?: string;
  uuid?: string;
  timestamp?: string;
  isMeta?: boolean;
  isCompactSummary?: boolean;
  isSidechain?: boolean;
  message?: { content?: unknown };
}

interface Draft {
  uuid: string;
  promptId: string;
  prompt: string;
  startedAt: number;
  endedAt: number;
  text: string;
  toolCalls: number;
  files: Set<string>;
  /** The turn ended with Claude Code's interrupt marker (Esc, or a deny-and-interrupt). */
  stopped: boolean;
  steps: TranscriptSteps;
  /** Everything Claude wrote (live-messages); the last is the answer when it is `text`. */
  messages: RawMessage[];
}

/** A transcript line as an entry; null for a line that isn't JSON or parses to something else than an object (`null`, `42`, `[]`). */
function parseEntry(line: string): Entry | null {
  try {
    const value: unknown = JSON.parse(line);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Entry) : null;
  } catch {
    return null;
  }
}

/** The user entry Claude Code writes on interrupt ("[Request interrupted by user]", or "... for tool use"); no hook marks it. */
const INTERRUPT_MARKER = "[Request interrupted by user";

export function entryText(entry: Entry): string | null {
  const content = entry.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts = content.filter((b) => b?.type === "text").map((b) => String(b.text ?? ""));
    if (parts.length) return parts.join("\n");
  }
  return null;
}

/** A prompt for comparing with its transcript entry: without the phone's line and peer header, spaces collapsed. */
function comparable(text: string): string {
  return text
    .replace(/^\s*Another Claude session sent a message:\s*/, "")
    .replace(PHONE_PREFIX, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isInterruptMarker(entry: Entry): boolean {
  if (entry.type !== "user" || entry.isSidechain) return false;
  return entryText(entry)?.trim().startsWith(INTERRUPT_MARKER) ?? false;
}

/**
 * Which of `turns` (unanswered, oldest first) `answer` answers, by transcript order: the newest whose prompt stands before it.
 * Null: no prompt among them precedes it; undefined: no evidence yet, so the open turn keeps the answer.
 */
export function answerOwner(
  path: string,
  answer: string,
  turns: { id: string; prompt: string | null; startedAt: number }[],
): string | null | undefined {
  const wanted = answer.trim();
  const newest = turns.at(-1);
  if (!wanted || !newest?.prompt) return undefined;
  let entries: (Entry & { attachment?: { type?: string; prompt?: unknown } })[];
  try {
    entries = readTail(path)
      .split("\n")
      .flatMap((line) => {
        const entry = line ? parseEntry(line) : null;
        return entry ? [entry] : [];
      });
  } catch {
    return undefined;
  }
  const answerAt = entries.findLastIndex((entry) => {
    if (entry.type !== "assistant" || entry.isSidechain || !Array.isArray(entry.message?.content))
      return false;
    return (entry.message.content as { type?: string; text?: string }[]).some(
      (block) => block.type === "text" && block.text?.trim() === wanted,
    );
  });
  if (answerAt < 0) return undefined;
  // Only from the last prompt before the answer (or an earlier turn's end): old entries with the same words ("continue") must not match.
  let from = 0;
  for (let i = answerAt - 1; i >= 0; i--) {
    const entry = entries[i] as Entry & { subtype?: string };
    const closed =
      entry.type === "system" && (entry.subtype === "turn_duration" || entry.subtype === "stop_hook_summary");
    if (closed) from = i + 1;
    else if (promptText(entry) !== null) from = i;
    else continue;
    break;
  }
  // A prompt is its own user entry, or the queued command attached to the running turn.
  const written = (entry: (typeof entries)[number]): string | null => {
    const queued = entry.type === "attachment" && entry.attachment?.type === "queued_command";
    const text = queued ? entry.attachment?.prompt : promptText(entry);
    if (typeof text !== "string" || (queued && isSystemMessage(text.trim()))) return null;
    return sameWords(redact(text));
  };
  // Same words; one may carry more after them (attached file paths).
  const matches = (asked: string, text: string) =>
    text === asked || text.startsWith(`${asked} `) || asked.startsWith(`${text} `);
  // Oldest first, each turn takes the first unclaimed entry before the answer, written since its hook (seconds of clock slack) or untimed.
  const taken = new Set<number>();
  let owner: string | null = null;
  let queued = false;
  for (const turn of turns) {
    const asked = turn.prompt ? sameWords(redact(turn.prompt)) : "";
    if (!asked) {
      // A turn begun on a notice has no prompt to look for: it was running before any prompt that still waits.
      if (!queued) owner = turn.id;
      continue;
    }
    const own = entries.findIndex((entry, i) => {
      if (i < from || i >= answerAt || taken.has(i)) return false;
      const text = written(entry);
      if (text === null || !matches(asked, text)) return false;
      const at = entry.timestamp ? Date.parse(entry.timestamp) : Number.NaN;
      return Number.isNaN(at) || at >= turn.startedAt - 5000;
    });
    if (own >= 0) {
      taken.add(own);
      owner = turn.id;
    } else if (
      entries.slice(answerAt + 1).some((entry) => {
        const text = promptText(entry);
        return text !== null && matches(asked, sameWords(redact(text)));
      })
    ) {
      queued = true;
    }
  }
  if (owner === newest.id) return owner;
  // Only with a waiting prompt's entry after the answer: otherwise the transcript may just be behind.
  return queued ? owner : undefined;
}

/** A prompt for comparing the hook's text with the transcript's: `comparable`, without image markers. */
function sameWords(text: string): string {
  const plain = comparable(text);
  const words = plain
    .replace(/\[Image[^\]]*\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return words || plain;
}

/** What one turn left in the transcript. */
export interface TurnInfo {
  interrupted: boolean;
  text: string;
  toolCalls: number;
  files: string[];
  endedAt: number | null;
  steps: TurnStep[];
  /** The turn's thinking lines (turn-timeline). */
  thoughts: TurnStep[];
  /** Everything Claude wrote in the turn (live-messages); the last is the answer when it is `text`. */
  messages: RawMessage[];
  /** The last entry is Claude's finished answer with nothing after it (no interrupt marker); `lastAt` is when it was written. */
  finished: boolean;
  lastAt: number | null;
  /** The turn's own prompt entry was found, so the turn starts at it and not at a guess. */
  anchored: boolean;
  /** The reader's error code for a turn that failed ("context_full" when the prompt didn't fit). */
  failure: string | null;
  /** The reader saw the turn's own end entry, which Claude Code writes after its Stop hook. */
  done: boolean;
  /** A `/compact` that printed an error. */
  compactFailed?: boolean;
}

/** A turn that started before `since` and already wrote its answer or ended by then is an earlier one, even with the same words. */
function wroteBefore(turn: ReaderTurn, since: number): boolean {
  if (turn.startedAt >= since) return false;
  return turn.entries.some((entry) => {
    const e = entry as Entry & { subtype?: string };
    if (e.isSidechain) return false;
    const ts = typeof e.timestamp === "string" ? Date.parse(e.timestamp) : Number.NaN;
    if (Number.isNaN(ts) || ts >= since) return false;
    return (
      e.type === "assistant" ||
      isInterruptMarker(e) ||
      (e.type === "system" && (e.subtype === "turn_duration" || e.subtype === "stop_hook_summary"))
    );
  });
}

/** Whether a reader turn is the one the row asked for: by its words, or for `""` a turn Claude Code began itself. */
function isTurnOf(turn: ReaderTurn, prompt: string | null): boolean {
  if (prompt !== null && prompt.trim() === "") return isSystemMessage(turn.prompt);
  if (prompt === null) return !isSystemMessage(turn.prompt);
  return comparable(redact(turn.prompt)).includes(comparable(prompt));
}

/**
 * What the turn that started at `since` (epoch ms) left in the transcript, read from the turn reader; null when
 * unreadable. The turn is found by its prompt, not by a time window: turns can start within a second of the previous one's end.
 */
export function readTurn(
  path: string,
  since: number,
  /** Nothing after this (epoch ms): when the inbox stop message cut the turn off, what follows is the next turn. */
  until = Number.POSITIVE_INFINITY,
  /** The session's folder, for the steps' file paths (turn-steps). */
  cwd: string | null = null,
  /** The turn's prompt as recorded (redacted); null when unknown, then the nearest typed prompt anchors it. */
  prompt: string | null = null,
): TurnInfo | null {
  let reader: TurnReader;
  try {
    reader = recentRead(path).reader;
  } catch {
    return null;
  }
  const turns = reader.turns;
  // Wide enough for clock differences between the hook and Claude Code; the prompt decides, not the window.
  const from = since - 10_000;
  const index = turns.findIndex(
    (t) =>
      t.startedAt >= from &&
      t.startedAt <= until &&
      (t.endedAt === null || t.endedAt >= since) &&
      !wroteBefore(t, since) &&
      isTurnOf(t, prompt),
  );
  const found = index >= 0 ? turns[index] : undefined;
  // No prompt entry yet: only what came after the previous turn and this one's start counts.
  const turn = found ?? turns.findLast((t) => t.startedAt <= since);
  const at = (entry: TranscriptLine) => {
    const ts = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
    return Number.isNaN(ts) ? null : ts;
  };
  // Commands after the answer are the next turn's, unless one makes its own answer or no prompt follows.
  const trailing: TranscriptLine[] = [];
  for (let i = index + 1; found && i < turns.length; i++) {
    const t = turns[i] as ReaderTurn;
    if (t.kind !== "command" && t.kind !== "bash") break;
    const answered = t.entries.some((e) => e.type === "assistant" && !e.isSidechain);
    if (answered || i === turns.length - 1) trailing.push(...t.entries);
    else break;
  }
  const pool = found
    ? [...found.entries, ...trailing]
    : (turn?.entries ?? reader.lead).filter((entry) => (at(entry) ?? 0) >= since);
  // A prompt that starts no turn of the reader's (a message from another session) is found among the entries.
  const wanted = prompt === null || prompt.trim() === "" ? null : comparable(prompt);
  const asked = found
    ? 0
    : wanted === null
      ? -1
      : pool.findIndex((line) => {
          const e = line as Entry;
          const own = e.type === "user" && !e.isSidechain ? entryText(e) : null;
          return own !== null && comparable(redact(own)).includes(wanted);
        });
  const anchored = found !== undefined || asked >= 0;
  const rest = (found ? pool.slice(1) : pool.slice(asked + 1)) as Entry[];
  // Commands run just before the prompt are this turn's steps, unless they made an answer of their own.
  const before: Entry[] = [];
  for (let i = index - 1; found && i >= 0; i--) {
    const t = turns[i] as ReaderTurn;
    const unanswered = !t.entries.some((e) => e.type === "assistant" && !e.isSidechain);
    if ((t.kind !== "command" && t.kind !== "bash") || !unanswered || t.startedAt < from) break;
    before.unshift(...(t.entries as Entry[]).filter(isCommandEntry));
  }
  if (!anchored && rest.length === 0)
    return {
      interrupted: false,
      text: "",
      toolCalls: 0,
      files: [],
      endedAt: null,
      steps: [],
      thoughts: [],
      messages: [],
      finished: false,
      lastAt: null,
      anchored: false,
      failure: null,
      done: false,
    };

  let interrupted = false;
  let text = "";
  let endedAt: number | null = null;
  const files = new Set<string>();
  const steps = new TranscriptSteps(
    cwd,
    anchored ? (at(pool[found ? 0 : asked] ?? {}) ?? since) : since,
    path,
  );
  const messages: RawMessage[] = [];
  let finished = false;
  let lastAt: number | null = null;
  let failure: string | null = null;
  for (const entry of before) steps.add(entry);
  for (const entry of rest) {
    const ts = at(entry as TranscriptLine) ?? Number.NaN;
    if (ts > until) break;
    if (entry.isCompactSummary) continue;
    if (isInterruptMarker(entry)) {
      interrupted = true;
      endedAt = ts;
      finished = false;
      continue;
    }
    if ((entry.type === "assistant" || entry.type === "user") && !entry.isSidechain) {
      finished = isFinishedAnswer(entry);
      lastAt = ts;
      if (!entry.isMeta && !isSystemMessage(entryText(entry) ?? "")) failure = apiFailure(entry);
    }
    steps.add(entry);
    const message = messageFrom(entry, since);
    if (message) messages.push(message);
    if (entry.type !== "assistant" || entry.isSidechain || !Array.isArray(entry.message?.content)) continue;
    const blocks = entry.message.content as {
      type?: string;
      text?: string;
      name?: string;
      input?: Record<string, unknown>;
    }[];
    const texts = blocks.filter((b) => b.type === "text" && b.text?.trim()).map((b) => b.text as string);
    if (texts.length) text = texts.join("\n\n");
    for (const block of blocks) {
      if (block.type !== "tool_use") continue;
      const file = block.input?.file_path ?? block.input?.notebook_path;
      if (block.name && EDIT_TOOLS.has(block.name) && typeof file === "string") files.add(file);
    }
  }
  return {
    interrupted,
    text,
    toolCalls: steps.steps.filter((s) => s.tool !== "Command").length,
    files: [...files],
    endedAt,
    steps: steps.steps,
    thoughts: steps.thoughts,
    messages,
    finished,
    lastAt,
    anchored,
    failure,
    done: found?.end === "finished",
    compactFailed: found?.kind === "compact" && found.end === "failed",
  };
}

/** An assistant entry that ends the turn: it has text and no tool call, and Claude Code didn't say it goes on. */
function isFinishedAnswer(entry: Entry): boolean {
  if (entry.type !== "assistant" || !Array.isArray(entry.message?.content)) return false;
  const reason = (entry.message as { stop_reason?: string | null }).stop_reason;
  if (reason === "tool_use" || reason === "pause_turn") return false;
  const blocks = entry.message.content as { type?: string; text?: string }[];
  if (blocks.some((b) => b.type === "tool_use")) return false;
  return blocks.some((b) => b.type === "text" && b.text?.trim());
}

/**
 * A message Claude Code inserts itself (command echoes, reminders, notifications, other sessions' or agents' messages).
 * Phone replies use the same inbox but start with the phone's own line, so they stay yours.
 */
export function isSystemMessage(text: string): boolean {
  const body = text.trim().replace(/^Another Claude session sent a message:\s*/, "");
  return /^<(command-|local-command|bash-input|bash-stdout|system-reminder|task-notification|cross-session-message|agent-message)/.test(
    body,
  );
}

/** The text of a genuine prompt you typed, or null for tool results, meta entries and slash commands. */
export function promptText(entry: Entry): string | null {
  if (entry.type !== "user" || entry.isMeta || entry.isCompactSummary || entry.isSidechain) return null;
  const text = entryText(entry);
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed || isSystemMessage(trimmed)) return null;
  // Claude Code's note that the turn was interrupted, not something you typed.
  if (trimmed.startsWith(INTERRUPT_MARKER)) return null;
  return trimmed;
}

/** A path-only entry joins the unanswered text before it only when the phone sent that text with this photo. */
function isUnansweredPhotoPath(current: Draft, prompt: string, phoneMessages: readonly string[]): boolean {
  if (current.text || current.messages.length > 0 || current.steps.steps.length > 0) return false;
  const { body, paths } = splitAttachmentPaths(prompt);
  if (body.trim() !== "" || paths.length === 0) return false;
  const sent = paths.map((p) => p.replace(/^"|"$/g, ""));
  return phoneMessages.some((m) => {
    const message = splitAttachmentPaths(m);
    const joined = splitAttachmentPaths(current.prompt);
    if (message.body.trim() !== joined.body.trim()) return false;
    const held = message.paths.map((p) => p.replace(/^"|"$/g, ""));
    return [...joined.paths.map((p) => p.replace(/^"|"$/g, "")), ...sent].every((p) => held.includes(p));
  });
}

function readTail(path: string): string {
  const size = statSync(path).size;
  const start = Math.max(0, size - TAIL_BYTES);
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString("utf8");
    // Drop the partial first line when reading from the middle.
    return start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
  } finally {
    closeSync(fd);
  }
}

type Cached = {
  reader: TurnReader;
  ino: number;
  mtimeMs: number;
  size: number;
  /** The next read starts here: the end of the last complete line consumed. */
  offset: number;
  /** Where this entry began reading: 0 when it holds the whole file. */
  from: number;
  /** The last bytes consumed, to tell an appended file from a rewritten one. */
  mark: Buffer;
  /** Where the line that opened each held turn starts, parallel to reader.turns. */
  starts: number[];
  /** Read whole because the tail held no turn: the window rule applies once a turn starts inside it. */
  fallback: boolean;
};

const MARK_BYTES = 256;
const CACHE_MAX_ENTRIES = 12;
const CACHE_MAX_SPAN = 64 * 1024 * 1024;
const readerCache = new Map<string, Cached>();
/** Bytes read from transcripts by the turn reader, for tests. */
export const transcriptReadStats = { bytes: 0 };

function readRange(fd: number, start: number, length: number): Buffer {
  const buf = Buffer.alloc(length);
  let got = 0;
  while (got < length) {
    const n = readSync(fd, buf, got, length - got, start + got);
    if (n <= 0) break;
    got += n;
  }
  transcriptReadStats.bytes += got;
  return got < length ? buf.subarray(0, got) : buf;
}

/** Feeds the complete lines of `buf` (which begins at file offset `base`) and returns the bytes used; a last line without newline counts when it is whole JSON. */
function feedLines(reader: TurnReader, buf: Buffer, base: number, starts: number[]): number {
  const feed = (line: string, at: number) => {
    const before = reader.turns.length;
    reader.feed(line);
    for (let i = before; i < reader.turns.length; i++) starts.push(at);
  };
  const cut = buf.lastIndexOf(0x0a) + 1;
  if (cut > 0) {
    let at = base;
    for (const line of buf.subarray(0, cut).toString("utf8").split("\n")) {
      feed(line, at);
      at += Buffer.byteLength(line) + 1;
    }
  }
  const rest = buf.subarray(cut).toString("utf8");
  if (!rest.trim()) return buf.length;
  try {
    JSON.parse(rest);
  } catch {
    return cut;
  }
  feed(rest, base + cut);
  return buf.length;
}

/** Drops the turns a fresh tail read would not hold: those opened at or before the window's first byte. */
function trimToWindow(c: Cached): void {
  const from = Math.max(0, c.size - TAIL_BYTES);
  if (from === 0) return;
  let drop = 0;
  while (drop < c.starts.length && c.starts[drop]! <= from) drop++;
  if (drop === 0) return;
  c.reader.turns.splice(0, drop);
  c.starts.splice(0, drop);
}

/** The turns in the bytes from `from` to `to`; a first line cut by `from` is left out. */
function readTurns(fd: number, from: number, to: number) {
  let buf = readRange(fd, from, to - from);
  let start = from;
  // Drop the partial first line when reading from the middle.
  if (from > 0) {
    const nl = buf.indexOf(0x0a) + 1;
    buf = buf.subarray(nl);
    start += nl;
  }
  const reader = new TurnReader(true);
  const starts: number[] = [];
  const used = feedLines(reader, buf, start, starts);
  return { reader, starts, start, used, buf };
}

function fresh(fd: number, st: { size: number; ino: number; mtimeMs: number }, whole: boolean): Cached {
  const from = whole ? 0 : Math.max(0, st.size - TAIL_BYTES);
  const { reader, starts, start, used, buf } = readTurns(fd, from, st.size);
  return {
    reader,
    ino: st.ino,
    mtimeMs: st.mtimeMs,
    size: st.size,
    offset: start + used,
    from,
    mark: Buffer.from(buf.subarray(Math.max(0, used - MARK_BYTES), used)),
    starts,
    fallback: whole && st.size > TAIL_BYTES,
  };
}

function trimCache(): void {
  let span = 0;
  for (const c of readerCache.values()) span += c.size - c.from;
  for (const [key, c] of readerCache) {
    if (readerCache.size <= CACHE_MAX_ENTRIES && span <= CACHE_MAX_SPAN) return;
    span -= c.size - c.from;
    readerCache.delete(key);
  }
}

/** The transcript's tail read by structure: each turn with its own entries. Kept per file, so a later call parses only what was appended. */
function recentRead(path: string): Cached {
  const st = statSync(path);
  let cached = readerCache.get(path);
  const fd = openSync(path, "r");
  try {
    if (
      cached &&
      (cached.ino !== st.ino ||
        st.size < cached.offset ||
        (cached.from > 0 && st.size - cached.from > 2 * TAIL_BYTES))
    )
      cached = undefined;
    if (cached && (cached.mtimeMs !== st.mtimeMs || cached.size !== st.size)) {
      const markAt = cached.offset - cached.mark.length;
      if (cached.mark.length > 0 && !readRange(fd, markAt, cached.mark.length).equals(cached.mark)) {
        cached = undefined;
      } else {
        const buf = readRange(fd, cached.offset, st.size - cached.offset);
        const used = feedLines(cached.reader, buf, cached.offset, cached.starts);
        if (used > 0) cached.mark = Buffer.concat([cached.mark, buf.subarray(0, used)]).subarray(-MARK_BYTES);
        cached.offset += used;
        cached.size = st.size;
        cached.mtimeMs = st.mtimeMs;
        if (cached.fallback) {
          const from = Math.max(0, st.size - TAIL_BYTES);
          if (cached.starts.some((at) => at > from)) cached = undefined;
        } else trimToWindow(cached);
      }
    }
    if (!cached) cached = fresh(fd, st, false);
    // The tail begins inside one very long turn: its prompt is further back.
    if (cached.reader.turns.length === 0 && cached.from > 0) cached = fresh(fd, st, true);
    readerCache.delete(path);
    readerCache.set(path, cached);
    trimCache();
    return cached;
  } finally {
    closeSync(fd);
  }
}

export const recentTurns = (path: string): ReaderTurn[] => recentRead(path).reader.turns;

/** The transcript's turns, newest chunk first. A chunk's first turn may be cut, so the next window reads it again. */
function* turnChunks(path: string): Generator<ReaderTurn[]> {
  const { reader, starts, size } = recentRead(path);
  if (size <= TAIL_BYTES) {
    yield reader.turns;
    return;
  }
  let end = starts[1] ?? size;
  if (starts[1] !== undefined) yield reader.turns.slice(1);
  for (let span = TAIL_BYTES; end > 0; ) {
    const from = Math.max(0, end - span);
    const fd = openSync(path, "r");
    let window: ReturnType<typeof readTurns>;
    try {
      window = readTurns(fd, from, end);
    } finally {
      closeSync(fd);
    }
    // One turn longer than the window: look further back.
    if (from > 0 && window.starts.length < 2) {
      span *= 2;
      continue;
    }
    yield from > 0 ? window.reader.turns.slice(1) : window.reader.turns;
    if (from === 0) return;
    end = window.starts[1]!;
    span = TAIL_BYTES;
  }
}

/** The drafts of each chunk of `turnChunks`. */
function* draftChunks(
  path: string,
  cwd: string | null = null,
  phoneMessages: readonly string[] = [],
): Generator<Draft[]> {
  // The newer chunk's first turns, up to a prompt: a command entry just before them belongs to that prompt's turn.
  let next: ReaderTurn[] = [];
  for (const turns of turnChunks(path)) {
    const taken = new Set(next.map((t) => t.uuid));
    yield draftsFrom([...turns, ...next], path, cwd, phoneMessages).filter((d) => !taken.has(d.uuid));
    const all = [...turns, ...next];
    const prompt = all.findIndex((t) => t.entries[0] && promptText(t.entries[0] as Entry) !== null);
    next = prompt < 0 ? all : all.slice(0, prompt + 1);
  }
}

function draftsFrom(
  turns: readonly ReaderTurn[],
  path: string,
  cwd: string | null = null,
  phoneMessages: readonly string[] = [],
): Draft[] {
  const drafts: Draft[] = [];
  let current: Draft | null = null;
  let waiting: Entry[] = [];
  const entries = turns.flatMap((t) =>
    t.entries.map((line, i) => ({ entry: line as Entry, first: i === 0, promptId: t.promptId })),
  );
  for (const { entry, first, promptId } of entries) {
    const ts = entry.timestamp ? Date.parse(entry.timestamp) : Number.NaN;
    if (current && isInterruptMarker(entry)) {
      current.stopped = true;
      if (!Number.isNaN(ts)) current.endedAt = ts;
      continue;
    }
    const prompt = promptText(entry);
    // A photo's path written as its own entry right after the text, before any reply: one message.
    if (prompt !== null && current && isUnansweredPhotoPath(current, prompt, phoneMessages)) {
      current.prompt = `${current.prompt}\n${prompt}`;
      continue;
    }
    // Only the entry that starts a turn is a prompt: the rest of the turn is its work.
    if (prompt !== null && first) {
      current = {
        uuid: entry.uuid ?? String(drafts.length),
        promptId,
        prompt,
        startedAt: Number.isNaN(ts) ? 0 : ts,
        endedAt: Number.isNaN(ts) ? 0 : ts,
        text: "",
        toolCalls: 0,
        files: new Set(),
        stopped: false,
        steps: new TranscriptSteps(cwd, Number.isNaN(ts) ? null : ts, path),
        messages: [],
      };
      drafts.push(current);
      for (const held of waiting) current.steps.add(held);
      waiting = [];
      continue;
    }
    if (isCommandEntry(entry)) {
      waiting.push(entry);
      continue;
    }
    if (current && entry.type === "user" && !entry.isCompactSummary) current.steps.add(entry);
    // A command that made its own answer belongs to the turn that gets the answer.
    if (current && entry.type === "assistant" && !entry.isSidechain) {
      for (const held of waiting) current.steps.add(held);
      waiting = [];
    }
    if (!current || entry.type !== "assistant" || entry.isSidechain || !Array.isArray(entry.message?.content))
      continue;
    current.steps.add(entry);
    const message = messageFrom(entry);
    if (message) current.messages.push(message);
    if (!Number.isNaN(ts)) current.endedAt = ts;
    const blocks = entry.message.content as {
      type?: string;
      text?: string;
      name?: string;
      input?: Record<string, unknown>;
    }[];
    const texts = blocks.filter((b) => b.type === "text" && b.text?.trim()).map((b) => b.text as string);
    // Claude's answer is its last text; earlier texts were narration between tool calls.
    if (texts.length) current.text = texts.join("\n\n");
    for (const block of blocks) {
      if (block.type !== "tool_use") continue;
      current.toolCalls++;
      const file = block.input?.file_path ?? block.input?.notebook_path;
      if (block.name && EDIT_TOOLS.has(block.name) && typeof file === "string") current.files.add(file);
    }
  }
  if (current) for (const held of waiting) current.steps.add(held);
  return drafts;
}

function toTurn(sessionId: string, d: Draft, previewChars: number): Turn {
  const full = redact(d.text);
  const { text: summary, truncated } = compact(full, previewChars);
  const stats: TurnStats = {
    durationMs: d.endedAt > d.startedAt ? d.endedAt - d.startedAt : null,
    toolCalls: d.steps.steps.filter((s) => s.tool !== "Command").length,
    filesEdited: [...d.files],
  };
  const timeline = timelineFields(d.steps.steps, d.steps.thoughts);
  const messages = turnMessageFields(finishedMessages(d.messages, d.text));
  return {
    id: `${TRANSCRIPT_TURN_PREFIX}${sessionId}:${d.uuid}`,
    sessionId,
    prompt: redact(withoutIdeContext(d.prompt)),
    summary,
    fullLength: full.length,
    truncated,
    stats,
    failed: false,
    startedAt: d.startedAt || null,
    endedAt: d.endedAt,
    ...(d.stopped ? { stopped: true } : {}),
    ...timeline,
    ...messages,
  };
}

/**
 * Finished turns (answered with text), newest first; the newest is left out while the session works.
 * Reads further back than the tail until it has `atLeast` turns or reaches the start of the file.
 */
export function transcriptTurns(
  sessionId: string,
  path: string,
  opts: {
    limit: number;
    previewChars: number;
    working: boolean;
    before?: number;
    /** By default a page before a time is filled, and a newest page only must not be empty. */
    atLeast?: number;
    cwd?: string | null;
    /** Messages sent from the phone with photos (text and paths), which say which text a path-only entry belongs to. */
    phoneMessages?: readonly string[];
    /** Prompt ids of turns Relay recorded: the transcript's copy of them is left out. */
    recorded?: ReadonlySet<string>;
  },
): Turn[] {
  const atLeast = opts.atLeast ?? (opts.before === undefined ? 1 : opts.limit);
  const phone = opts.phoneMessages ?? [];
  const listed = (drafts: Draft[], running = opts.working) =>
    (running ? drafts.slice(0, -1) : drafts).filter(
      (d) =>
        (d.text || d.stopped) &&
        (opts.before === undefined || d.endedAt < opts.before) &&
        !opts.recorded?.has(d.promptId),
    );
  let found: Draft[] = [];
  try {
    // The newest page is the tail as it is, unless that doesn't hold enough.
    const tail = opts.before === undefined || atLeast === 0;
    if (tail) found = listed(draftsFrom(recentTurns(path), path, opts.cwd ?? null, phone));
    if (!tail || found.length < atLeast) {
      found = [];
      let working = opts.working;
      for (const drafts of draftChunks(path, opts.cwd ?? null, phone)) {
        found = [...listed(drafts, working), ...found];
        if (drafts.length) working = false;
        if (found.length >= atLeast) break;
      }
    }
  } catch {
    return [];
  }
  return found
    .slice(-opts.limit)
    .reverse()
    .map((d) => toTurn(sessionId, d, opts.previewChars));
}

/** The full (redacted) answer of a transcript turn, for `turn.full`. */
export function transcriptTurnText(path: string, uuid: string): string | null {
  try {
    const has = (d: Draft) => d.uuid === uuid;
    let draft = draftsFrom(recentTurns(path), path).find(has);
    if (!draft)
      for (const drafts of draftChunks(path)) {
        draft = drafts.find(has);
        if (draft) break;
      }
    return draft ? redact(draft.text) : null;
  } catch {
    return null;
  }
}

/** The whole (redacted) result of the tool call `toolUseId`, for `step.result`; null when the transcript has none. */
export function transcriptStepResult(path: string, toolUseId: string): string | null {
  try {
    for (const line of readTail(path).split("\n")) {
      const found = resultInLine(line, toolUseId);
      if (found !== null) return found;
    }
    // An older step: it sits before the tail, so read the whole file a chunk at a time.
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.alloc(4 * 1024 * 1024);
      let carry = Buffer.alloc(0);
      for (let pos = 0; ; ) {
        const n = readSync(fd, buf, 0, buf.length, pos);
        if (n === 0) break;
        pos += n;
        let data = Buffer.concat([carry, buf.subarray(0, n)]);
        for (let nl = data.indexOf(10); nl >= 0; nl = data.indexOf(10)) {
          const found = resultInLine(data.subarray(0, nl).toString("utf8"), toolUseId);
          if (found !== null) return found;
          data = data.subarray(nl + 1);
        }
        carry = Buffer.from(data);
      }
      return resultInLine(carry.toString("utf8"), toolUseId);
    } finally {
      closeSync(fd);
    }
  } catch {}
  return null;
}

function resultInLine(line: string, toolUseId: string): string | null {
  if (!line.includes(toolUseId)) return null;
  let entry: { type?: string; message?: { content?: unknown } } | null;
  try {
    entry = JSON.parse(line);
  } catch {
    return null;
  }
  const content = entry?.type === "user" ? entry.message?.content : null;
  if (!Array.isArray(content)) return null;
  for (const block of content as { type?: string; tool_use_id?: string; content?: unknown }[]) {
    if (block?.type === "tool_result" && block.tool_use_id === toolUseId)
      return cleanText(textOf(block.content));
  }
  return null;
}

/** Transcript turns minus those recorded without a start (`startless`), matched by the same answer ending within ten seconds before. */
export function withoutRecordedCopies(
  turns: Turn[],
  startless: { summary: string | null; ended_at: number }[],
): Turn[] {
  return turns.filter(
    (t) =>
      !startless.some(
        (r) => r.summary === t.summary && r.ended_at >= t.endedAt && r.ended_at - t.endedAt < 10_000,
      ),
  );
}

/** Finished turns recorded with no start and no prompt id (before ids were kept), which only their answer can match. */
export function startlessRows(db: DB, sessionId: string): { summary: string | null; ended_at: number }[] {
  return db
    .query(
      "SELECT summary, ended_at FROM turns WHERE session_id = ? AND started_at IS NULL AND ended_at IS NOT NULL AND id NOT IN (SELECT turn_id FROM turn_prompt_ids)",
    )
    .all(sessionId) as { summary: string | null; ended_at: number }[];
}

/** The prompt ids of the session's recorded turns, so history from the transcript leaves them out. */
export function recordedPromptIds(db: DB, sessionId: string): Set<string> {
  const rows = db.query("SELECT prompt_id FROM turn_prompt_ids WHERE session_id = ?").all(sessionId) as {
    prompt_id: string;
  }[];
  return new Set(rows.map((r) => r.prompt_id));
}

/** What the phone sent as one message each: a turn's text with the paths of the photos it was typed with. */
export function phoneMessagesWithPhotos(db: DB, sessionId: string): string[] {
  const rows = db
    .query(
      `SELECT t.id AS id, t.prompt AS prompt, a.path AS path FROM turns t
       JOIN turn_attachments ta ON ta.turn_id = t.id
       JOIN attachments a ON a.id = ta.attachment_id AND a.session_id = t.session_id
       WHERE t.session_id = ? AND t.prompt IS NOT NULL AND a.path IS NOT NULL
       ORDER BY t.started_at DESC, ta.position LIMIT 200`,
    )
    .all(sessionId) as { id: string; prompt: string; path: string }[];
  const byTurn = new Map<string, { prompt: string; paths: string[] }>();
  for (const r of rows) {
    const turn = byTurn.get(r.id) ?? { prompt: r.prompt, paths: [] };
    turn.paths.push(r.path);
    byTurn.set(r.id, turn);
  }
  return [...byTurn.values()].map(({ prompt, paths }) => {
    const body = splitAttachmentPaths(prompt.trim()).body.trim();
    return [body, ...paths].filter((x) => x !== "").join("\n");
  });
}

/** The error code of an assistant entry that is Claude Code's API error, "context_full" when the prompt didn't fit. */
function apiFailure(entry: Entry): string | null {
  const e = entry as Entry & { isApiErrorMessage?: boolean; error?: string };
  if (entry.type !== "assistant" || e.isApiErrorMessage !== true) return null;
  const code = e.error ?? "unknown";
  return isContextFullError(code, entryText(entry) ?? "") ? "context_full" : code;
}
