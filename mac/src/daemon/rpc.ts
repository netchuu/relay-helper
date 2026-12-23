import type { z } from "zod";
import {
  type BackgroundStopResult,
  type BackgroundTask,
  type ChatList,
  type ChatOpened,
  type DeliveryCheck,
  type EndResult,
  type HelperUpdateStarted,
  type MakeBackgroundResult,
  type ModelResult,
  type PermissionModeResult,
  REPLY_DATA_BYTES,
  type RpcError,
  type RpcMethod,
  RpcSchemas,
  type SendResult,
  type SessionCommands,
  type SessionResumed,
  type SessionStarted,
  STEP_RESULT_UNITS,
  type StepResult,
  sessionNameLength,
  type Turn,
  type TurnBash,
  type TurnCommand,
  type TurnFullResult,
  type TurnStats,
  type TurnStep,
} from "../../../protocol/index.ts";
import type { RelayConfig } from "../config.ts";
import { errMessage, log } from "../log.ts";
import { platform } from "../platform/index.ts";
import {
  AttachmentError,
  type AttachmentStore,
  attachmentFields,
  composeMessage,
  words,
} from "./attachments.ts";
import { ensurePushKey, revokeDevice } from "./auth.ts";
import { type BackgroundTracker, backgroundOf } from "./background.ts";
import type { Broker } from "./broker.ts";
import { canMakeBackground } from "./channel.ts";
import { chatFile, listChats } from "./chats.ts";
import { type CommandOutcome, Commands } from "./commands.ts";
import { agentStopField, audit, type DB, getSetting } from "./db.ts";
import { detectDialog } from "./dialogs.ts";
import type { DialogWatcher } from "./dialogWatch.ts";
import { defaultEndOps, EndError, type EndOps, type EndWaits, endChat } from "./endChat.ts";
import type { EventLog } from "./events.ts";
import type { Handover } from "./handover.ts";
import type { HeldReplies } from "./held.ts";
import { type HelperUpdate, UpdateRefused } from "./helperUpdate.ts";
import {
  askToStopTask,
  coveredScreen,
  DeliveryError,
  DialogOpen,
  DraftInPrompt,
  defaultTypeOps,
  deliver,
  type KeyOps,
  PHONE_PREFIX,
  pressKey,
  readScreen,
  stopAgentByKeys,
  stopBackgroundShell,
  stopCanWait,
  stopRequestText,
  type TypeOps,
} from "./inject.ts";
import { liveActions, liveMessages, parseMessagesJson } from "./messages.ts";
import type { Notifier } from "./notifier.ts";
import { pendingPicks } from "./pendingPick.ts";
import { ModeSwitchError, offeredModes, switchPermissionMode } from "./permissionMode.ts";
import type { PresenceMonitor } from "./presence.ts";
import { fitEvent, fitPrompts } from "./promptFit.ts";
import {
  commandRouteOf,
  publicSession,
  type Registry,
  type SessionRecord,
  sessionAlive,
} from "./registry.ts";
import { withoutIdeContext } from "./render.ts";
import type { ReplyQueue } from "./replyQueue.ts";
import { SentMessages, sendIdsField } from "./sentMessages.ts";
import { slashCommandsFor } from "./slashCommands.ts";
import { openChat, openingChat, StartError, sessionDirectories, startSession } from "./startSession.ts";
import { liveStep, parseStepsJson } from "./steps.ts";
import { StopError, stopWaitsForSend, type TurnStopper } from "./stop.ts";
import type { SuggestionWatcher } from "./suggestion.ts";
import type { TerminalLauncher } from "./terminalHost.ts";
import { hasPieces, withoutOutput } from "./timeline.ts";
import {
  phoneMessagesWithPhotos,
  recordedPromptIds,
  startlessRows,
  TRANSCRIPT_TURN_PREFIX,
  transcriptPathFor,
  transcriptStepResult,
  transcriptTurns,
  transcriptTurnText,
  withoutRecordedCopies,
} from "./transcript.ts";

export interface RpcDeps {
  /** The phone messages' ledger; one is made when absent. */
  sent?: SentMessages;
  /** Sends for a chat wait while it moves to the person's terminal. */
  handover?: Handover;
  db: DB;
  events: EventLog;
  registry: Registry;
  broker: Broker;
  presence: PresenceMonitor;
  config: RelayConfig;
  /** Present when APNs or FCM is configured. */
  notifier?: Notifier | null;
  /** The real `claude` binary, for `session.start`; null or missing: starting isn't available. */
  claudeBin?: string | null;
  /** Where `session.start` runs a new session so the helper can type into it. */
  terminal?: TerminalLauncher | null;
  /** How `session.key` reaches terminals; tests swap them. */
  keyOps?: KeyOps;
  /** The phone's Stop (session.interrupt). */
  stopper?: TurnStopper;
  /** How `session.end` quits a session's process; tests swap them, and shorten the waits. */
  endOps?: Partial<EndOps>;
  endWaits?: EndWaits;
  /** How long a Stop waits for a message still being typed, and then for its turn to open; tests shorten them. */
  stopSendWaitMs?: { typing: number; turn: number };
  /** Replies Claude Code holds at the Mac (held-replies). */
  held?: HeldReplies;
  /** Replies an older helper left waiting; delivered at the next tick (reply-queue). */
  replies?: ReplyQueue;
  /** Photos and files from the phone (attachments). */
  attachments?: AttachmentStore;
  /** How replies reach terminals; tests swap them. */
  typeOps?: TypeOps;
  /** Whether a session's conversation is still on disk, so it can be resumed; tests replace the check. */
  hasTranscript?: (session: SessionRecord) => boolean;
  /** Claude Code's suggested next message per session; a message sent from the phone drops it. */
  suggestions?: SuggestionWatcher;
  /** Settles a dialog question by pressing the pick into the terminal. */
  dialogs?: DialogWatcher;
  /** The sessions' background tasks; Stop takes a stopped one off its list. */
  background?: BackgroundTracker;
  /** How long a phone's Stop for an agent waits for Claude's own stop call (default 30 s). */
  stopWaitMs?: number;
  /** How soon a held Stop looks again at a question or draft on screen (default 5 s). */
  stopRetryMs?: number;
  /** The phone's "Update" (helper-update); missing: the helper can't update itself. */
  helperUpdate?: HelperUpdate;
}

export type RpcOutcome = { result: unknown } | { error: RpcError };

/**
 * `overRelay`: the reply goes in one relay frame, so long prompt texts in it are cut. Direct callers pass none.
 * `pieces`: the phone reassembles pieces, so a reply of any size is sent whole and nothing is cut.
 * `dialogs`: the phone knows the queued reason `dialog`; any other is refused while a dialog is open.
 */
export type RpcOpts = { overRelay?: boolean; pieces?: boolean; dialogs?: boolean };

type Handler<M extends RpcMethod> = (
  params: z.infer<(typeof RpcSchemas)[M]>,
  actor: string,
  opts: RpcOpts,
) => Promise<unknown> | unknown;

class RpcFailure extends Error {
  constructor(
    readonly code: RpcError["code"],
    message: string,
    /** The session can be continued with `session.resume` (RpcError.canResume). */
    readonly canResume?: true,
  ) {
    super(message);
  }
}

/** Newest-first items, oldest dropped until the JSON fits one reply. */
function fitReply<T>(items: T[], opts: RpcOpts, reserve = 0): T[] {
  if (opts.pieces) return items;
  let size = 2 + reserve;
  const kept: T[] = [];
  for (const item of opts.overRelay ? items.map(withoutStepOutputs) : items) {
    const bytes = Buffer.byteLength(JSON.stringify(item)) + 1;
    if (kept.length === 0 && size + bytes > REPLY_DATA_BYTES) {
      // One turn alone is too big (a huge prompt): its prompt becomes a preview so the page always fits.
      const small = shrinkPrompt(item);
      kept.push(small);
      size += Buffer.byteLength(JSON.stringify(small)) + 1;
      continue;
    }
    size += bytes;
    if (size > REPLY_DATA_BYTES) {
      log.warn("session.turns cut to fit the frame limit", { kept: kept.length, of: items.length });
      break;
    }
    kept.push(item);
  }
  return kept;
}

/** A turn for a phone that doesn't reassemble pieces: its steps without their command output. */
function withoutStepOutputs<T>(item: T): T {
  const steps = (item as { steps?: TurnStep[] }).steps;
  return steps?.some(hasPieces) ? { ...item, steps: steps.map(withoutOutput) } : item;
}

/** A copy of a turn-like item with its `prompt` cut (never splitting a character) until its JSON fits one reply. */
function shrinkPrompt<T>(item: T): T {
  const prompt = (item as { prompt?: unknown }).prompt;
  if (typeof prompt !== "string") return item;
  let end = prompt.length;
  for (;;) {
    end = Math.floor(end * 0.7);
    if (end > 0 && isHighSurrogate(prompt.charCodeAt(end - 1))) end--;
    const cut = { ...item, prompt: end > 0 ? `${prompt.slice(0, end)}…` : "…" };
    if (end <= 0 || Buffer.byteLength(JSON.stringify(cut)) + 3 <= REPLY_DATA_BYTES) return cut;
  }
}

/** One piece of a long text for `turn.full`: from `offset`, as much as fits one reply, never splitting a character. */
function textPiece(text: string, offset: number): TurnFullResult {
  let end = Math.min(text.length, offset + 60_000);
  for (;;) {
    if (end < text.length && isHighSurrogate(text.charCodeAt(end - 1))) end--;
    const piece = text.slice(offset, end);
    if (end - offset <= 1 || Buffer.byteLength(JSON.stringify(piece)) <= REPLY_DATA_BYTES) {
      return end < text.length ? { text: piece, more: true, nextOffset: end } : { text: piece };
    }
    end = offset + Math.floor((end - offset) * 0.7);
  }
}

/** A step's result as `step.result` sends it: the start up to STEP_RESULT_UNITS, with a note when there is more. */
function stepResult(text: string): StepResult {
  if (text.length <= STEP_RESULT_UNITS) return { text };
  let end = STEP_RESULT_UNITS;
  if (isHighSurrogate(text.charCodeAt(end - 1))) end--;
  return {
    text: text.slice(0, end),
    truncated: true,
    total: text.length,
    note: `Only the first ${end.toLocaleString("en-US")} of ${text.length.toLocaleString("en-US")} characters are shown. The rest stays on the computer.`,
  };
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

type RpcCall = (method: string, params: unknown, actor: string, opts?: RpcOpts) => Promise<RpcOutcome>;

export type DaemonRpc = RpcCall & {
  /** Types the model and effort picks that waited for Claude to go idle; the daemon calls it before it drains queued replies. */
  applyPicks: (sessionId?: string) => Promise<void>;
  /** Carries out the phone Stops that waited for Claude Code to be free. */
  applyStops: () => Promise<void>;
};

/** Claude started working between the check and the typing: the pick waits. */
class StillBusy extends Error {}
/** A question or something unreadable is where the prompt should be: the pick waits for that instead. */
class ScreenBlocked extends StillBusy {}

// /background typed here; the process list needs a moment before the row reads as background.
const BACKGROUND_REPEAT_MS = 15_000;

export function createRpc(d: RpcDeps): DaemonRpc {
  const backgroundTyped = new Map<string, { at: number; via: MakeBackgroundResult["via"] }>();
  async function resumeSession(
    { sessionId, text }: { sessionId: string; text: string },
    actor: string,
    sendId?: string,
  ): Promise<SessionResumed> {
    if (!text.trim()) throw new RpcFailure("bad_request", "Write a message to continue the session with.");
    // Already being continued (the phone's Continue): the message follows it, no second start.
    const starting = openingChat(sessionId);
    if (starting) {
      await starting.catch(() => {});
      if (d.registry.get(sessionId)?.status !== "ended" && !d.registry.get(sessionId)?.idleStopped) {
        await send(sessionId, text, undefined, actor, sendId, true);
        audit(d.db, actor, "session.resume", { sessionId, chars: text.length });
        return { via: "headless" } satisfies SessionResumed;
      }
    }
    d.registry.endIfDead(sessionId);
    const session = d.registry.get(sessionId);
    if (!session) throw new RpcFailure("not_found", "session not found");
    if (!d.terminal || !d.claudeBin)
      throw new RpcFailure("unavailable", "Sessions can't be continued on this computer.");
    // Never a second copy of a session that is still alive: its terminal, app or editor has the process.
    if (holdsProcess(session))
      throw new RpcFailure(
        "conflict",
        "This session is still running on the computer. Reply to it instead of continuing it again.",
      );
    if (session.status !== "ended" && session.pid === null && !session.idleStopped)
      throw new RpcFailure(
        "conflict",
        "This session is still listed as running. Reply to it instead of continuing it again.",
      );
    if (!hasTranscript(session))
      throw new RpcFailure("not_found", "This session's conversation is no longer on the computer.");
    // The chat opens in a terminal of Relay's own, an ordinary Claude Code session, and the text is typed into it.
    try {
      await openChat({
        registry: d.registry,
        claudeBin: d.claudeBin,
        terminal: d.terminal,
        sessionId,
        chatId: sessionId,
        chatExists: true,
      });
    } catch (err) {
      if (err instanceof StartError) throw new RpcFailure(err.code, err.message);
      throw err;
    }
    await send(sessionId, text, undefined, actor, sendId, true);
    audit(d.db, actor, "session.resume", { sessionId, chars: text.length });
    return { via: "headless" } satisfies SessionResumed;
  }

  /** The turn a session is working on right now, or null. */
  const liveTurn = (sessionId: string, opts: RpcOpts) => {
    const rev = d.events.rev(sessionId);
    const shown = opts.overRelay && !opts.pieces ? withoutOutput<TurnStep> : (a: TurnStep) => ({ ...a });
    const row = d.db
      .query(
        "SELECT id, prompt, started_at FROM turns WHERE session_id = ? AND ended_at IS NULL AND started_at IS NOT NULL ORDER BY started_at DESC LIMIT 1",
      )
      .get(sessionId) as { id: string; prompt: string | null; started_at: number } | null;
    if (!row) return null;
    const step = liveStep(sessionId, row.id);
    const files = attachmentFields(d.db, sessionId, row.prompt, row.id);
    const messages = liveMessages(sessionId, row.id);
    const actions = liveActions(sessionId, row.id);
    return {
      ...agentStopField(d.db, row.id),
      ...sendIdsField(d.db, row.id),
      turnId: row.id,
      prompt: row.prompt ?? "",
      startedAt: row.started_at,
      rev,
      ...files,
      ...(step ? { step } : {}),
      ...(messages.length ? { messages } : {}),
      ...(actions.length ? { actions: actions.map(shown) } : {}),
    };
  };

  // A phone's Stop that can't run now is held on its task (`stopping`) and carried out by `applyStops`.
  const HELD: BackgroundStopResult = { outcome: "held", message: "Relay will stop it when Claude is free." };
  const claudeTaken = (sessionId: string) => {
    const status = d.registry.get(sessionId)?.status;
    return status === "working" || status === "waiting";
  };
  const stopsPending = new Map<string, Promise<BackgroundStopResult>>();
  /** When a held Stop that met a question or a draft may look at the screen again. */
  const lookAgainAt = new Map<string, number>();

  const stopTask = (
    sessionId: string,
    task: BackgroundTask,
    actor: string,
  ): Promise<BackgroundStopResult> => {
    const key = `${sessionId}\0${task.id}`;
    const pending = stopsPending.get(key);
    if (pending) return pending;
    const run = carryOutStop(sessionId, task, actor).finally(() => stopsPending.delete(key));
    stopsPending.set(key, run);
    return run;
  };

  async function carryOutStop(
    sessionId: string,
    task: BackgroundTask,
    actor: string,
  ): Promise<BackgroundStopResult> {
    d.background?.stopBegan(sessionId, task.id);
    let result: BackgroundStopResult;
    try {
      result = await attemptStop(sessionId, task);
    } catch (err) {
      d.background?.stopFailed(sessionId, task.id, "Relay couldn't stop it. Stop it at the computer.");
      throw err;
    }
    if (result.outcome === "held") d.background?.stopHeld(sessionId, task.id);
    else if (result.outcome === "unreachable") d.background?.stopFailed(sessionId, task.id, result.message);
    else d.background?.remove(sessionId, task.id, result.outcome === "stopped");
    // A held stop that looks again every few seconds is not news each time.
    if (actor !== "queue" || result.outcome !== "held")
      audit(d.db, actor, "session.stopBackground", { sessionId, taskId: task.id, outcome: result.outcome });
    return result;
  }

  async function attemptStop(sessionId: string, task: BackgroundTask): Promise<BackgroundStopResult> {
    const session = d.registry.get(sessionId);
    if (!session || session.status === "ended")
      return { outcome: "unreachable", message: "This session has ended." };
    if (claudeTaken(sessionId)) return HELD;
    if (task.kind === "agent") return stopAgentOnce(session, task);
    const command = task.detail ?? task.title;
    const others = backgroundOf(sessionId)
      .filter((t) => t.kind === "shell" && t.id !== task.id)
      .map((t) => t.detail ?? t.title);
    return inOrder(sessionId, async () => {
      if (claudeTaken(sessionId)) return HELD;
      const result = await stopBackgroundShell(session, command, d.typeOps ?? defaultTypeOps, others);
      return stopCanWait(result.message) ? HELD : result;
    });
  }

  /** Carries out the held Stops of sessions that are free, one per session at a time. */
  const stoppingIn = new Set<string>();
  async function applyStops(): Promise<void> {
    const runs: Promise<unknown>[] = [];
    for (const { sessionId, taskId } of d.background?.heldStops() ?? []) {
      const key = `${sessionId}\0${taskId}`;
      if (stoppingIn.has(sessionId) || claudeTaken(sessionId)) continue;
      if (Date.now() < (lookAgainAt.get(key) ?? 0)) continue;
      const task = backgroundOf(sessionId).find((t) => t.id === taskId);
      if (!task) continue;
      stoppingIn.add(sessionId);
      runs.push(
        stopTask(sessionId, task, "queue")
          .then((result) => {
            if (result.outcome === "held") lookAgainAt.set(key, Date.now() + (d.stopRetryMs ?? 5000));
            else lookAgainAt.delete(key);
          })
          .finally(() => stoppingIn.delete(sessionId)),
      );
    }
    await Promise.all(runs);
  }

  // The Stop for an agent: the keys of Claude Code's agent list when the screen can be read, else a plain
  // request typed into the idle prompt; Claude's own TaskStop call is the proof of that one.
  const stopAgentOnce = async (
    session: SessionRecord,
    task: { id: string; title: string },
  ): Promise<BackgroundStopResult> => {
    const unreachable = (message: string) => ({ outcome: "unreachable" as const, message });
    if (!d.background) return unreachable("Relay can't stop it from here. Stop it at the computer.");
    const ops = d.typeOps ?? defaultTypeOps;
    const keyed = await inOrder(session.id, async () =>
      claudeTaken(session.id) ? null : stopAgentByKeys(session, task.title, ops),
    );
    if (!keyed) return HELD;
    if (keyed.done === "stopped") {
      d.background.taskStopEnded(session.id, task.id, false, null);
      return { outcome: "stopped", message: "Stopped." };
    }
    if (keyed.done === "unreachable") return unreachable(keyed.message);
    const waiting = d.background.awaitTaskStop(session.id, task.id, d.stopWaitMs ?? 30_000);
    const forget = d.background.expectStopRequest(session.id, stopRequestText(task.id), {
      taskId: task.id,
      name: task.title,
    });
    try {
      const asked = await inOrder(session.id, async () =>
        claudeTaken(session.id) ? null : askToStopTask(session, task.id, ops),
      );
      if (!asked?.sent) {
        forget();
        waiting.cancel();
        return !asked || stopCanWait(asked.message) ? HELD : unreachable(asked.message);
      }
      const answer = await waiting.answer;
      if (answer === "stopped") return { outcome: "stopped", message: "Stopped." };
      if (answer === "finished") return { outcome: "finished", message: "It had already finished." };
      if (answer === "failed") return unreachable("Claude couldn't stop it. Stop it at the computer.");
      return unreachable("Claude hasn't stopped it yet. Look in the chat.");
    } finally {
      waiting.cancel();
    }
  };

  function syncSince(sinceSeq: number, opts: RpcOpts) {
    const oldest = d.events.oldestSeq();
    const latestSeq = d.events.latestSeq();
    const eventLogId = getSetting<string | null>(d.db, "eventLogId", null);
    const logId = eventLogId ? { eventLogId } : {};
    // First connect, too far behind (events pruned) or ahead of a log that started again: a snapshot plus the current seq.
    if (sinceSeq === 0 || sinceSeq < oldest - 1 || sinceSeq > latestSeq) {
      const sessions = d.registry.list().map(publicSession);
      const presence = d.presence.get();
      // The prompts get what the sessions and presence leave of one reply; long texts in them are cut if needed.
      const room = REPLY_DATA_BYTES - Buffer.byteLength(JSON.stringify({ sessions, presence })) - 1024;
      return {
        snapshot: {
          sessions,
          prompts:
            opts.overRelay && !opts.pieces
              ? fitPrompts(d.broker.listOpen(), Math.max(room, 0), "first")
              : d.broker.listOpen(),
          presence,
        },
        events: [],
        latestSeq,
        ...logId,
      };
    }
    // A replay cut by count or size says so, and its latestSeq is the last event sent, so the phone asks again.
    const page = d.events.syncPage(sinceSeq, {
      maxBytes: REPLY_DATA_BYTES,
      keepOversized: opts.pieces,
      fit: opts.overRelay && !opts.pieces ? fitEvent : undefined,
      dropped: (event, bytes) =>
        log.warn("sync left out an event too big for one reply", {
          seq: event.seq,
          type: event.type,
          bytes,
        }),
    });
    return page.more
      ? { events: page.events, latestSeq: page.latestSeq, more: true, ...logId }
      : { events: page.events, latestSeq: page.latestSeq, ...logId };
  }

  const handlers: { [M in RpcMethod]: Handler<M> } = {
    sync: ({ sinceSeq }, _actor, opts) => syncSince(sinceSeq, opts),

    "sessions.list": ({ includeEnded }) => d.registry.list(includeEnded).map(publicSession),

    "sessions.directories": () => sessionDirectories(d.db),

    "session.start": async ({ directory, text, name }, actor) => {
      try {
        const { sessionId } = await startSession({
          db: d.db,
          registry: d.registry,
          claudeBin: d.claudeBin,
          terminal: d.terminal,
          sent,
          directory,
          ...(text === undefined ? {} : { text }),
          ...(name ? { name } : {}),
        });
        // The directory and the length, never the message.
        audit(d.db, actor, "session.start", { sessionId, directory, chars: text?.length ?? 0 });
        return { sessionId } satisfies SessionStarted;
      } catch (err) {
        if (err instanceof StartError) throw new RpcFailure(err.code, err.message);
        throw err;
      }
    },

    "session.chats": ({ sessionId, query, offset, limit }) => {
      const session = d.registry.get(sessionId);
      if (!session) throw new RpcFailure("not_found", "session not found");
      const { chats, more } = listChats(session.cwd, {
        ...(query ? { query } : {}),
        offset,
        limit,
        isOpen: (id) => {
          const s = d.registry.get(id);
          return Boolean(s && s.status !== "ended");
        },
      });
      return (more ? { chats, more } : { chats }) satisfies ChatList;
    },

    "session.openChat": async ({ sessionId, chatId }, actor) => {
      d.registry.endIfDead(chatId);
      const chat = d.registry.get(chatId);
      // Never a second copy of a process that is still alive.
      if (chat?.status === "ended" && holdsProcess(chat))
        throw new RpcFailure("conflict", "This session is still running on the computer.");
      try {
        const opened = await openChat({
          registry: d.registry,
          claudeBin: d.claudeBin,
          terminal: d.terminal,
          sessionId,
          chatId,
          // Continuing itself: its conversation may be filed outside its folder, as for session.resume.
          chatExists: chatId === sessionId && chat !== null && hasTranscript(chat),
        });
        audit(d.db, actor, "session.openChat", {
          sessionId,
          chatId,
          alreadyOpen: Boolean(opened.alreadyOpen),
        });
        return opened satisfies ChatOpened;
      } catch (err) {
        if (err instanceof StartError) throw new RpcFailure(err.code, err.message);
        throw err;
      }
    },

    "session.resume": async (params, actor) => {
      const { sessionId, sendId } = params;
      // A repeat (the first call's reply was lost, or the terminal is still starting) never types a second message.
      if (sendId) {
        const earlier = sent.get(sessionId, sendId);
        if (earlier && (await earlier.catch(() => null))) return { via: "headless" } satisfies SessionResumed;
      }
      const resuming = resumeSession(params, actor, sendId);
      return await (sendId ? sent.track(sessionId, sendId, resuming) : resuming);
    },

    "session.turns": ({ sessionId, limit, before, withLive }, _actor, opts) => {
      const page = (reserve: number) => {
        // Inclusive of `before`: a turn closed by the next prompt ends exactly when that one started.
        const rows = d.db
          .query(
            "SELECT * FROM turns WHERE session_id = ? AND ended_at IS NOT NULL AND ended_at <= ? ORDER BY ended_at DESC, rowid DESC LIMIT ?",
          )
          .all(sessionId, before ?? Number.MAX_SAFE_INTEGER, limit) as TurnRow[];
        const recorded = rows.map((r) => ({
          ...toTurn(r),
          ...attachmentFields(d.db, sessionId, r.prompt, r.id),
          ...sendIdsField(d.db, r.id),
          ...commandField(d.db, r.id),
          ...bashField(d.db, r.id),
          ...agentStopField(d.db, r.id),
        }));
        if (recorded.length >= limit) return fitReply(recorded, opts, reserve);
        // Fill older history (before Relay's hooks saw this session) from Claude Code's transcript.
        const session = d.registry.get(sessionId);
        const path = session ? transcriptPathFor(session) : null;
        if (!session || !path) return fitReply(recorded, opts, reserve);
        const oldest = recorded.length ? Math.min(...recorded.map((t) => t.startedAt ?? t.endedAt)) : before;
        const older = transcriptTurns(sessionId, path, {
          limit: limit - recorded.length,
          previewChars: d.config.previewChars,
          working: session.status === "working" && recorded.length === 0,
          before: oldest,
          // Paging back fills the page from however far it takes; an empty page tells the phone the chat starts here.
          atLeast: before !== undefined ? limit - recorded.length : recorded.length ? 0 : 1,
          cwd: session.cwd,
          phoneMessages: phoneMessagesWithPhotos(d.db, sessionId),
          recorded: recordedPromptIds(d.db, sessionId),
        });
        return fitReply(
          [
            ...recorded,
            ...withoutRecordedCopies(older, startlessRows(d.db, sessionId)).map((t) => ({
              ...t,
              ...attachmentFields(d.db, sessionId, t.prompt),
            })),
          ],
          opts,
          reserve,
        );
      };
      if (!withLive) return page(0);
      const rev = d.events.rev(sessionId);
      // A phone that asked for it gets the running turn in the same reply, so opening a chat is one round trip.
      const live = liveTurn(sessionId, opts);
      return { turns: page(Buffer.byteLength(JSON.stringify(live)) + 32), live, rev };
    },

    "session.send": async ({ sessionId, text: message, attachments: ids, sendId }, actor, opts) => {
      // A retried message gets the first answer, never typed twice; a failed one is sent again.
      if (sendId) {
        for (;;) {
          const earlier = sent.get(sessionId, sendId);
          if (!earlier) break;
          const first = await earlier.catch(() => null);
          if (!first) continue;
          audit(d.db, actor, "session.send", { sessionId, via: first.via, repeat: true });
          const held = first.via === "socket" && d.held?.isHeld(sessionId);
          return {
            via: first.via,
            ...(first.reason ? { reason: first.reason } : {}),
            ...(held ? { heldAtMac: true as const } : {}),
            repeat: true,
          } satisfies SendResult;
        }
      }
      const sending = send(sessionId, message, ids, actor, sendId, opts.dialogs === true);
      return await (sendId ? sent.track(sessionId, sendId, sending) : sending);
    },

    "session.delivered": async ({ sessionId, sendId }) => {
      const first = await sent.get(sessionId, sendId)?.catch(() => null);
      return (first ? { delivered: true, via: first.via } : { delivered: false }) satisfies DeliveryCheck;
    },

    "attachment.begin": (params, actor) => {
      const store = attachmentsOrFail();
      const session = d.registry.get(params.sessionId);
      if (!session || session.status === "ended") throw new RpcFailure("not_found", words.sessionGone);
      const upload = attempt(() => store.begin(params));
      audit(d.db, actor, "attachment.begin", {
        sessionId: params.sessionId,
        id: upload.id,
        size: params.size,
      });
      return upload;
    },

    "attachment.chunk": (params) => attempt(() => attachmentsOrFail().chunk(params)),

    "attachment.body": (params) => attempt(() => attachmentsOrFail().body(params)),

    "attachment.end": (params) => attempt(() => attachmentsOrFail().end(params)),

    "attachment.discard": async (params, actor) => {
      // A send that has taken its turn holds this file until it has delivered (or failed): wait, then delete.
      while (held.has(params.id)) await held.get(params.id);
      // A message that waits in the reply queue is typed later with this file's path: keep the file until then.
      const saved = d.attachments?.savedFile(params.id);
      if (saved && d.replies?.list(saved.sessionId).some((r) => r.text.includes(saved.path)))
        throw new RpcFailure("conflict", "A message that includes this file is waiting to be sent.");
      const result = attempt(() => attachmentsOrFail().discard(params));
      if (result.discarded) audit(d.db, actor, "attachment.discard", { id: params.id });
      return result;
    },

    "attachment.get": async (params) => {
      const store = attachmentsOrFail();
      try {
        return await store.get(params);
      } catch (err) {
        if (err instanceof AttachmentError) throw new RpcFailure(err.code, err.message);
        throw err;
      }
    },

    "session.rename": ({ sessionId, name }, actor) => {
      // Ended sessions too: they're still listed, and a resumed session keeps its ID.
      const renamed = d.registry.rename(sessionId, name);
      if (!renamed) throw new RpcFailure("not_found", "session not found");
      audit(d.db, actor, "session.rename", { sessionId, chars: name ? sessionNameLength(name) : 0 });
      return { ...publicSession(renamed), rev: d.events.rev(sessionId) };
    },

    "session.interrupt": async ({ sessionId, turnId }, actor) => {
      if (!d.stopper) throw new RpcFailure("unavailable", "stopping isn't available");
      const asked = d.registry.get(sessionId);
      log.info("session.interrupt asked", {
        sessionId,
        actor,
        status: asked?.status ?? null,
        pty: asked?.ptySocket ?? null,
      });
      try {
        await sendSettled(sessionId);
        return await d.stopper.interrupt(sessionId, actor, turnId);
      } catch (err) {
        if (err instanceof StopError) {
          // Unreachable because its process is gone: the chat has ended, nothing to press Esc on.
          if (err.code === "unavailable") {
            d.registry.endIfDead(sessionId);
            const now = d.registry.get(sessionId);
            if (!now || now.status === "ended" || now.idleStopped)
              throw new RpcFailure("conflict", "nothing to stop: the session isn't working");
          }
          log.info("session.interrupt refused", { sessionId, code: err.code, reason: err.message });
          throw new RpcFailure(err.code, err.message);
        }
        throw err;
      }
    },

    "session.key": async ({ sessionId, key }, actor) => {
      if (actor !== "cli") throw new RpcFailure("unauthorized", "keys can only be pressed from the Mac");
      const session = d.registry.get(sessionId);
      if (!session || session.status === "ended")
        throw new RpcFailure("not_found", "session not found or ended");
      const via = await pressKey(session, key, d.keyOps);
      if (!via) throw new RpcFailure("unavailable", "no terminal of this session took the key");
      audit(d.db, actor, "session.key", { sessionId, key, via });
      return { via };
    },

    "session.stopBackground": async ({ sessionId, taskId }, actor) => {
      const session = d.registry.get(sessionId);
      if (!session || session.status === "ended")
        throw new RpcFailure("not_found", "This session has ended.");
      const task = backgroundOf(sessionId).find((t) => t.id === taskId);
      const done = (result: BackgroundStopResult) => {
        audit(d.db, actor, "session.stopBackground", { sessionId, taskId, outcome: result.outcome });
        return result;
      };
      if (!task) return done({ outcome: "finished", message: "It had already finished." });
      if (task.kind !== "agent" && task.kind !== "shell")
        return done({
          outcome: "unreachable",
          message: "Relay can only stop shells and agents. Stop this at the computer.",
        });
      return stopTask(sessionId, task, actor);
    },

    "session.backgroundOutput": ({ sessionId, taskId }) => {
      if (!d.registry.get(sessionId)) throw new RpcFailure("not_found", "session not found");
      return d.background?.output(sessionId, taskId) ?? {};
    },

    "session.model": async ({ sessionId, model, effort }, actor) => {
      const queue = () => {
        pendingPicks.set(sessionId, model !== undefined ? "model" : "effort", (model ?? effort) as string);
        d.registry.publish(sessionId);
        audit(d.db, actor, "session.model", { sessionId, model, effort, via: "queued" });
        return { via: "queued" } satisfies ModelResult;
      };
      const session = d.registry.get(sessionId);
      if (!session || session.status === "ended")
        throw new RpcFailure("not_found", "This session has ended.");
      // A message already waiting goes after the pick, which the queue timer types first.
      // A pick already waiting keeps its place: typing this one now would let the older one overwrite it later.
      const waiting = pendingPicks.ids().includes(sessionId);
      if (waiting || modelBusy(sessionId) || (d.replies && d.replies.list(sessionId).length > 0))
        return queue();
      try {
        const res = await typePick(sessionId, model, effort);
        // Claude Code reports the model itself (PostModelSwitch); the effort comes with the status line.
        audit(d.db, actor, "session.model", { sessionId, model, effort, via: res.via });
        return { via: res.via } satisfies ModelResult;
      } catch (err) {
        if (err instanceof StillBusy) {
          const queued = queue();
          if (err instanceof ScreenBlocked) {
            pendingPicks.setBlocked(sessionId, true);
            lookAtBlock(sessionId);
          }
          return queued;
        }
        throw err;
      }
    },

    "session.makeBackground": async ({ sessionId }, actor) => {
      const recent = backgroundTyped.get(sessionId);
      if (
        recent &&
        Date.now() - recent.at < BACKGROUND_REPEAT_MS &&
        d.registry.get(sessionId)?.kind !== "background"
      )
        return { via: recent.via } satisfies MakeBackgroundResult;
      const session = d.registry.get(sessionId);
      if (!session || session.status === "ended")
        throw new RpcFailure("not_found", "This session has ended.");
      if (session.kind === "background" || !session.channel || !canMakeBackground(session.channel.kind))
        throw new RpcFailure("conflict", "This session can't be moved to the background from here.");
      if (modelBusy(sessionId))
        throw new RpcFailure("conflict", "Claude is working. Try again when it has finished.");
      const res = await inOrder(sessionId, async () => {
        const now = d.registry.get(sessionId);
        if (!now || now.status === "ended") throw new RpcFailure("not_found", "This session has ended.");
        if (modelBusy(sessionId))
          throw new RpcFailure("conflict", "Claude is working. Try again when it has finished.");
        const earlier = backgroundTyped.get(sessionId);
        if (earlier && Date.now() - earlier.at < BACKGROUND_REPEAT_MS && now.kind !== "background")
          return { via: earlier.via };
        const { locked } = await platform.presence.read({
          tmuxSockets: now.tmuxSocket ? [now.tmuxSocket] : [],
        });
        try {
          const sent = await deliver(
            now,
            "/background",
            { userTypingNow: false, preferTyping: true, locked: locked === true, terminalOnly: true },
            d.typeOps,
          );
          backgroundTyped.set(sessionId, { at: Date.now(), via: sent.via });
          return sent;
        } catch (err) {
          if (err instanceof DialogOpen) throw new RpcFailure("conflict", err.message);
          if (err instanceof DraftInPrompt)
            throw new RpcFailure(
              "conflict",
              "There is text in the prompt at the computer. Send or clear it first.",
            );
          if (err instanceof DeliveryError)
            throw new RpcFailure("unavailable", "Relay couldn't type into this session's terminal.");
          throw err;
        }
      });
      audit(d.db, actor, "session.makeBackground", { sessionId, via: res.via });
      return { via: res.via } satisfies MakeBackgroundResult;
    },

    "session.end": async ({ sessionId }, actor) => {
      const session = d.registry.get(sessionId);
      if (!session) throw new RpcFailure("not_found", "session not found");
      if (session.status === "ended") return { via: "ended" } satisfies EndResult;
      const typeExit = async (now: SessionRecord) => {
        if (!now.channel || now.channel.kind === "inbox" || now.channel.kind === "none") return false;
        const { locked } = await platform.presence.read({
          tmuxSockets: now.tmuxSocket ? [now.tmuxSocket] : [],
        });
        try {
          await deliver(
            now,
            "/exit",
            { userTypingNow: false, preferTyping: true, locked: locked === true, terminalOnly: true },
            d.typeOps,
          );
          return true;
        } catch (err) {
          if (err instanceof DialogOpen || err instanceof DraftInPrompt || err instanceof DeliveryError)
            return false;
          throw err;
        }
      };
      const ops = { ...defaultEndOps(d.claudeBin, typeExit), ...d.endOps };
      try {
        const via = await inOrder(sessionId, () => endChat(session, ops, d.endWaits));
        d.registry.end(sessionId, "stopped");
        audit(d.db, actor, "session.end", { sessionId, via });
        return { via } satisfies EndResult;
      } catch (err) {
        if (err instanceof EndError) throw new RpcFailure("unavailable", err.message);
        throw err;
      }
    },

    "session.permissionMode": async ({ sessionId, mode, wait }, actor) => {
      const session = d.registry.get(sessionId);
      if (!session || session.status === "ended")
        throw new RpcFailure("not_found", "This session has ended.");
      if (!offeredModes(sessionId).includes(mode))
        throw new RpcFailure("unavailable", "This session can't switch to that mode.");
      const queue = () => {
        pendingPicks.set(sessionId, "permissionMode", mode);
        d.registry.publish(sessionId);
        pendingPicks.setBlocked(sessionId, true);
        lookAtBlock(sessionId);
        audit(d.db, actor, "session.permissionMode", { sessionId, mode, via: "queued" });
        const current = d.registry.get(sessionId)?.permissionMode ?? "default";
        return { mode: current, queued: true } satisfies PermissionModeResult;
      };
      if (wait && d.broker.hasOpen(sessionId)) return queue();
      try {
        const shown = await inOrder(sessionId, async () => {
          const held = pendingPicks.get(sessionId).permissionMode;
          const now = await switchPermissionMode(session, mode, d.typeOps ?? defaultTypeOps);
          clearModePick(sessionId, held);
          return now;
        });
        audit(d.db, actor, "session.permissionMode", { sessionId, mode: shown });
        return { mode: shown } satisfies PermissionModeResult;
      } catch (err) {
        if (err instanceof ModeSwitchError) {
          if (wait && (await screenBlocked(session))) return queue();
          throw new RpcFailure("unavailable", err.message);
        }
        throw err;
      } finally {
        d.registry.publish(sessionId);
      }
    },

    "session.commands": ({ sessionId, withMenus }) => {
      const session = d.registry.get(sessionId);
      if (!session) throw new RpcFailure("not_found", "session not found");
      const route = commandRouteOf(session) ?? (canResume(session) ? "resume" : null);
      return {
        commands: slashCommandsFor(session.cwd, withMenus === true),
        run: route !== null && route !== "inbox",
        ...(route ? { route } : {}),
      } satisfies SessionCommands;
    },

    "session.dialog": async ({ sessionId, dialogId }, actor) => {
      if (!d.registry.get(sessionId)) throw new RpcFailure("not_found", "session not found");
      const result = (await d.dialogs?.close(sessionId, dialogId)) ?? "conflict";
      if (result === "conflict")
        throw new RpcFailure("conflict", "That question is no longer open on your computer.");
      if (result === "unavailable")
        throw new RpcFailure("unavailable", "This can only be closed on your computer.");
      audit(d.db, actor, "session.dialog", { sessionId, dialogId });
      return { ok: true };
    },

    "session.pin": ({ sessionId, pinned }, actor) => {
      // Ended sessions too: they keep the pin, and a resumed session comes back pinned.
      const updated = d.registry.pin(sessionId, pinned);
      if (!updated) throw new RpcFailure("not_found", "session not found");
      audit(d.db, actor, "session.pin", { sessionId, pinned });
      return { ...publicSession(updated), rev: d.events.rev(sessionId) };
    },

    "prompt.answer": async ({ promptId, answer }, actor) => {
      const res =
        (await d.dialogs?.answer(promptId, answer, actor)) ?? d.broker.answer(promptId, answer, actor);
      if (!res.ok) throw new RpcFailure(res.code, res.message);
      return { ok: true };
    },

    "prompts.open": (_params, _actor, opts) =>
      opts.overRelay && !opts.pieces
        ? fitPrompts(d.broker.listOpen(), REPLY_DATA_BYTES, "first")
        : d.broker.listOpen(),

    "prompts.recent": ({ limit }, _actor, opts) =>
      opts.overRelay && !opts.pieces ? fitPrompts(d.broker.listRecent(limit)) : d.broker.listRecent(limit),

    "turn.full": ({ turnId, offset }, _actor, opts) => {
      const piece = (text: string) => (opts.pieces ? { text: text.slice(offset) } : textPiece(text, offset));
      if (turnId.startsWith(TRANSCRIPT_TURN_PREFIX)) {
        const [sessionId, uuid] = turnId.slice(TRANSCRIPT_TURN_PREFIX.length).split(":");
        const session = sessionId ? d.registry.get(sessionId) : null;
        const path = session ? transcriptPathFor(session) : null;
        const text = path && uuid ? transcriptTurnText(path, uuid) : null;
        if (text === null) throw new RpcFailure("not_found", "turn not found");
        return piece(text);
      }
      const row = d.db.query("SELECT full_text FROM turns WHERE id = ?").get(turnId) as {
        full_text: string | null;
      } | null;
      if (!row) throw new RpcFailure("not_found", "turn not found");
      return piece(row.full_text ?? "");
    },

    "step.result": ({ sessionId, stepId }) => {
      const session = d.registry.get(sessionId);
      const path = session ? transcriptPathFor(session) : null;
      const text = path ? transcriptStepResult(path, stepId) : null;
      if (text === null) throw new RpcFailure("not_found", "step not found");
      return stepResult(text);
    },

    ping: () => ({ ok: true }),

    "presence.get": () => d.presence.get(),

    "presence.set": ({ mode }, actor) => {
      audit(d.db, actor, "presence.set", { mode });
      return d.presence.setMode(mode);
    },

    "device.registerPush": ({ platform, token, environment }, actor) => {
      const deviceId = actor.startsWith("device:") ? actor.slice("device:".length) : null;
      if (!deviceId) throw new RpcFailure("bad_request", "only a paired device can register for push");
      // Both services use apns_token; only APNs (hex) tokens are lowercased, FCM ones are case-sensitive.
      d.db
        .query("UPDATE devices SET apns_token = ?, apns_env = ?, push_platform = ? WHERE id = ?")
        .run(platform === "apns" ? token.toLowerCase() : token, environment, platform, deviceId);
      return { ok: true, pushEnabled: Boolean(d.notifier?.supports(platform)) };
    },

    resume: ({ eventCursor, pendingCmdIds }, _actor, opts) => ({
      ...syncSince(eventCursor, opts),
      commands: commands.status(pendingCmdIds),
    }),
    "helper.update": (_params, actor) => {
      if (!d.helperUpdate) throw new RpcFailure("unavailable", "This helper can't update itself.");
      try {
        const started = d.helperUpdate.request();
        audit(d.db, actor, "helper.update", {});
        return started satisfies HelperUpdateStarted;
      } catch (err) {
        if (err instanceof UpdateRefused) throw new RpcFailure(err.code, err.message);
        throw err;
      }
    },
    "device.unpair": (_params, actor) => {
      const deviceId = actor.startsWith("device:") ? actor.slice("device:".length) : null;
      if (!deviceId) throw new RpcFailure("bad_request", "only a paired device can unpair itself");
      return { ok: revokeDevice(d.db, deviceId, actor) };
    },

    "session.live": ({ sessionId }, _actor, opts) => liveTurn(sessionId, opts),

    "push.key": (_params, actor) => {
      const deviceId = actor.startsWith("device:") ? actor.slice("device:".length) : null;
      if (!deviceId) throw new RpcFailure("bad_request", "only a paired device has a push key");
      return { key: ensurePushKey(d.db, deviceId) };
    },

    "push.test": async ({ title, body }) => {
      if (!d.notifier)
        throw new RpcFailure("unavailable", "push is not configured: pair this computer with a relay");
      const sent = await d.notifier.pushAll({
        title: title ?? "Relay works",
        body: body ?? "Notifications from your Mac reach this phone.",
        category: "NOTICE",
        threadId: "relay",
        data: {},
      });
      return { sent };
    },
  };

  const sent =
    d.sent ??
    new SentMessages(undefined, undefined, undefined, d.db, (c) =>
      d.events.emit({ type: "message.state", ...c }),
    );
  const commands = new Commands(d.db);

  /** session.send without its `sendId`: checks the message, then types it in (or queues it) after earlier ones. */
  async function send(
    sessionId: string,
    message: string,
    ids: string[] | undefined,
    actor: string,
    sendId?: string,
    dialogs = false,
  ): Promise<SendResult> {
    const withFiles = (ids?.length ?? 0) > 0;
    if (!withFiles && !message) throw new RpcFailure("bad_request", words.empty);
    const session = d.registry.get(sessionId);
    const gone = (s: SessionRecord | null | undefined): boolean =>
      !s || s.status === "ended" || s.idleStopped === true;
    const goneError = (s: SessionRecord | null | undefined) =>
      new RpcFailure(
        "not_found",
        withFiles ? words.sessionGone : "session not found or ended",
        s && canResume(s) ? true : undefined,
      );
    if (!session || gone(session)) throw goneError(session);
    let text = message;
    let files = 0;
    if (withFiles) {
      const store = attachmentsOrFail();
      const refs = attempt(() => store.forSend(sessionId, ids ?? []));
      text = composeMessage(message, refs);
      files = refs.length;
    }
    // A dialog's question holds the message (a phone that knows the reason); any other prompt refuses it.
    if (d.broker.hasOpen(sessionId) && !(dialogs && d.replies && dialogAsked(sessionId)))
      throw new RpcFailure("conflict", "the session is waiting for an answer; answer its prompt instead");
    if (pendingPicks.ids().includes(sessionId)) await applyPicks(sessionId);
    // One send per session at a time, so messages arrive in the order they were sent.
    return await inOrder(sessionId, async () => {
      // A chat moving to the person's terminal has no typing route until it is done; then the new one counts.
      await d.handover?.settled(sessionId);
      // Waited behind a resume that failed: the session is still ended.
      const now = d.registry.get(sessionId);
      if (!now || gone(now)) throw goneError(now);
      // A file discarded while this message waited its turn: refuse whole rather than hand over a path that is gone.
      if (withFiles) attempt(() => attachmentsOrFail().forSend(sessionId, ids ?? []));
      // From here to the end of the delivery a discard of these files waits (no await between the check and the hold).
      let release = (): void => {};
      if (withFiles) {
        const done = new Promise<void>((resolve) => {
          release = resolve;
        });
        for (const id of ids ?? []) held.set(id, done);
      }
      try {
        const res = await sendNow(now, text, sendId, dialogs);
        lastTyped.set(sessionId, Date.now());
        // The hook that follows drops the suggestion too; this closes the gap before it arrives.
        if (!res.heldAtMac && d.suggestions?.clear(sessionId)) d.registry.publish(sessionId);
        if (files > 0 && res.via === "socket")
          d.events.emit({
            type: "session.notice",
            sessionId,
            level: "attention",
            text: "Sent as a note; images arrive as file paths.",
          });
        audit(d.db, actor, "session.send", { sessionId, via: res.via, chars: text.length, files });
        return res;
      } catch (err) {
        if (err instanceof DeliveryError) {
          // Its process is gone: the chat has ended, and the phone continues it with this message.
          d.registry.endIfDead(sessionId);
          const after = d.registry.get(sessionId);
          if (gone(after)) throw goneError(after);
          throw new RpcFailure("unavailable", err.message, canResume(session) ? true : undefined);
        }
        throw err;
      } finally {
        if (withFiles) for (const id of ids ?? []) held.delete(id);
        release();
      }
    });
  }

  const hasTranscript =
    d.hasTranscript ??
    ((s: SessionRecord) => transcriptPathFor(s) !== null || chatFile(s.cwd, s.id) !== null);

  /** A chat left with /clear or /resume keeps the pid of a process that went on to another chat, so it isn't its own. */
  function holdsProcess(session: SessionRecord): boolean {
    if (session.status === "ended" && (session.endReason === "clear" || session.endReason === "resume"))
      return false;
    return sessionAlive(session);
  }

  /** The session has no live Claude Code process and its conversation is on disk: `session.resume` can continue it. */
  function canResume(session: SessionRecord): boolean {
    if (!d.terminal || !d.claudeBin) return false;
    if (holdsProcess(session)) return false;
    if (session.status !== "ended" && session.pid === null && !session.idleStopped) return false;
    return hasTranscript(session);
  }

  const sending = new Map<string, Promise<unknown>>();
  /** When a message was last typed into each session: its turn starts a moment later, with the prompt hook. */
  const lastTyped = new Map<string, number>();
  // With the 0.4 s grace and 5 s marker wait this stays under the phone's 10 s request limit.
  const stopWait = d.stopSendWaitMs ?? { typing: 2000, turn: 1000 };

  const sendSettled = (sessionId: string) =>
    stopWaitsForSend(d.registry, sessionId, sending.get(sessionId), () => lastTyped.get(sessionId), stopWait);
  /** Attachment ids a send is delivering right now, each with a promise that settles when that send is over. */
  const held = new Map<string, Promise<void>>();

  /** Runs `fn` after the session's earlier sends have finished. */
  function inOrder<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const before = sending.get(sessionId) ?? Promise.resolve();
    const run = before.then(fn, fn);
    const settled = run.then(
      () => {},
      () => {},
    );
    sending.set(sessionId, settled);
    void settled.then(() => {
      if (sending.get(sessionId) === settled) sending.delete(sessionId);
    });
    return run;
  }

  /** Types the message in at once, or sends it by another route. */
  async function sendNow(
    session: SessionRecord,
    text: string,
    sendId?: string,
    dialogs = false,
  ): Promise<{ via: string; heldAtMac?: true; reason?: "dialog" }> {
    const sessionId = session.id;
    // The text waits for the prompt to come back (a phone that knows the reason), or the send is refused.
    const holdForDialog = (err: DialogOpen): { via: "queued"; reason: "dialog" } => {
      if (!dialogs || !d.replies) throw new RpcFailure("conflict", err.message);
      d.replies.add(sessionId, text, Date.now(), "dialog", sendId);
      d.events.emit({ type: "reply.waiting", sessionId, reason: "dialog" });
      lookAtBlock(sessionId);
      return { via: "queued", reason: "dialog" };
    };
    // The dialog's question is on the phone, or earlier messages still wait for one: this one goes behind them.
    if (
      dialogs &&
      (d.replies?.list(sessionId).some((r) => r.waitsFor === "dialog") ||
        (d.broker.hasOpen(sessionId) && dialogAsked(sessionId)))
    )
      return holdForDialog(new DialogOpen(""));
    // Fresh reading, not the 5 s presence poll: the lock decides whether the desktop app can be typed into.
    const { idleSeconds, locked } = await platform.presence.read({
      tmuxSockets: session.tmuxSocket ? [session.tmuxSocket] : [],
    });
    // Before typing: the UserPromptSubmit hook arrives before deliver() returns and must know it came from the phone.
    sent.noteText(sessionId, text, { delivering: true, ...(sendId ? { sendId } : {}) });
    // Watching for the hook before the post: a message through the inbox that Claude Code doesn't take is held.
    const watch = d.held?.expect(sessionId, `${PHONE_PREFIX}\n${text}`, { sendId });
    try {
      const { modelQuestion, ...res } = await deliver(
        session,
        text,
        {
          submitted: () => !sent.pending(sessionId, text),
          userTypingNow: idleSeconds !== null && idleSeconds < 8,
          preferTyping: d.config.preferTyping,
          locked: locked === true,
        },
        d.typeOps,
      );
      sent.delivered(sessionId, text);
      if (modelQuestion) lookAtBlock(sessionId);
      if (res.submitted === false) {
        const name = session.name ?? session.project ?? "the session";
        d.events.emit({
          type: "session.notice",
          sessionId,
          level: "error",
          text: `Your message to ${name} was typed but not sent. Press Enter at the computer, or send it again.`,
        });
      }
      if (res.via !== "socket") watch?.cancel();
      else if (watch && (await watch.wait())) return { ...res, heldAtMac: true };
      return res;
    } catch (err) {
      watch?.cancel();
      // Nothing was typed: a prompt the person types at the Mac next must not match this message.
      sent.drop(sessionId, text);
      if (err instanceof DialogOpen) return holdForDialog(err);
      // The chat moved to the person's terminal while this was typing into the one Relay ran: send it there.
      const moved = d.registry.get(sessionId);
      if (session.ptySocket && moved && moved.ptySocket !== session.ptySocket && moved.status !== "ended")
        return sendNow(moved, text, sendId, dialogs);
      throw err;
    }
  }

  /** The only thing the session asks is a terminal dialog's question. */
  const dialogAsked = (sessionId: string): boolean =>
    !!d.broker.openDialogOf(sessionId) && d.broker.listOpen(sessionId).every((p) => !!p.dialog);

  /** Claude is working or waiting for an answer: the prompt isn't free for a command. */
  const modelBusy = (sessionId: string) =>
    d.registry.get(sessionId)?.status === "working" || d.broker.hasOpen(sessionId);

  /** Types `/model` or `/effort` into the session once it's idle; throws `StillBusy` when Claude started working meanwhile. */
  async function typePick(sessionId: string, model: string | undefined, effort: string | undefined) {
    const command = model !== undefined ? `/model ${model}` : `/effort ${effort}`;
    return await inOrder(sessionId, async () => {
      const session = d.registry.get(sessionId);
      if (!session || session.status === "ended")
        throw new RpcFailure("not_found", "This session has ended.");
      if (modelBusy(sessionId)) throw new StillBusy();
      const { locked } = await platform.presence.read({
        tmuxSockets: session.tmuxSocket ? [session.tmuxSocket] : [],
      });
      try {
        const delivered = await deliver(
          session,
          command,
          {
            userTypingNow: false,
            preferTyping: true,
            locked: locked === true,
            terminalOnly: true,
          },
          d.typeOps,
        );
        if (delivered.modelQuestion) lookAtBlock(sessionId);
        if (delivered.modelQuestion === "other")
          throw new RpcFailure(
            "conflict",
            "Claude Code is asking something else. Answer it, then try again.",
          );
        return delivered;
      } catch (err) {
        // The pick waits for the question, as it does for a busy Claude.
        if (err instanceof DialogOpen) throw new ScreenBlocked();
        if (err instanceof DraftInPrompt)
          throw new RpcFailure(
            "conflict",
            "There is text in the prompt at the computer. Send or clear it first.",
          );
        if (err instanceof DeliveryError)
          throw new RpcFailure("unavailable", "This session can't be changed from the phone.");
        throw err;
      }
    });
  }

  /** A dialog, or something unreadable, sits where the prompt should be. */
  async function screenBlocked(session: SessionRecord): Promise<boolean> {
    const screen = await readScreen(session, d.typeOps ?? defaultTypeOps);
    return typeof screen === "string" && (detectDialog(screen) !== null || coveredScreen(screen));
  }

  /** Puts what blocked an action on the phone now, not at the watcher's next round. */
  const lookAtBlock = (sessionId: string) => void d.dialogs?.look(sessionId, true);

  const applyingPicks = new Map<string, Promise<boolean>>();

  /** Types the picks made while Claude worked (or one session's) as soon as it is idle; a failure drops them and tells the phone why. */
  async function applyPicks(only?: string): Promise<void> {
    for (const id of only ? [only] : pendingPicks.ids()) {
      // One run per session: a caller arriving mid-pick waits for it, then looks again for picks queued meanwhile.
      while (pendingPicks.ids().includes(id)) {
        const running = applyingPicks.get(id);
        if (running) {
          await running;
          continue;
        }
        const run = applyPicksFor(id).finally(() => applyingPicks.delete(id));
        applyingPicks.set(id, run);
        if (!(await run)) break;
      }
    }
  }

  async function applyPicksFor(id: string): Promise<boolean> {
    const session = d.registry.get(id);
    if (!session || session.status === "ended") {
      pendingPicks.clear(id);
      return true;
    }
    try {
      const mode = pendingPicks.get(id).permissionMode;
      if (mode !== undefined && !d.broker.hasOpen(id)) await applyMode(session);
      const { model, effort } = pendingPicks.get(id);
      if (model === undefined && effort === undefined)
        return pendingPicks.get(id).permissionMode === undefined;
      // Typing into a covered screen would only fail again each second.
      if (modelBusy(id)) return false;
      const blocked = await screenBlocked(session);
      pendingPicks.setBlocked(id, blocked);
      if (blocked) return false;
      for (const kind of ["model", "effort"] as const) {
        const value = pendingPicks.get(id)[kind];
        if (value === undefined) continue;
        const res = await typePick(
          id,
          kind === "model" ? value : undefined,
          kind === "effort" ? value : undefined,
        );
        // A newer pick that arrived while this one was typed stays queued.
        if (pendingPicks.get(id)[kind] === value) pendingPicks.clear(id, kind);
        d.registry.publish(id);
        audit(d.db, "queue", "session.model", { sessionId: id, [kind]: value, via: res.via });
      }
      if (pendingPicks.get(id).permissionMode !== undefined) return false;
    } catch (err) {
      if (err instanceof StillBusy) return false;
      const said = err instanceof RpcFailure || err instanceof ModeSwitchError;
      const message = said && err.message ? err.message : "Couldn't change the model. Try again.";
      if (!said) log.error("queued pick failed", { err: errMessage(err) });
      pendingPicks.clear(id);
      pendingPicks.refuse(id, message);
      d.registry.publish(id);
      pendingPicks.clearRefusal(id);
    }
    return true;
  }

  /** The held mode switch; it stays held while the screen is blocked. */
  async function applyMode(session: SessionRecord): Promise<void> {
    if (await screenBlocked(session)) return;
    try {
      const shown = await inOrder(session.id, async () => {
        // Read at its turn: a pick made while this one waited replaces or cancels it.
        const mode = pendingPicks.get(session.id).permissionMode;
        if (mode === undefined) return;
        const now = await switchPermissionMode(session, mode, d.typeOps ?? defaultTypeOps);
        clearModePick(session.id, mode);
        return now;
      });
      if (shown !== undefined)
        audit(d.db, "queue", "session.permissionMode", { sessionId: session.id, mode: shown });
    } catch (err) {
      if (err instanceof ModeSwitchError && (await screenBlocked(session))) return;
      throw err;
    }
    d.registry.publish(session.id);
  }

  /** Drops the held mode, unless another was picked since `mode` was read. */
  function clearModePick(sessionId: string, mode: string | undefined): void {
    if (pendingPicks.get(sessionId).permissionMode === mode) pendingPicks.clear(sessionId, "permissionMode");
  }

  function attachmentsOrFail(): AttachmentStore {
    if (!d.attachments) throw new RpcFailure("unavailable", "Files can't be sent to this computer.");
    return d.attachments;
  }

  const call: RpcCall = async (method, params, actor, opts = {}) => {
    // Own keys only: "toString", "constructor" and "__proto__" are `in` every object.
    if (!Object.hasOwn(RpcSchemas, method))
      return { error: { code: "bad_request", message: `unknown method ${method}` } };
    const m = method as RpcMethod;
    const parsed = RpcSchemas[m].safeParse(params ?? {});
    if (!parsed.success)
      return {
        error: {
          code: "bad_request",
          message: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
        },
      };
    try {
      const handler = handlers[m] as Handler<typeof m>;
      const run = () => handler(parsed.data as never, actor, opts);
      const cmdId = m === "resume" ? undefined : (parsed.data as { cmdId?: string }).cmdId;
      if (!cmdId) return await attemptCall(method, run);
      const once = await commands.once(cmdId, method, () => attemptCall(method, run));
      if ("unknown" in once)
        return {
          error: {
            code: "conflict",
            message:
              "The computer stopped while this ran, so it can't say whether it happened. Look in the chat.",
          },
        };
      // A repeated send says so, as one answered from the sent-messages record does.
      return once.repeat && m === "session.send" && "result" in once.outcome
        ? { result: { ...(once.outcome.result as object), repeat: true } }
        : once.outcome;
    } catch (err) {
      log.error("rpc failed", { method, err: errMessage(err) });
      return { error: { code: "internal", message: "internal error" } };
    }
  };

  async function attemptCall(method: string, run: () => Promise<unknown> | unknown): Promise<CommandOutcome> {
    try {
      return { result: await run() };
    } catch (err) {
      if (err instanceof RpcFailure)
        return {
          error: {
            code: err.code,
            message: err.message,
            ...(err.canResume ? { canResume: true as const } : {}),
          },
        };
      log.error("rpc failed", { method, err: errMessage(err) });
      return { error: { code: "internal", message: "internal error" } };
    }
  }
  return Object.assign(call, { applyPicks, applyStops });
}

/** Runs an attachment step, turning its refusal into the RPC error with the same plain sentence. */
function attempt<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof AttachmentError) throw new RpcFailure(err.code, err.message);
    throw err;
  }
}

interface TurnRow {
  id: string;
  session_id: string;
  prompt: string | null;
  full_text: string | null;
  summary: string | null;
  truncated: number;
  stats_json: string | null;
  failed: number;
  stopped: number;
  started_at: number | null;
  ended_at: number;
  steps_json?: string | null;
  messages_json?: string | null;
}

function commandField(db: DB, turnId: string): { command?: TurnCommand } {
  const row = db.query("SELECT name, args FROM turn_commands WHERE turn_id = ?").get(turnId) as {
    name: string;
    args: string | null;
  } | null;
  return row ? { command: { name: row.name, ...(row.args ? { args: row.args } : {}) } } : {};
}

function bashField(db: DB, turnId: string): { bash?: TurnBash } {
  const row = db.query("SELECT stdout, stderr, cut FROM turn_bash WHERE turn_id = ?").get(turnId) as {
    stdout: string;
    stderr: string;
    cut: number;
  } | null;
  if (!row) return {};
  // `cut` holds bits: 1 any part (also how older rows say it), 2 stdout, 4 stderr.
  return {
    bash: {
      stdout: row.stdout,
      stderr: row.stderr,
      ...(row.cut ? { cut: true } : {}),
      ...(row.cut & 2 ? { stdoutCut: true } : {}),
      ...(row.cut & 4 ? { stderrCut: true } : {}),
    },
  };
}

function toTurn(r: TurnRow): Turn {
  return {
    id: r.id,
    sessionId: r.session_id,
    // Turns recorded before the IDE context was left out still have it.
    prompt: r.prompt === null ? null : withoutIdeContext(r.prompt),
    summary: r.summary ?? "",
    fullLength: r.full_text?.length ?? 0,
    truncated: r.truncated === 1,
    stats: r.stats_json
      ? (JSON.parse(r.stats_json) as TurnStats)
      : { durationMs: null, toolCalls: 0, filesEdited: [] },
    failed: r.failed === 1,
    ...(r.stopped === 1 ? { stopped: true } : {}),
    startedAt: r.started_at,
    endedAt: r.ended_at,
    ...parseStepsJson(r.steps_json),
    ...parseMessagesJson(r.messages_json),
  };
}
