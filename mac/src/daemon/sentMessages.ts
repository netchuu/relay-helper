import type { MESSAGE_STATES, SendResult } from "../../../protocol/index.ts";
import { cleanTypedText } from "../shell/typedText.ts";
import type { DB } from "./db.ts";
import { PHONE_PREFIX, splitAttachmentPaths } from "./inject.ts";

/** How long a delivered message's `sendId` is remembered: longer than a failed bubble usually waits for Try Again. */
export const SENT_ID_TTL_MS = 24 * 3600_000;
/** At most this many remembered at once; the oldest go first. */
export const SENT_ID_MAX = 5_000;

export type MessageState = (typeof MESSAGE_STATES)[number];
/** Called on every change of a message's state; the daemon turns it into a `message.state` event. */
export type StateListener = (change: {
  sessionId: string;
  sendId: string;
  state: MessageState;
  turnId?: string;
  reason?: string;
}) => void;

/** The states in which the text reached the session or waits for it; a message in another one is sent again. */
const DELIVERED = "('queued', 'held', 'typed', 'started', 'ended')";

/**
 * Messages from the phone by their `sendId`, so one whose reply was lost is never typed twice: a repeat of
 * `session.send` with an id that was delivered gets the first send's result, and `session.delivered` can say whether
 * it arrived. A send still on its way is kept as its promise, so a repeat or a question waits for it. A send that
 * failed is forgotten at once (Try Again must send it). Every message also has a row in `sent_messages` (when given a
 database) with its state, so a helper restart doesn't forget it: this is the message ledger.
 */
export class SentMessages {
  private readonly sends = new Map<string, { at: number; result: Promise<SendResult> }>();
  /** What the phone typed per session, oldest first, until its prompt is bound: the one place a message meets its prompt. */
  private readonly typed = new Map<string, Typed[]>();
  /** First messages of sessions the phone is starting: their id isn't known until the launch returns. */
  private readonly launches = new Set<Launch>();
  /** Told when text is noted for a session (a slash command's echo is looked for from then on). */
  onNoted?: (sessionId: string) => void;

  constructor(
    private readonly ttlMs = SENT_ID_TTL_MS,
    private readonly max = SENT_ID_MAX,
    private readonly now: () => number = () => Date.now(),
    private readonly db?: DB,
    private readonly onState?: StateListener,
  ) {}

  /**
   * The send with this id in this session: its result, once it has one. Nil when there was none, it failed, or it's
   * forgotten. The promise rejects only for a send still on its way that then fails (it's forgotten by then).
   */
  get(sessionId: string, sendId: string): Promise<SendResult> | undefined {
    this.prune();
    const live = this.sends.get(key(sessionId, sendId))?.result;
    if (live || !this.db) return live;
    // Not in memory: delivered before a helper restart?
    try {
      const row = this.db
        .query(
          `SELECT via FROM sent_messages WHERE session_id = ? AND send_id = ? AND at >= ? AND state IN ${DELIVERED}`,
        )
        .get(sessionId, sendId, this.now() - this.ttlMs) as { via: SendResult["via"] } | null;
      return row ? Promise.resolve({ via: row.via }) : undefined;
    } catch {
      return undefined;
    }
  }

  /** Remembers a send that just started; it stays once it succeeds and goes if it fails. Returns its result. */
  track(sessionId: string, sendId: string, send: Promise<SendResult>): Promise<SendResult> {
    const k = key(sessionId, sendId);
    const entry = { at: this.now(), result: send };
    this.begin(sessionId, sendId, entry.at);
    // Forgotten before anyone waiting on it hears of the failure, so they find it gone and send it themselves.
    entry.result = send.then(
      (result) => {
        this.persist(sessionId, sendId, result, entry.at);
        return result.reason ? { via: result.via, reason: result.reason } : { via: result.via };
      },
      (err) => {
        if (this.sends.get(k) === entry) this.sends.delete(k);
        this.setState(sessionId, sendId, "failed", {
          reason: err instanceof Error ? err.message.slice(0, 200) : "error",
        });
        throw err;
      },
    );
    // Callers that never wait on it (no repeat came) mustn't see an unhandled rejection.
    entry.result.catch(() => {});
    this.sends.delete(k);
    this.sends.set(k, entry);
    this.prune();
    return send;
  }

  /** Drops a delivered send's id, so Try Again sends the message again. Its row stays, as failed. */
  forget(sessionId: string, sendId: string, reason = "lost"): void {
    this.sends.delete(key(sessionId, sendId));
    this.dropText(sessionId, sendId);
    this.setState(sessionId, sendId, "failed", { reason });
  }

  /** Moves a message on to a later state and tells the phones; false when the helper has no such message. */
  setState(
    sessionId: string,
    sendId: string,
    state: MessageState,
    extra: { turnId?: string; reason?: string } = {},
  ): boolean {
    if (!this.db) return false;
    try {
      const done = this.db
        .query(
          "UPDATE sent_messages SET state = ?, turn_id = COALESCE(?, turn_id), reason = ? WHERE session_id = ? AND send_id = ?",
        )
        .run(state, extra.turnId ?? null, extra.reason ?? null, sessionId, sendId);
      if (!done.changes) return false;
    } catch {
      return false;
    }
    this.onState?.({ sessionId, sendId, state, ...extra });
    return true;
  }

  /** The state a message is in, and the turn it started, once it has one. */
  state(
    sessionId: string,
    sendId: string,
  ): { state: MessageState; turnId?: string; reason?: string } | undefined {
    try {
      const row = this.db
        ?.query("SELECT state, turn_id, reason FROM sent_messages WHERE session_id = ? AND send_id = ?")
        .get(sessionId, sendId) as {
        state: MessageState;
        turn_id: string | null;
        reason: string | null;
      } | null;
      if (!row) return undefined;
      return {
        state: row.state,
        ...(row.turn_id ? { turnId: row.turn_id } : {}),
        ...(row.reason ? { reason: row.reason } : {}),
      };
    } catch {
      return undefined;
    }
  }

  private begin(sessionId: string, sendId: string, at: number): void {
    try {
      this.db
        ?.query(
          "INSERT OR REPLACE INTO sent_messages (session_id, send_id, via, at, state) VALUES (?, ?, '', ?, 'accepted')",
        )
        .run(sessionId, sendId, at);
    } catch {
      return;
    }
    this.onState?.({ sessionId, sendId, state: "accepted" });
  }

  private persist(sessionId: string, sendId: string, result: SendResult, at: number): void {
    let state: MessageState = result.via === "queued" ? "queued" : result.heldAtMac ? "held" : "typed";
    // The prompt's hook can arrive before the send returns: the message has started already.
    const now = this.state(sessionId, sendId)?.state;
    if (now === "started" || now === "ended") state = now;
    try {
      this.db
        ?.query(
          "UPDATE sent_messages SET via = ?, at = ?, state = ?, reason = ? WHERE session_id = ? AND send_id = ?",
        )
        .run(result.via, at, state, result.reason ?? null, sessionId, sendId);
    } catch {
      // Remembering across a restart is best effort: the send itself went through.
      return;
    }
    if (state !== now)
      this.onState?.({ sessionId, sendId, state, ...(result.reason ? { reason: result.reason } : {}) });
  }

  /** Text the phone is about to type: its prompt can bind to it. `delivering` text ages from `delivered`. */
  noteText(sessionId: string, text: string, opts: { sendId?: string; delivering?: boolean } = {}): void {
    const clean = cleanTypedText(text);
    const { body, paths } = splitAttachmentPaths(clean);
    const raw = paths.map((p) => p.replace(/^"|"$/g, ""));
    // A newer note of the same text replaces an earlier one nobody tracks, so the old one can't take its prompt.
    const list = (this.typed.get(sessionId) ?? []).filter(
      (t) => (!opts.sendId || t.sendId !== opts.sendId) && (t.sendId || t.bound || t.text !== clean),
    );
    const at = this.now();
    list.push({
      ...(opts.sendId ? { sendId: opts.sendId } : {}),
      text: clean,
      body: squash(body),
      paths: raw.map(squash),
      rawPaths: raw,
      at,
      notedAt: at,
      delivering: opts.delivering ?? false,
      bound: false,
    });
    this.typed.set(sessionId, list);
    this.onNoted?.(sessionId);
  }

  /** The text noted for this send was typed just now: its age starts here. */
  delivered(sessionId: string, text: string): void {
    const t = this.openList(sessionId).findLast((e) => e.text === cleanTypedText(text));
    if (!t) return;
    t.delivering = false;
    t.at = this.now();
  }

  /** Whether the text hasn't come back as a prompt yet (it isn't submitted). */
  pending(sessionId: string, text: string): boolean {
    return this.openList(sessionId).some((e) => e.text === cleanTypedText(text));
  }

  /** Nothing was typed for this text: no prompt can be its own. */
  drop(sessionId: string, text: string): void {
    const t = this.openList(sessionId).findLast((e) => e.text === cleanTypedText(text));
    if (t) this.discard(sessionId, [t]);
  }

  /** Nothing was typed for this send: no prompt can be its own. */
  dropText(sessionId: string, sendId: string): void {
    const list = (this.typed.get(sessionId) ?? []).filter((t) => t.sendId !== sendId);
    this.setList(sessionId, list);
  }

  /** What the phone typed in the session that no prompt has taken yet, oldest first. */
  open(sessionId: string): Typed[] {
    return this.openList(sessionId);
  }

  /** The sessions that had text noted in the last `ms`. */
  recent(ms: number): string[] {
    const now = this.now();
    return [...this.typed.keys()].filter((id) => this.openList(id).some((t) => now - t.notedAt < ms));
  }

  /** Forgets typed text without binding it (a blocked prompt, a session that ended). */
  discard(sessionId: string, gone: Typed[]): void {
    this.setList(
      sessionId,
      (this.typed.get(sessionId) ?? []).filter((t) => !gone.includes(t)),
    );
  }

  private setList(sessionId: string, list: Typed[]): void {
    if (list.length) this.typed.set(sessionId, list);
    else this.typed.delete(sessionId);
  }

  private openList(sessionId: string): Typed[] {
    return (this.typed.get(sessionId) ?? []).filter((t) => {
      if (t.bound) return false;
      if (!t.sendId) return this.now() - t.notedAt < UNTRACKED_KEEP_MS;
      const state = this.state(sessionId, t.sendId)?.state;
      return state === undefined || !["started", "ended", "dropped", "failed"].includes(state);
    });
  }

  /** The typed text a prompt is made of, oldest first. Changes nothing, so callers can decide before the turn binds. */
  match(sessionId: string, prompt: string): Typed[] {
    // A message through the inbox arrives inside Claude Code's own framing: the text follows the prefix.
    const at = prompt.indexOf(PHONE_PREFIX);
    const text = at < 0 ? prompt : prompt.slice(at + PHONE_PREFIX.length);
    return pick(this.openList(sessionId), squash(text), this.now());
  }

  /** The prompt of a turn reached the session: `sends` are bound to `turnId` and move to started. Their ids, oldest first. */
  commit(sends: Typed[], sessionId: string, turnId: string): string[] {
    for (const t of sends) {
      t.bound = true;
      t.turnId = turnId;
      if (t.sendId) this.setState(sessionId, t.sendId, "started", { turnId });
    }
    return sends.flatMap((t) => (t.sendId ? [t.sendId] : []));
  }

  /** A prompt reached the session: the sends it is made of bind to `turnId`. */
  bind(sessionId: string, prompt: string, turnId: string): string[] {
    return this.commit(this.match(sessionId, prompt), sessionId, turnId);
  }

  /** The phone starts a session in `cwd`: its first hook can beat the session id, so it is matched by folder and text. */
  noteLaunch(cwd: string, text: string): LaunchHandle {
    const clean = cleanTypedText(text);
    const { body, paths } = splitAttachmentPaths(clean);
    const raw = paths.map((p) => p.replace(/^"|"$/g, ""));
    const typed: Typed = {
      text: clean,
      body: squash(body),
      paths: raw.map(squash),
      rawPaths: raw,
      at: this.now(),
      notedAt: this.now(),
      delivering: false,
      bound: false,
    };
    const launch: Launch = { cwd, typed, expiresAt: Infinity };
    this.launches.add(launch);
    return {
      done: (sessionId) => {
        this.launches.delete(launch);
        if (!typed.bound) this.noteText(sessionId, text);
      },
      abort: () => void this.launches.delete(launch),
      // The session started but couldn't be looked up: its first hook is still the phone's text, for a while.
      keep: (ms = UNFOUND_LAUNCH_MS) => {
        launch.expiresAt = this.now() + ms;
        setTimeout(() => this.launches.delete(launch), ms).unref();
      },
    };
  }

  /** The first message of a session the phone is starting, when `prompt` in `cwd` is it; it is used up then. */
  takeLaunch(cwd: string | undefined, prompt: string): Typed | null {
    if (!cwd) return null;
    for (const l of this.launches) {
      if (l.expiresAt <= this.now()) this.launches.delete(l);
      else if (!l.typed.bound && l.cwd === cwd && pick([l.typed], squash(prompt), this.now()).length > 0) {
        l.typed.bound = true;
        return l.typed;
      }
    }
    return null;
  }

  /** The turn ended: its messages are answered. */
  ended(turnId: string): void {
    for (const r of this.rows(turnId, "started")) this.setState(r.session_id, r.send_id, "ended", { turnId });
  }

  /** Stop took the turn's prompt back into the input box: the messages wait to be submitted again. */
  putBack(turnId: string): void {
    for (const r of this.rows(turnId, "started", "ended")) {
      try {
        this.db
          ?.query("UPDATE sent_messages SET turn_id = NULL WHERE session_id = ? AND send_id = ?")
          .run(r.session_id, r.send_id);
      } catch {
        continue;
      }
      for (const t of this.typed.get(r.session_id) ?? []) if (t.sendId === r.send_id) t.bound = false;
      this.setState(r.session_id, r.send_id, "typed");
    }
  }

  private rows(turnId: string, ...states: MessageState[]): { session_id: string; send_id: string }[] {
    try {
      return (this.db
        ?.query(
          `SELECT session_id, send_id FROM sent_messages WHERE turn_id = ? AND state IN (${states.map(() => "?").join(",")}) ORDER BY rowid`,
        )
        .all(turnId, ...states) ?? []) as { session_id: string; send_id: string }[];
    } catch {
      return [];
    }
  }

  get size(): number {
    return this.sends.size;
  }

  private prune(): void {
    const oldest = this.now() - this.ttlMs;
    try {
      this.db?.query("DELETE FROM sent_messages WHERE at < ?").run(oldest);
    } catch {
      // see persist
    }
    for (const [id, list] of this.typed) {
      const fresh = list.filter((t) => t.at >= oldest);
      if (fresh.length) this.typed.set(id, fresh);
      else this.typed.delete(id);
    }
    for (const [k, entry] of this.sends) {
      if (entry.at >= oldest && this.sends.size <= this.max) break;
      this.sends.delete(k);
    }
  }
}

function key(sessionId: string, sendId: string): string {
  return `${sessionId}\u0000${sendId}`;
}

/** Text the phone typed: `body` and `paths` squashed for matching, `rawPaths` as they were typed. */
export type Typed = {
  sendId?: string;
  text: string;
  body: string;
  paths: string[];
  rawPaths: string[];
  at: number;
  notedAt: number;
  delivering: boolean;
  bound: boolean;
  turnId?: string;
};

type Launch = { cwd: string; typed: Typed; expiresAt: number };
export type LaunchHandle = {
  done: (sessionId: string) => void;
  abort: () => void;
  keep: (ms?: number) => void;
};

/** How soon after typing a message with files its caption alone is taken to be its prompt (the photo is reported after it). */
const IMAGE_CAPTION_MS = 15_000;
/** How long a launch whose session wasn't found keeps waiting for that session's first hook. */
export const UNFOUND_LAUNCH_MS = 30_000;
/** How long text without a `sendId` can still be matched to a prompt, for its photos (an unsent message submitted late). */
const UNTRACKED_KEEP_MS = 30 * 60_000;

/** Whitespace squashed and zero-width characters dropped, so two renderings of one message compare equal. */
export function squash(t: string): string {
  return t
    .replace(/[\u200b-\u200f\u2060\ufeff]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Text with files that was typed a while ago only binds to a prompt that shows an image: the caption alone may be a Mac prompt. */
function needsImage(t: Typed, now: number): boolean {
  return t.paths.length > 0 && now - t.notedAt >= IMAGE_CAPTION_MS;
}

/** Whether a prompt shows the images of a message that had files: an "[Image #N]" mark, or a path itself. */
function showsImage(prompt: string, paths: string[]): boolean {
  return prompt.includes("[Image #") || paths.some((p) => prompt.includes(p));
}

/** What is left of a prompt after the image marks and the files' paths: nothing when the sends made all of it. */
function leftOver(s: string, paths: string[]): string {
  let rest = s.replace(/\[Image #\d+\]/g, " ");
  for (const p of paths) rest = rest.split(p).join(" ");
  return squash(rest);
}

/**
 * The sends a prompt is made of. First a run of sends, oldest first, that is the whole prompt (Claude Code joins
 * prompts queued during a turn); else the oldest one whose text starts it. A send with no text binds to a prompt that
 * shows its image.
 */
function pick(open: Typed[], prompt: string, now: number): Typed[] {
  if (prompt === "") return [];
  for (let k = 0; k < open.length; k++) {
    const run: Typed[] = [];
    const gaps: string[] = [];
    let at = 0;
    for (const t of open.slice(k)) {
      const i = t.body === "" ? -1 : prompt.indexOf(t.body, at);
      if (i < 0) break;
      run.push(t);
      gaps.push(prompt.slice(at, i));
      at = i + t.body.length;
      const paths = run.flatMap((r) => r.paths);
      if (run.some((r) => needsImage(r, now)) && !showsImage(prompt, paths)) continue;
      if ([...gaps, prompt.slice(at)].every((g) => leftOver(g, paths) === "")) return run;
    }
  }
  const first = open.find((t) =>
    t.body !== ""
      ? prompt.startsWith(t.body) &&
        /^(\s|$)/.test(prompt.slice(t.body.length)) &&
        (!needsImage(t, now) || showsImage(prompt, t.paths))
      : prompt.startsWith("[Image #") || t.paths.some((p) => prompt.includes(p)),
  );
  return first ? [first] : [];
}

/** The `sendIds` field of a turn, from the ledger; absent when no phone message started it. */
export function sendIdsField(db: DB | undefined, turnId: string): { sendIds?: string[] } {
  try {
    const rows = db
      ?.query("SELECT send_id FROM sent_messages WHERE turn_id = ? ORDER BY rowid")
      .all(turnId) as { send_id: string }[] | undefined;
    return rows?.length ? { sendIds: rows.map((r) => r.send_id) } : {};
  } catch {
    return {};
  }
}
