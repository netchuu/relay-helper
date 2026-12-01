import type { MESSAGE_STATES, SendResult } from "../../../protocol/index.ts";
import { cleanTypedText } from "../shell/typedText.ts";
import type { DB } from "./db.ts";
import { splitAttachmentPaths } from "./inject.ts";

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
  /** What each send typed, oldest first, until its prompt is bound: the one place a phone message meets its prompt. */
  private readonly typed = new Map<string, Typed[]>();

  constructor(
    private readonly ttlMs = SENT_ID_TTL_MS,
    private readonly max = SENT_ID_MAX,
    private readonly now: () => number = Date.now,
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

  /** The text of a send is about to be typed into the session: its prompt can bind to it from now on. */
  noteText(sessionId: string, sendId: string, text: string): void {
    const { body, paths } = splitAttachmentPaths(cleanTypedText(text));
    const list = (this.typed.get(sessionId) ?? []).filter((t) => t.sendId !== sendId);
    list.push({
      sendId,
      body: squash(body),
      paths: paths.map((p) => squash(p.replace(/^"|"$/g, ""))),
      at: this.now(),
    });
    this.typed.set(sessionId, list);
  }

  /** Nothing was typed for this send: no prompt can be its own. */
  dropText(sessionId: string, sendId: string): void {
    const list = (this.typed.get(sessionId) ?? []).filter((t) => t.sendId !== sendId);
    if (list.length) this.typed.set(sessionId, list);
    else this.typed.delete(sessionId);
  }

  /**
   * A prompt reached the session (`prompt` as Claude Code reported it): the sends it is made of, oldest first, are
   * bound to `turnId` and move to started. One prompt can be several joined sends; a send binds to one prompt.
   */
  bind(sessionId: string, prompt: string, turnId: string): string[] {
    const open = (this.typed.get(sessionId) ?? []).filter((t) => {
      const state = this.state(sessionId, t.sendId)?.state;
      return state !== undefined && !["started", "ended", "dropped", "failed"].includes(state);
    });
    const bound = pick(open, squash(prompt));
    for (const t of bound) this.setState(sessionId, t.sendId, "started", { turnId });
    return bound.map((t) => t.sendId);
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

type Typed = { sendId: string; body: string; paths: string[]; at: number };

/** Whitespace squashed and zero-width characters dropped, so two renderings of one message compare equal. */
export function squash(t: string): string {
  return t
    .replace(/[\u200b-\u200f\u2060\ufeff]/g, "")
    .replace(/\s+/g, " ")
    .trim();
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
function pick(open: Typed[], prompt: string): Typed[] {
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
      if ([...gaps, prompt.slice(at)].every((g) => leftOver(g, paths) === "")) return run;
    }
  }
  const first = open.find((t) =>
    t.body !== ""
      ? prompt.startsWith(t.body) && /^(\s|$)/.test(prompt.slice(t.body.length))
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
