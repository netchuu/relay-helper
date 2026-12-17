import { closeSync, openSync, readSync, statSync } from "node:fs";
import { isContextFullError } from "./usage.ts";

/** How a turn ended: its answer finished, the user stopped it (Esc), or it failed (API error, full context). */
export type TurnEnd = "finished" | "stopped" | "failed";
export type TurnKind = "prompt" | "command" | "bash" | "compact";

/** One transcript line as parsed; the fields a reader doesn't use are left to whoever projects the turn. */
export type TranscriptLine = Record<string, unknown>;

export interface ReaderTurn {
  promptId: string;
  /** The uuid of the entry that started the turn. */
  uuid: string;
  kind: TurnKind;
  prompt: string;
  /** Prompts typed during a tool call: Claude Code merges them into this turn (one answer, one Stop). */
  merged: string[];
  promptSource: string | null;
  turnOrigin: string | null;
  startedAt: number;
  endedAt: number | null;
  end: TurnEnd | null;
  /** The error code of a failed turn ("context_full" when the prompt didn't fit). */
  failure: string | null;
  /** The last text Claude wrote in the turn. */
  answer: string;
  /** Failed API calls Claude Code retried in this turn. */
  apiErrors: number;
  /** Every line that belongs to the turn, in file order, when the reader was made to keep them. */
  entries: TranscriptLine[];
}

/** `unsupported`: the prompts carry no promptId (Claude Code before the field); `unknown`: no prompt seen yet. */
export type Support = "ok" | "unsupported" | "unknown";

interface Entry {
  type?: string;
  subtype?: string;
  uuid?: string;
  parentUuid?: string | null;
  promptId?: string;
  timestamp?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  isCompactSummary?: boolean;
  isApiErrorMessage?: boolean;
  interruptedMessageId?: string;
  promptSource?: string;
  turnOrigin?: string;
  turnPosition?: { turnIndex?: number };
  content?: unknown;
  error?: string;
  preventedContinuation?: boolean;
  message?: { content?: unknown };
  attachment?: { type?: string; prompt?: unknown };
}

const INTERRUPT_MARKER = "[Request interrupted by user";
const OWNERS_KEPT = 20_000;
const CHUNK = 1 << 20;

function textOf(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const parts = content
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string);
  return parts.length ? parts.join("\n") : null;
}

function kindOf(text: string): TurnKind {
  if (text.startsWith("<bash-input>")) return "bash";
  if (text.startsWith("<command-name>/compact<")) return "compact";
  if (text.startsWith("<command-name>") || text.startsWith("<local-command-")) return "command";
  return "prompt";
}

/**
 * Follows one transcript by byte offset and builds its turns from the structure Claude Code writes: a user entry
 * with a `promptId` starts a turn, every other entry joins the turn of its `parentUuid`, and an end entry closes it.
 */
export class TurnReader {
  readonly turns: ReaderTurn[] = [];
  /** Lines before the first prompt the reader saw (a transcript read from the middle), when it keeps lines. */
  readonly lead: TranscriptLine[] = [];
  private offset = 0;
  private pending: Buffer = Buffer.alloc(0);
  private path = "";
  private readonly byId = new Map<string, ReaderTurn>();
  private readonly byIndex = new Map<number, ReaderTurn>();
  private readonly owner = new Map<string, ReaderTurn>();
  private last: ReaderTurn | null = null;
  private withId = false;
  private withoutId = false;

  constructor(private readonly keep = false) {}

  get support(): Support {
    if (this.withId) return "ok";
    return this.withoutId ? "unsupported" : "unknown";
  }

  /** Reads what was appended since the last call. A shorter or different file starts over. */
  read(path: string): void {
    let size: number;
    try {
      size = statSync(path).size;
    } catch {
      return;
    }
    if (path !== this.path || size < this.offset) this.reset(path);
    if (size === this.offset) return;
    let fd: number;
    try {
      fd = openSync(path, "r");
    } catch {
      return;
    }
    try {
      while (this.offset < size) {
        const buf = Buffer.alloc(Math.min(CHUNK, size - this.offset));
        const n = readSync(fd, buf, 0, buf.length, this.offset);
        if (n <= 0) break;
        this.offset += n;
        this.pending = Buffer.concat([this.pending, buf.subarray(0, n)]);
        const cut = this.pending.lastIndexOf(0x0a);
        if (cut < 0) continue;
        const lines = this.pending.subarray(0, cut).toString("utf8").split("\n");
        this.pending = this.pending.subarray(cut + 1);
        for (const line of lines) this.feed(line);
      }
    } finally {
      closeSync(fd);
    }
  }

  private reset(path: string): void {
    this.turns.length = 0;
    this.lead.length = 0;
    this.byId.clear();
    this.byIndex.clear();
    this.owner.clear();
    this.last = null;
    this.withId = false;
    this.withoutId = false;
    this.offset = 0;
    this.pending = Buffer.alloc(0);
    this.path = path;
  }

  /** One transcript line. */
  feed(line: string): void {
    if (!line.trim()) return;
    let entry: Entry;
    try {
      const value: unknown = JSON.parse(line);
      if (value === null || typeof value !== "object" || Array.isArray(value)) return;
      entry = value as Entry;
    } catch {
      return;
    }
    if (entry.isSidechain) {
      if (this.keep) this.last?.entries.push(entry as TranscriptLine);
      return;
    }
    const at = entry.timestamp ? Date.parse(entry.timestamp) : Number.NaN;
    const time = Number.isNaN(at) ? (this.last?.endedAt ?? this.last?.startedAt ?? 0) : at;
    switch (entry.type) {
      case "user":
        this.user(entry, time);
        break;
      case "assistant":
        this.assistant(entry, time);
        break;
      case "system":
        this.system(entry, time);
        break;
      case "attachment":
        this.attachment(entry);
        break;
    }
  }

  private turnOf(entry: Entry): ReaderTurn | null {
    if (entry.promptId) {
      const own = this.byId.get(entry.promptId);
      if (own) return own;
    }
    const parent = entry.parentUuid ? this.owner.get(entry.parentUuid) : undefined;
    return parent ?? this.last;
  }

  private claim(entry: Entry, turn: ReaderTurn | null): void {
    if (this.keep) (turn?.entries ?? this.lead).push(entry as TranscriptLine);
    if (!entry.uuid || !turn) return;
    this.owner.set(entry.uuid, turn);
    if (this.owner.size > OWNERS_KEPT) {
      const oldest = this.owner.keys().next().value;
      if (oldest !== undefined) this.owner.delete(oldest);
    }
  }

  private finish(turn: ReaderTurn | null, end: TurnEnd, at: number, failure: string | null = null): void {
    if (!turn || turn.end) return;
    turn.end = end;
    turn.endedAt = at;
    turn.failure = failure;
  }

  private start(entry: Entry, text: string, at: number): ReaderTurn {
    const kind = kindOf(text);
    const promptId = entry.promptId ?? `u:${entry.uuid ?? this.turns.length}`;
    const turn: ReaderTurn = {
      promptId,
      uuid: entry.uuid ?? String(this.turns.length),
      kind,
      prompt: text,
      merged: [],
      promptSource: entry.promptSource ?? null,
      turnOrigin: entry.turnOrigin ?? null,
      startedAt: at,
      endedAt: null,
      end: null,
      failure: null,
      answer: "",
      apiErrors: 0,
      entries: [],
    };
    this.turns.push(turn);
    this.byId.set(promptId, turn);
    this.last = turn;
    return turn;
  }

  private user(entry: Entry, at: number): void {
    const text = textOf(entry.message?.content);
    const interrupted =
      entry.interruptedMessageId !== undefined || (text?.startsWith(INTERRUPT_MARKER) ?? false);
    if (interrupted) {
      const turn = this.turnOf(entry);
      this.claim(entry, turn);
      this.finish(turn, "stopped", at);
      return;
    }
    if (text === null || (entry.isMeta && entry.turnOrigin === undefined)) {
      this.claim(entry, this.turnOf(entry));
      return;
    }
    const kind = kindOf(text);
    if (text.startsWith("<bash-stdout>") || text.startsWith("<local-command-stdout>")) {
      const turn = this.turnOf(entry);
      this.claim(entry, turn);
      if (turn && (turn.kind === "bash" || turn.kind === "command" || turn.kind === "compact"))
        this.finish(turn, "finished", at);
      return;
    }
    if (entry.isCompactSummary) {
      this.claim(entry, this.turnOf(entry));
      return;
    }
    if (entry.promptId) this.withId = true;
    else if (kind === "prompt") this.withoutId = true;
    if (entry.promptId && this.byId.has(entry.promptId)) {
      this.claim(entry, this.byId.get(entry.promptId) ?? null);
      return;
    }
    // Claude Code writes a promptId on every turn; a transcript from before that field starts a turn at each prompt.
    if (!entry.promptId && kind === "prompt" && this.withId) {
      this.claim(entry, this.turnOf(entry));
      return;
    }
    const index = entry.turnPosition?.turnIndex;
    const same = index === undefined ? undefined : this.byIndex.get(index);
    if (same && same === this.last && !same.end && kind === "prompt" && entry.promptSource === "queued") {
      same.merged.push(text);
      this.claim(entry, same);
      return;
    }
    const turn = this.start(entry, text, at);
    if (index !== undefined) this.byIndex.set(index, turn);
    this.claim(entry, turn);
  }

  private assistant(entry: Entry, at: number): void {
    const turn = this.turnOf(entry);
    this.claim(entry, turn);
    if (!turn) return;
    const text = textOf(entry.message?.content);
    if (entry.isApiErrorMessage) {
      const code = entry.error ?? "unknown";
      this.finish(turn, "failed", at, isContextFullError(code, text ?? "") ? "context_full" : code);
      return;
    }
    if (text) turn.answer = text;
  }

  private system(entry: Entry, at: number): void {
    const turn = this.turnOf(entry);
    this.claim(entry, turn);
    if (!turn) return;
    switch (entry.subtype) {
      case "turn_duration":
        this.finish(turn, "finished", at);
        break;
      case "stop_hook_summary":
        if (entry.preventedContinuation !== true) this.finish(turn, "finished", at);
        break;
      case "local_command": {
        const printed =
          typeof entry.content === "string" ? /^<local-command-std(out|err)>/.exec(entry.content)?.[1] : null;
        if (turn.kind === "command" && printed) this.finish(turn, "finished", at);
        if (turn.kind === "compact" && printed === "err") this.finish(turn, "failed", at);
        break;
      }
      case "api_error":
        turn.apiErrors += 1;
        break;
      case "compact_boundary":
        if (turn.kind === "command" && !turn.end) turn.kind = "compact";
        if (turn.kind === "compact") this.finish(turn, "finished", at);
        break;
    }
  }

  private attachment(entry: Entry): void {
    const turn = this.turnOf(entry);
    this.claim(entry, turn);
    const a = entry.attachment;
    if (turn && a?.type === "queued_command" && typeof a.prompt === "string") turn.merged.push(a.prompt);
  }
}
