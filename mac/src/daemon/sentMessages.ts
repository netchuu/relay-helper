import type { MESSAGE_STATES, SendResult } from "../../../protocol/index.ts";
import type { DB } from "./db.ts";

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
    const state: MessageState = result.via === "queued" ? "queued" : result.heldAtMac ? "held" : "typed";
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
    this.onState?.({ sessionId, sendId, state, ...(result.reason ? { reason: result.reason } : {}) });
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
    for (const [k, entry] of this.sends) {
      if (entry.at >= oldest && this.sends.size <= this.max) break;
      this.sends.delete(k);
    }
  }
}

function key(sessionId: string, sendId: string): string {
  return `${sessionId}\u0000${sendId}`;
}
