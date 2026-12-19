import { statSync } from "node:fs";
import {
  type InterruptResult,
  type InterruptVia,
  TURN_MESSAGES_MAX,
  type Turn,
  type TurnStats,
} from "../../../protocol/index.ts";
import type { RelayConfig } from "../config.ts";
import { log } from "../log.ts";
import { attachmentFields } from "./attachments.ts";
import type { Broker } from "./broker.ts";
import { audit, type DB } from "./db.ts";
import type { EventLog } from "./events.ts";
import type { HeldReplies } from "./held.ts";
import {
  DeliveryError,
  defaultKeyOps,
  type KeyOps,
  notePutBack,
  postToInbox,
  pressEscape,
  readScreen,
  STOP_MESSAGE,
  STOP_TEXT,
} from "./inject.ts";
import type { SessionLedger } from "./ledger.ts";
import { finishedMessages, type MessageTracker, messagesJson, turnMessageFields } from "./messages.ts";
import { promptTextRead } from "./promptLine.ts";
import { redact } from "./redact.ts";
import type { Registry } from "./registry.ts";
import { compact } from "./render.ts";
import { type SentMessages, sendIdsField } from "./sentMessages.ts";
import { type StepTracker, stepsJsonOf, timelineFields } from "./steps.ts";
import { readTurn, type TurnInfo, transcriptPathFor } from "./transcript.ts";
import { CONTEXT_FULL, noteContextFull } from "./usage.ts";

/** A turn the transcript says nothing about. */
const NO_TURN_INFO: TurnInfo = {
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

/** The phone's Stop: interrupts the turn like Esc and ends it as stopped, since Claude Code runs no hook after one. */

/**
 * A Stop tapped while a message is still being typed, or just typed, waits for the turn it starts: there is nothing
 * to stop before it opens.
 */
export async function stopWaitsForSend(
  registry: Pick<Registry, "get">,
  sessionId: string,
  typing: Promise<unknown> | undefined,
  typedAt: () => number | undefined,
  wait: { typing: number; turn: number },
): Promise<void> {
  if (typing) await Promise.race([typing.catch(() => {}), Bun.sleep(wait.typing)]);
  // Read after the typing wait: the send records its time only once it has typed.
  const at = typedAt();
  if (at === undefined || Date.now() - at > wait.typing) return;
  const until = Date.now() + wait.turn;
  while (registry.get(sessionId)?.status === "idle" && Date.now() < until) await Bun.sleep(25);
}

export class StopError extends Error {
  constructor(
    readonly code: "not_found" | "conflict" | "unavailable",
    message: string,
  ) {
    super(message);
  }
}

export interface StopDeps {
  /** The phone messages' ledger: a turn put back returns its messages to typed. */
  sent?: SentMessages;
  db: DB;
  events: EventLog;
  registry: Registry;
  broker: Broker;
  config: Pick<RelayConfig, "previewChars">;
  keys?: KeyOps;
  inbox?: (socketPath: string, token: string | null, text: string) => Promise<void>;
  timing?: Partial<Timing>;
  /** Where the session's transcript is; tests point it at a fixture. */
  transcriptPath?: (session: NonNullable<ReturnType<Registry["get"]>>) => string | null;
  /** The live steps (turn-steps), shared with the hook handler: a stopped turn's are cleared and kept. */
  steps?: StepTracker;
  /** The live messages (live-messages), shared with the hook handler: a stopped turn stops being followed. */
  messages?: MessageTracker;
  /** Replies Claude Code holds at the Mac (held-replies): a stop message held there has stopped nothing. */
  held?: HeldReplies;
  /** The session's terminal screen; tests give a fixed one. */
  screen?: (session: NonNullable<ReturnType<Registry["get"]>>) => Promise<string | null | undefined>;
}

const bare = (t: string) => t.replace(/\s+/g, "");

/** The prompt line holds the turn's own prompt: a long one may show only its start (wrapped, or pasted text folded). */
export function promptIsBack(screen: string, prompt: string): boolean {
  const box = bare(promptTextRead(screen) ?? "");
  const own = bare(prompt);
  if (!box || !own) return false;
  const head = box.replace(/\[Pastedtext#\d+.*$/, "");
  return box === own || (head.length >= 12 && own.startsWith(head));
}

interface Timing {
  /** How long to wait for the turn reader to see the turn end after a Stop. */
  markerMs: number;
  /** How long to wait for Claude Code to start a turn with the stop message sent through the inbox. */
  inboxMs: number;
  pollMs: number;
  /** A second Stop within this time after an Esc sends no second Esc (two would open Claude Code's rewind menu). */
  repeatMs: number;
  /** A sweep ends an idle session's open turn on a finished answer only once the transcript has been quiet this long. */
  quietMs: number;
}

const TIMING: Timing = {
  markerMs: 5000,
  inboxMs: 3000,
  pollMs: 100,
  repeatMs: 2000,
  quietMs: 30_000,
};
/** Only turns this recent are failed when their session is found ended; older open rows are history. */
const DIED_WINDOW_MS = 24 * 3_600_000;
const DIED_NOTE = "Claude Code stopped before it finished.";
const withDiedNote = (text: string) => (text.trim() ? `${text.trimEnd()}\n\n${DIED_NOTE}` : DIED_NOTE);

const PUT_BACK_MIN_MS = 1_000;

/** The transcript holds the prompt and nothing Claude did after it. */
const unanswered = (info: TurnInfo) =>
  !info.finished &&
  !info.text &&
  info.toolCalls === 0 &&
  info.messages.length === 0 &&
  info.steps.length === 0 &&
  info.thoughts.length === 0;

interface LeftoverRow extends OpenTurn {
  session_id: string;
  ended_at: number | null;
  status: string;
}

interface OpenTurn {
  id: string;
  started_at: number | null;
  prompt: string | null;
}

export class TurnStopper {
  private readonly inflight = new Map<string, Promise<InterruptResult>>();
  private readonly lastEsc = new Map<
    string,
    { at: number; result: InterruptResult; turnId: string | null }
  >();
  /** The transcript's size and mtime, and whether the session was idle, when endLeftover last read a turn: unchanged, nothing new to find. */
  private readonly looked = new Map<string, string>();
  /** Turns Esc was pressed for that Claude Code never marked as ended: they end stopped once the session is idle or a newer turn starts. */
  private readonly escUnmarked = new Map<string, string>();
  /** When the stop message went into a session's inbox: the turn it starts is the Stop's own. */
  private readonly inboxSentAt = new Map<string, number>();
  private readonly t: Timing;
  private readonly keys: KeyOps;
  private readonly inbox: (socketPath: string, token: string | null, text: string) => Promise<void>;

  constructor(private readonly d: StopDeps) {
    this.t = { ...TIMING, ...d.timing };
    this.keys = d.keys ?? defaultKeyOps;
    this.inbox = d.inbox ?? ((path, token, text) => postToInbox(path, token, text, 5000, "now"));
  }

  /** session.interrupt. One stop at a time per session: a second call while one runs gets the same result. */
  interrupt(sessionId: string, actor: string, turnId?: string): Promise<InterruptResult> {
    const session = this.d.registry.get(sessionId);
    if (!session || session.status === "ended")
      throw new StopError("not_found", "session not found or ended");
    const running = this.inflight.get(sessionId);
    if (running) return running;
    if (session.status !== "working" && session.status !== "waiting")
      throw new StopError("conflict", "nothing to stop: the session isn't working");
    // A Stop kept on the phone arrives late: it only ever stops the turn it was pressed on.
    if (turnId !== undefined && this.openTurn(sessionId)?.id !== turnId)
      throw new StopError("conflict", "nothing to stop: that turn is over");
    // A quick second tap sends no second Esc (two open the rewind menu) and never stops a turn you haven't seen.
    // Same turn still running: the first tap's answer, unless a prompt opened, which is answered (no key).
    const recent = this.lastEsc.get(sessionId);
    if (recent && Date.now() - recent.at < this.t.repeatMs) {
      const open = this.openTurn(sessionId);
      const sameTurn = recent.turnId !== null && recent.turnId === (open?.id ?? null);
      if (!sameTurn) throw new StopError("conflict", "nothing to stop: the turn already stopped");
      if (!this.d.broker.hasOpen(sessionId)) return Promise.resolve(recent.result);
    }
    const p = this.run(sessionId, actor).finally(() => this.inflight.delete(sessionId));
    this.inflight.set(sessionId, p);
    return p;
  }

  private async run(sessionId: string, actor: string): Promise<InterruptResult> {
    const open = this.openTurn(sessionId);
    const done = (
      via: InterruptVia,
      turnId: string | null,
      heldAtMac = false,
      putBack = false,
    ): InterruptResult => {
      audit(this.d.db, actor, "session.interrupt", { sessionId, via, turnId });
      log.info("session interrupted", { sessionId, via, turnId });
      const result: InterruptResult = {
        via,
        turnId,
        ...(heldAtMac ? { heldAtMac: true as const } : {}),
        ...(putBack ? { putBack: true as const } : {}),
      };
      this.lastEsc.set(sessionId, { at: Date.now(), result, turnId: open?.id ?? null });
      return result;
    };

    // One send per kind of channel, then one confirmation: the turn reader sees the turn end.
    // 1. A prompt with a waiting hook: Claude Code's own deny-and-interrupt, in every terminal.
    // An elicitation only gets `decline`: Claude goes on, so the turn is stopped the normal way below.
    const elicitation = this.d.broker.stopTargetIsElicitation(sessionId);
    if (this.d.broker.stop(sessionId, actor) && !elicitation) {
      const seen = open ? await this.confirm(sessionId, open, this.t.markerMs) : null;
      // Claude Code denied the prompt itself: the turn is stopped even when its marker isn't written yet.
      const turnId = open ? (seen?.turnId ?? (seen?.ended ? null : this.endStopped(open.id))) : null;
      if (!open) this.d.registry.turnClosed(sessionId);
      return done("prompt", turnId);
    }

    // The turn may have ended while we looked; never press Esc on an idle prompt.
    const fresh = this.d.registry.get(sessionId);
    if (!fresh || fresh.status === "ended") throw new StopError("not_found", "session not found or ended");
    if (fresh.status !== "working" && fresh.status !== "waiting")
      throw new StopError("conflict", "nothing to stop: the session isn't working");

    // 2. Esc through the session's channel.
    const route = await pressEscape(fresh, this.keys);
    if (route) {
      const seen = open ? await this.confirm(sessionId, open, this.t.markerMs) : null;
      if (open && seen && !seen.ended && (await this.putBackOnScreen(fresh, open)))
        return done(route, open.id, false, true);
      if (open && seen && !seen.ended) {
        log.warn("no turn end after Esc", { sessionId, turnId: open.id });
        this.escUnmarked.set(sessionId, open.id);
        const now = this.d.registry.get(sessionId)?.status;
        if (now === "idle") return done(route, this.endStopped(open.id), false, false);
      }
      if (open && (seen?.turnId || seen?.putBack)) notePutBack(sessionId, open.prompt);
      return done(route, seen?.turnId ?? null, false, seen?.putBack === true);
    }

    // 3. The inbox: a "now" message aborts the turn and starts one with the stop request.
    if (fresh.socketPath) {
      const watch = this.d.held?.expect(sessionId, STOP_MESSAGE, { stop: true });
      this.inboxSentAt.set(sessionId, Date.now());
      try {
        await this.inbox(fresh.socketPath, fresh.socketToken, STOP_MESSAGE);
      } catch (err) {
        watch?.cancel();
        this.inboxSentAt.delete(sessionId);
        if (err instanceof DeliveryError) throw new StopError("unavailable", err.message);
        throw err;
      }
      const seen = open ? await this.confirm(sessionId, open, this.t.inboxMs) : null;
      if (!seen?.ended) return done("message", null, watch?.holdNow() === true);
      watch?.cancel();
      return done("inbox", seen.turnId);
    }

    throw new StopError("unavailable", "Relay has no way to reach this session");
  }

  /**
   * Esc cancelled a request that had no answer yet: the prompt is back in the box, but Claude Code may still report
   * the session busy and fire no Stop hook, so only the screen shows it. Ends the turn as put back.
   */
  private async putBackOnScreen(
    session: NonNullable<ReturnType<Registry["get"]>>,
    open: OpenTurn,
  ): Promise<boolean> {
    if (!open.prompt) return false;
    const screen = await (this.d.screen ?? ((s) => readScreen(s)))(session).catch(() => null);
    if (!screen || !promptIsBack(screen, open.prompt)) return false;
    const row = this.leftoverRows(session.id).find((r) => r.id === open.id);
    if (!row || !this.settle(row, [session.id], 0)?.putBack) return false;
    this.d.registry.turnPutBack(session.id);
    return true;
  }

  /** A new message is new work: the next Stop is its own, not a repeat of the last one. */
  forgetStop(sessionId: string): void {
    this.lastEsc.delete(sessionId);
  }

  /** What a new snapshot in the ledger changes: session statuses, and the turns it shows are over. */
  followSnapshot(ledger: SessionLedger): void {
    this.d.registry.followLedger();
    this.endLeftover(
      ledger.ids().filter((id) => ledger.get(id)?.source === "snapshot" && ledger.status(id) === "idle"),
    );
  }

  /**
   * The one rule that ends a turn nobody else did. A turn of an idle or ended session has nothing running, so it
   * ends by what the transcript says: Esc, a full context, an answer written, or a later prompt that replaced it.
   * In a working session only Esc ends one, since the prompts queued behind it run on. `idleIds` are sessions the
   * agents snapshot reports idle before the registry has caught up.
   */
  endLeftover(idleIds: string[] = []): void {
    const rows = this.leftoverRows();
    const open = new Set(rows.map((r) => r.id));
    for (const id of this.looked.keys()) if (!open.has(id)) this.looked.delete(id);
    for (const [sid, id] of this.escUnmarked) if (!open.has(id)) this.escUnmarked.delete(sid);
    for (const r of rows) if (!this.inflight.has(r.session_id)) this.settle(r, idleIds);
  }

  private leftoverRows(sessionId?: string): LeftoverRow[] {
    return this.d.db
      .query(
        `SELECT t.id, t.session_id, t.started_at, t.ended_at, t.prompt, s.status FROM turns t
         JOIN sessions s ON s.id = t.session_id
         WHERE t.full_text IS NULL AND t.stopped = 0 AND t.started_at IS NOT NULL
           AND (t.started_at > ? OR (t.ended_at IS NULL AND s.status != 'ended'))
           AND (? IS NULL OR t.session_id = ?)
         ORDER BY t.session_id, t.rowid`,
      )
      .all(Date.now() - DIED_WINDOW_MS, sessionId ?? null, sessionId ?? null) as LeftoverRow[];
  }

  /** What the transcript says about one open turn: ends it when the reader sees its end, and returns what it ended. */
  private settle(
    r: LeftoverRow,
    idleIds: string[],
    putBackAfterMs = PUT_BACK_MIN_MS,
  ): { id: string; putBack?: true } | null {
    const idle = r.status === "idle" || r.status === "ended" || idleIds.includes(r.session_id);
    const stamp = this.transcriptStamp(r.session_id);
    const seen = `${stamp}:${idle}`;
    // Claude Code writes no marker when the inbox's stop message cuts a turn off; the message starting the next turn is the sign.
    if (this.cutByInboxStop(r)) {
      const info = this.transcriptInfo(r.session_id, r.started_at as number, undefined, r.prompt);
      const id = this.endStopped(r.id, info);
      return id ? { id } : null;
    }
    // Esc got no marker from Claude Code, but the session went idle or moved on to a newer turn: the turn was stopped.
    if (this.escUnmarked.get(r.session_id) === r.id && (idle || r.ended_at !== null)) {
      this.escUnmarked.delete(r.session_id);
      const info = this.transcriptInfo(
        r.session_id,
        r.started_at as number,
        r.ended_at ?? undefined,
        r.prompt,
      );
      const id = this.endStopped(r.id, info);
      return id ? { id } : null;
    }
    if (stamp !== null && this.looked.get(r.id) === seen) return null;
    const startedAt = r.started_at as number;
    const info = this.transcriptInfo(r.session_id, startedAt, undefined, r.prompt);
    // The marker lands before the queued prompts: until the turn's own prompt is written, it reads the earlier turn's marker as its own.
    const stopped = info?.interrupted && (info.anchored || !this.queuedBehind(r));
    const ended = (id: string | null, putBack = false) =>
      id ? { id, ...(putBack ? { putBack: true as const } : {}) } : null;
    if (!idle) {
      if (stopped) return ended(this.endStopped(r.id, info));
      if (stamp !== null) this.looked.set(r.id, seen);
      return null;
    }
    // The process died mid-turn: no hook will close the turn.
    if (r.status === "ended" && r.ended_at === null)
      return ended(
        this.endStopped(
          r.id,
          { ...(info ?? NO_TURN_INFO), text: withDiedNote(info?.text ?? "") },
          false,
          true,
        ),
      );
    if (info?.failure === "context_full") {
      // The prompt didn't fit the context and Claude Code fired no Stop: the turn ends saying so.
      noteContextFull(r.session_id, true);
      return ended(this.endStopped(r.id, { ...info, text: CONTEXT_FULL }, false));
    }
    if (stopped) return ended(this.endStopped(r.id, info));
    if (r.ended_at !== null) return ended(this.endStopped(r.id, info, false));
    // The command scan ends it with what was printed: nothing was put back.
    if (info?.compactFailed) return null;
    if (info?.anchored && unanswered(info) && Date.now() - startedAt >= putBackAfterMs) {
      // Esc right after sending: the prompt is back in the box and Claude never answered
      const id = this.endStopped(r.id, undefined, true, false, true);
      notePutBack(r.session_id, r.prompt);
      return ended(id, true);
    }
    if (info?.done || (info?.finished && info.lastAt !== null && Date.now() - info.lastAt >= this.t.quietMs))
      return ended(this.endStopped(r.id, info, false)); // a Stop hook was missed, or Claude finished and nothing came after
    // A finished answer still inside the quiet time is read again by the next sweep: the clock moves, the transcript doesn't.
    const quietPending = info?.finished && info.lastAt !== null;
    if (stamp !== null && !quietPending && !(info?.anchored && unanswered(info))) this.looked.set(r.id, seen);
    return null;
  }

  /**
   * Stop was sent through the channel: waits until the turn reader sees the turn end, by the same rule that ends
   * any leftover turn. `turnId` is the turn the Stop ended; null when it finished on its own first or never ended.
   */
  private async confirm(
    sessionId: string,
    open: OpenTurn,
    waitMs: number,
  ): Promise<{ turnId: string | null; putBack: boolean; ended: boolean }> {
    const until = Date.now() + waitMs;
    let putBack = false;
    let cut: string | null = null;
    do {
      await Bun.sleep(this.t.pollMs);
      for (const r of this.leftoverRows(sessionId)) {
        const done = this.settle(r, [], 0);
        if (done?.putBack) putBack = true;
        if (done && done.id !== open.id) cut ??= done.id;
      }
      const row = this.d.db.query("SELECT full_text, stopped FROM turns WHERE id = ?").get(open.id) as {
        full_text: string | null;
        stopped: number;
      } | null;
      if (row && row.full_text === null) continue;
      return { turnId: putBack || row?.stopped ? open.id : (cut ?? null), putBack, ended: true };
    } while (Date.now() < until);
    return { turnId: cut, putBack, ended: false };
  }

  private cutByInboxStop(r: LeftoverRow): boolean {
    const sentAt = this.inboxSentAt.get(r.session_id);
    if (sentAt === undefined || r.ended_at === null) return false;
    const next = this.d.db
      .query(
        "SELECT prompt FROM turns WHERE session_id = ? AND started_at = ? AND id != ? AND rowid > (SELECT rowid FROM turns WHERE id = ?)",
      )
      .get(r.session_id, r.ended_at, r.id, r.id) as { prompt: string | null } | null;
    if (!next?.prompt?.includes(STOP_TEXT) || r.ended_at < sentAt) return false;
    this.inboxSentAt.delete(r.session_id);
    return true;
  }

  /** A turn typed during an earlier answer, which it closed unanswered: until its own prompt is written, a marker isn't its. */
  private queuedBehind(turn: OpenTurn): boolean {
    return (
      this.d.db
        .query(
          "SELECT 1 FROM turns WHERE session_id = (SELECT session_id FROM turns WHERE id = ?) AND ended_at = ? AND rowid < (SELECT rowid FROM turns WHERE id = ?)",
        )
        .get(turn.id, turn.started_at, turn.id) !== null
    );
  }

  /** Ends a turn as failed (its process stopped or reported an error); raises no push of its own. */
  endFailed(turnId: string, text?: string): string | null {
    const row = this.d.db
      .query("SELECT session_id, started_at, prompt FROM turns WHERE id = ?")
      .get(turnId) as { session_id: string; started_at: number | null; prompt: string | null } | null;
    if (!row) return null;
    if (text) return this.endStopped(turnId, { ...NO_TURN_INFO, text }, false, true);
    const info = row.started_at
      ? this.transcriptInfo(row.session_id, row.started_at, undefined, row.prompt)
      : null;
    return this.endStopped(
      turnId,
      { ...(info ?? NO_TURN_INFO), text: withDiedNote(info?.text ?? "") },
      false,
      true,
    );
  }

  /** Ends a turn as stopped and announces it once; the session goes idle unless a newer turn already started. */
  endStopped(
    turnId: string,
    known?: TurnInfo | null,
    stopped = true,
    failed = false,
    putBack = false,
  ): string | null {
    const row = this.d.db
      .query(
        "SELECT id, session_id, prompt, full_text, started_at, ended_at, stopped FROM turns WHERE id = ?",
      )
      .get(turnId) as {
      id: string;
      session_id: string;
      prompt: string | null;
      full_text: string | null;
      started_at: number | null;
      ended_at: number | null;
      stopped: number;
    } | null;
    if (!row || row.full_text !== null || row.stopped) return null;
    const info =
      known ??
      (row.started_at ? this.transcriptInfo(row.session_id, row.started_at, undefined, row.prompt) : null);
    const full = redact(info?.text ?? "");
    const { text: summary, truncated } = compact(full, this.d.config.previewChars);
    const now = Date.now();
    const endedAt = row.ended_at ?? (stopped ? now : (info?.lastAt ?? now));
    const stats: TurnStats = {
      durationMs: row.started_at ? Math.max(0, (info?.endedAt ?? endedAt) - row.started_at) : null,
      toolCalls: info?.toolCalls ?? 0,
      filesEdited: info?.files ?? [],
    };
    this.d.steps?.endTurn(row.session_id, row.id);
    const timeline = timelineFields(info?.steps ?? [], info?.thoughts ?? []);
    const stepsJson = stepsJsonOf(timeline);
    // The transcript's messages without the answer, else what was sent live (live-messages).
    const liveSent = this.d.messages?.endTurn(row.session_id, row.id) ?? [];
    const messages = info
      ? finishedMessages(info.messages, info.text)
      : { messages: liveSent.slice(0, TURN_MESSAGES_MAX) };
    this.d.db
      .query(
        "UPDATE turns SET full_text = ?, summary = ?, truncated = ?, stats_json = ?, failed = ?, stopped = ?, ended_at = ?, steps_json = ?, messages_json = ? WHERE id = ?",
      )
      .run(
        full,
        summary,
        truncated ? 1 : 0,
        JSON.stringify(stats),
        failed ? 1 : 0,
        stopped ? 1 : 0,
        endedAt,
        stepsJson,
        messagesJson(messages),
        row.id,
      );
    const turn: Turn = {
      id: row.id,
      sessionId: row.session_id,
      prompt: row.prompt,
      summary,
      fullLength: full.length,
      truncated,
      stats,
      failed,
      startedAt: row.started_at,
      endedAt,
      ...(stopped ? { stopped: true } : {}),
      ...(putBack ? { putBack: true as const } : {}),
      ...(failed ? { died: true } : {}),
      ...(row.ended_at !== null && !stopped && !failed ? { replaced: true as const } : {}),
      ...timeline,
      ...turnMessageFields(messages),
      ...attachmentFields(this.d.db, row.session_id, row.prompt, row.id),
      ...sendIdsField(this.d.sent ? this.d.db : undefined, row.id),
    };
    this.d.events.emit({ type: "turn.done", turn });
    if (putBack) this.d.sent?.putBack(row.id);
    else this.d.sent?.ended(row.id);
    // Claude Code kept nothing of it, so nor does the history.
    if (putBack) this.d.db.query("DELETE FROM turns WHERE id = ?").run(row.id);
    if (row.ended_at === null) {
      const s = this.d.registry.get(row.session_id);
      if (s && s.status !== "ended")
        this.d.registry.turnClosed(row.session_id, summary ? { lastSummary: summary } : undefined);
    }
    log.info(failed ? "turn failed: process gone" : stopped ? "turn stopped" : "stale open turn ended", {
      turnId: row.id,
    });
    return row.id;
  }

  private transcriptStamp(sessionId: string): string | null {
    const session = this.d.registry.get(sessionId);
    const path = session ? (this.d.transcriptPath ?? transcriptPathFor)(session) : null;
    if (!path) return null;
    try {
      const st = statSync(path);
      return `${st.size}:${st.mtimeMs}`;
    } catch {
      return null;
    }
  }

  private transcriptInfo(
    sessionId: string,
    since: number,
    until?: number,
    prompt: string | null = null,
  ): TurnInfo | null {
    const session = this.d.registry.get(sessionId);
    const path = session ? (this.d.transcriptPath ?? transcriptPathFor)(session) : null;
    return path ? readTurn(path, since, until, session?.cwd ?? null, prompt) : null;
  }

  private openTurn(sessionId: string): OpenTurn | null {
    return this.d.db
      .query(
        "SELECT id, started_at, prompt FROM turns WHERE session_id = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1",
      )
      .get(sessionId) as OpenTurn | null;
  }
}
