import { closeSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { isRelayCommand } from "../install.ts";
import {
  commandText,
  parseBashInput,
  parseBashPrinted,
  parseCommandEcho,
  parseCommandPrinted,
  type TimelineEntry,
} from "./timeline.ts";

/** A slash command Claude Code ran without the model: its echo in the transcript and what it printed. */
export interface LocalCommand {
  name: string;
  args?: string;
  /** What it printed, raw; absent when nothing followed the echo. */
  output?: string;
  /** The transcript entries it was read from. */
  uuids: string[];
  at: number;
}

/** A hook's trace in the transcript: it stopped the prompt, or it failed without stopping anything. */
export type HookTrace =
  | { kind: "blocked"; reason: string; prompt: string }
  | { kind: "error"; event: string; detail: string };

/** A `!` command's start (its input entry) or end (its stdout and stderr entry) in the transcript. */
export type BashEvent =
  | { kind: "start"; command: string; uuid?: string; at: number }
  | { kind: "end"; stdout: string; stderr: string; uuid?: string };

interface Cursor {
  path: string;
  offset: number;
  partial: Buffer;
  bash: BashEvent[];
  compactErrors: string[];
  /** An echo still waiting for its output. */
  echo: { command: LocalCommand; since: number; inTurn: boolean } | null;
  traces: HookTrace[];
}

function sameFile(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

const ORIGINAL_PROMPT = "\n\nOriginal prompt: ";

/** A blocked prompt is a system line with the hook's reason; a hook that failed is an attachment with its stderr. */
function hookTrace(entry: TimelineEntry): HookTrace | null {
  const e = entry as {
    type?: string;
    content?: unknown;
    promptSubmitEnding?: { ending?: { kind?: string; reason?: unknown } };
    attachment?: { type?: string; hookEvent?: unknown; stderr?: unknown; command?: unknown };
  };
  if (e.type === "system" && e.promptSubmitEnding?.ending?.kind === "blocked_by_hook") {
    const content = typeof e.content === "string" ? e.content : "";
    const at = content.lastIndexOf(ORIGINAL_PROMPT);
    const reason = e.promptSubmitEnding.ending.reason;
    return {
      kind: "blocked",
      reason: typeof reason === "string" ? reason.trim() : "",
      prompt: at === -1 ? "" : content.slice(at + ORIGINAL_PROMPT.length),
    };
  }
  const a = e.attachment;
  if (e.type === "attachment" && a?.type === "hook_non_blocking_error") {
    if (typeof a.command === "string" && isRelayCommand(a.command)) return null;
    const stderr = typeof a.stderr === "string" ? a.stderr : "";
    const detail = stderr.replace(/^Failed with non-blocking status code:\s*/, "").trim();
    return { kind: "error", event: typeof a.hookEvent === "string" ? a.hookEvent : "A", detail };
  }
  return null;
}

/** Commands that other mechanisms already answer: a model turn, a compaction, the end of the session. */
const NOT_LOCAL = new Set(["compact", "exit", "quit", "clear", "reset", "new"]);

/**
 * Reads the command echoes a session's transcript gains. A cursor starts at the end of the file when a session
 * is first seen, so what was there before is never replayed.
 */
export class LocalCommandReader {
  private readonly cursors = new Map<string, Cursor>();

  /**
   * The commands completed since the last call. An echo whose output hasn't come is held for `graceMs`: a read
   * between the two lines mustn't split them, and a prompt command's echo is followed by its model turn instead.
   */
  scan(sessionId: string, path: string, graceMs: number, now = Date.now(), inTurn = false): LocalCommand[] {
    const cursor = this.cursorFor(sessionId, path);
    const out: LocalCommand[] = [];
    for (const line of this.newLines(cursor)) {
      let entry: TimelineEntry | null;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (!entry) continue;
      const trace = hookTrace(entry);
      if (trace) {
        cursor.traces.push(trace);
        continue;
      }
      const text = commandText(entry);
      const bashCommand = parseBashInput(text);
      if (bashCommand !== null) {
        const at = entry.timestamp ? Date.parse(entry.timestamp) : Number.NaN;
        cursor.bash.push({
          kind: "start",
          command: bashCommand,
          ...(entry.uuid ? { uuid: entry.uuid } : {}),
          at: Number.isNaN(at) ? now : at,
        });
        continue;
      }
      const bashPrinted = parseBashPrinted(text);
      if (bashPrinted) {
        cursor.bash.push({ kind: "end", ...bashPrinted, ...(entry.uuid ? { uuid: entry.uuid } : {}) });
        continue;
      }
      // A compaction that was refused fires no hook: what `/compact` printed is all there is.
      if (cursor.echo?.command.name === "compact" && text.startsWith("<local-command-stderr>")) {
        cursor.compactErrors.push(parseCommandPrinted(text) ?? "");
        cursor.echo = null;
        continue;
      }
      const echo = parseCommandEcho(text);
      const printed = echo ? null : parseCommandPrinted(text);
      if (printed !== null && cursor.echo && cursor.echo.command.output === undefined) {
        cursor.echo.command.output = printed;
        if (entry.uuid) cursor.echo.command.uuids.push(entry.uuid);
        if (!cursor.echo.inTurn) out.push(cursor.echo.command);
        cursor.echo = null;
        continue;
      }
      if (echo) {
        // A second echo means the first printed nothing.
        if (cursor.echo && !cursor.echo.inTurn) out.push(cursor.echo.command);
        const at = entry.timestamp ? Date.parse(entry.timestamp) : Number.NaN;
        cursor.echo = {
          command: {
            ...echo,
            uuids: entry.uuid ? [entry.uuid] : [],
            at: Number.isNaN(at) ? now : at,
          },
          since: now,
          inTurn,
        };
      }
    }
    if (cursor.echo && now - cursor.echo.since >= graceMs) {
      if (!cursor.echo.inTurn) out.push(cursor.echo.command);
      cursor.echo = null;
    }
    return out.filter((c) => !NOT_LOCAL.has(c.name));
  }

  /** The `!` commands started and ended since the last call, in order. */
  takeBash(sessionId: string): BashEvent[] {
    const cursor = this.cursors.get(sessionId);
    return cursor ? cursor.bash.splice(0) : [];
  }

  /** What each `/compact` that failed printed, since the last call. */
  takeCompactErrors(sessionId: string): string[] {
    const cursor = this.cursors.get(sessionId);
    return cursor ? cursor.compactErrors.splice(0) : [];
  }

  /** The hook blocks and failures read since the last call. */
  takeTraces(sessionId: string): HookTrace[] {
    const cursor = this.cursors.get(sessionId);
    return cursor ? cursor.traces.splice(0) : [];
  }

  /** The echo still waiting for output, given up now (a model turn is about to begin): it printed nothing. */
  flush(sessionId: string): LocalCommand[] {
    const cursor = this.cursors.get(sessionId);
    const held = cursor?.echo;
    if (!cursor || !held) return [];
    cursor.echo = null;
    return held.inTurn || NOT_LOCAL.has(held.command.name) ? [] : [held.command];
  }

  forget(sessionId: string): void {
    this.cursors.delete(sessionId);
  }

  /** Starts the session's cursor at the end of the file now, if it has none: later lines are new. */
  open(sessionId: string, path: string): void {
    this.cursorFor(sessionId, path);
  }

  private cursorFor(sessionId: string, path: string): Cursor {
    const known = this.cursors.get(sessionId);
    if (known && sameFile(known.path, path)) return known;
    let size = 0;
    try {
      size = statSync(path).size;
    } catch {
      // not written yet: everything in it will be new
    }
    const cursor: Cursor = {
      path,
      offset: size,
      partial: Buffer.alloc(0),
      bash: [],
      compactErrors: [],
      echo: null,
      traces: [],
    };
    this.cursors.set(sessionId, cursor);
    return cursor;
  }

  private newLines(cursor: Cursor): string[] {
    let size: number;
    try {
      size = statSync(cursor.path).size;
    } catch {
      return [];
    }
    if (size < cursor.offset) {
      cursor.offset = 0;
      cursor.partial = Buffer.alloc(0);
    }
    if (size === cursor.offset) return [];
    const buf = Buffer.alloc(size - cursor.offset);
    let fd: number | null = null;
    try {
      fd = openSync(cursor.path, "r");
      const n = readSync(fd, buf, 0, buf.length, cursor.offset);
      cursor.offset += n;
      const all = Buffer.concat([cursor.partial, buf.subarray(0, n)]);
      const end = all.lastIndexOf(10);
      cursor.partial = end === -1 ? all : all.subarray(end + 1);
      return end === -1 ? [] : all.subarray(0, end).toString("utf8").split("\n").filter(Boolean);
    } catch {
      return [];
    } finally {
      if (fd !== null) closeSync(fd);
    }
  }
}
