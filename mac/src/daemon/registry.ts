import { existsSync } from "node:fs";
import { basename, dirname } from "node:path";
import type {
  BackgroundTask,
  CommandRoute,
  Session,
  SessionChannel,
  SessionKind,
  SessionStatus,
  TurnStep,
  Usage,
} from "../../../protocol/index.ts";
import { CHILD_PATH } from "../config.ts";
import { axAllowed, desktopTitle } from "../integrations/claudeDesktop.ts";
import { isIdeSessionSync } from "../integrations/ideExtension.ts";
import { errMessage, log } from "../log.ts";
import {
  processState,
  type SavedProcess,
  startedBeforeBoot,
  startTimeOf,
  writtenBeforeBoot,
} from "../platform/processIdentity.ts";
import { hostIdOf, readHostState } from "../shell/ptyHost.ts";
import { backgroundOf, stoppedField } from "./background.ts";
import {
  addressOf,
  type ChannelAddress,
  type ChannelKind,
  type ChannelRecord,
  canMakeBackground,
  EMPTY_ADDRESS,
  isResidual,
  kindOf,
  reportsRoute,
} from "./channel.ts";
import { chatFile } from "./chats.ts";
import type { DB } from "./db.ts";
import { atMacOfSession } from "./dialogWatch.ts";
import type { EventLog } from "./events.ts";
import { heldField, permissionModeField } from "./held.ts";
import { inboxUsable, terminalRoutesOf } from "./inject.ts";
import { type AgentRow, agentRowEnded, type SessionLedger } from "./ledger.ts";
import { sessionModels } from "./model.ts";
import { paneTargetOf } from "./paneTerminals.ts";
import { pendingPicks } from "./pendingPick.ts";
import { offeredModes } from "./permissionMode.ts";
import { withoutIdeContext } from "./render.ts";
import { liveStep } from "./steps.ts";
import { suggestionOf } from "./suggestion.ts";
import { cleanName } from "./text.ts";
import { transcriptLastActivity, transcriptPathFor } from "./transcript.ts";
import { usageOf } from "./usage.ts";

/** A "busy" session that hasn't written to its transcript for this long counts as idle (left open). */
export const STALE_MS = 30 * 60_000;

interface SessionRow {
  id: string;
  name: string | null;
  custom_name: string | null;
  pinned_at: number | null;
  cwd: string;
  project: string;
  branch: string | null;
  kind: string;
  status: string;
  title: string | null;
  pid: number | null;
  pid_start: number | null;
  ch_kind: string | null;
  ch_address: string | null;
  ch_resolved_at: number | null;
  moved_at: number | null;
  idle_stopped_at: number | null;
  open_turn: string | null;
  end_reason: string | null;
  replaced_by: string | null;
  replaces: string | null;
  transcript: string | null;
  started_at: number;
  updated_at: number;
  ended_at: number | null;
  last_summary: string | null;
}

export type EndReason = "exit" | "clear" | "resume" | "logout" | "closed" | "untrusted" | "stopped" | "other";

/** SessionEnd's `reason` as the phone's `endReason`; a reason this helper doesn't know is `other`. */
export function endReasonOf(reason: string | undefined): EndReason {
  switch (reason) {
    case "prompt_input_exit":
      return "exit";
    case "clear":
    case "resume":
    case "logout":
      return reason;
    default:
      return "other";
  }
}

function channelOfRow(r: SessionRow): ChannelRecord | null {
  if (!r.ch_kind || !r.ch_address) return null;
  try {
    return {
      kind: r.ch_kind as ChannelKind,
      address: { ...EMPTY_ADDRESS, ...JSON.parse(r.ch_address) },
      resolvedAt: r.ch_resolved_at ?? 0,
      movedAt: r.moved_at ?? null,
    };
  } catch {
    return null;
  }
}

export interface SessionRecord extends Session {
  pid: number | null;
  /** When `pid` started (ms); null for a session saved before that was recorded. */
  pidStart: number | null;
  tmuxPane: string | null;
  tmuxSocket: string | null;
  socketPath: string | null;
  socketToken: string | null;
  /** `relay shell`'s socket and token when the session runs in one (Zed's terminal). */
  ptySocket: string | null;
  ptyToken: string | null;
  /** When the chat moved from Relay's own terminal to the person's. */
  movedAt: number | null;
  /** The WezTerm pane or kitty window it runs in (paneTerminals.ts). */
  weztermPane: string | null;
  weztermSocket: string | null;
  kittyListenOn: string | null;
  kittyWindowId: string | null;
  transcript: string | null;
  /** The route the helper last resolved; absent for a session nothing has reported a terminal for. */
  channel?: ChannelRecord;
}

/** What the hook client reports about the Claude Code process it runs under. */
export interface HookEnv {
  socket?: string | null;
  token?: string | null;
  termProgram?: string | null;
  tmux?: string | null;
  tmuxPane?: string | null;
  claudePid?: number | null;
  entrypoint?: string | null;
  pty?: string | null;
  ptyToken?: string | null;
  weztermPane?: string | null;
  weztermSocket?: string | null;
  kittyListenOn?: string | null;
  kittyWindowId?: string | null;
  /** The id of the host terminal Relay started, when `pty` is that terminal's. */
  hostId?: string | null;
}

/**
 * Where Claude Code binds a session's inbox socket (`<dir>/<pid>.sock`): $XDG_RUNTIME_DIR, else the temp dir; /tmp/cc-socks on the Mac.
 * Hooks report the real path, so this only matters for sessions found by `claude agents`.
 */
export function socketDirs(env: Record<string, string | undefined>, uid: number | undefined): string[] {
  const dirs = [
    env.XDG_RUNTIME_DIR && `${env.XDG_RUNTIME_DIR}/cc-socks`,
    uid !== undefined && `/run/user/${uid}/cc-socks`,
    env.CLAUDE_CODE_TMPDIR && `${env.CLAUDE_CODE_TMPDIR}/cc-socks`,
    "/tmp/cc-socks",
    uid !== undefined && `/tmp/cc-socks-${uid}`,
  ];
  return [...new Set(dirs.filter((d): d is string => Boolean(d)))];
}

export function defaultSocketPath(pid: number | null): string | null {
  if (!pid) return null;
  for (const dir of socketDirs(process.env, process.getuid?.())) {
    const p = `${dir}/${pid}.sock`;
    if (existsSync(p)) return p;
  }
  return null;
}

/** A session with its channel record (the columns are NULL for a session that has none). */
const SELECT_SESSIONS = `SELECT s.*, ps.pid_start, c.kind AS ch_kind, c.address AS ch_address, c.resolved_at AS ch_resolved_at, c.moved_at, i.stopped_at AS idle_stopped_at, er.reason AS end_reason, sl.replaced_by, sl.replaces,
  (SELECT t.id FROM turns t WHERE t.session_id = s.id AND t.ended_at IS NULL ORDER BY t.started_at DESC LIMIT 1) AS open_turn
  FROM sessions s LEFT JOIN session_channels c ON c.session_id = s.id LEFT JOIN session_pid_starts ps ON ps.session_id = s.id LEFT JOIN idle_stopped_sessions i ON i.session_id = s.id LEFT JOIN session_end_reasons er ON er.session_id = s.id LEFT JOIN session_links sl ON sl.session_id = s.id`;

const cleanNullable = <T extends string | null>(s: T): T => (s == null ? s : (cleanName(s) as T));

function toRecord(r: SessionRow): SessionRecord {
  const channel = channelOfRow(r);
  const a = channel?.address ?? EMPTY_ADDRESS;
  const socketPath = a.socket ?? defaultSocketPath(r.pid);
  return {
    id: r.id,
    // A phone's name wins everywhere; Claude Code's stays as originalName.
    name: cleanNullable(r.custom_name ?? r.name),
    ...(r.custom_name ? { originalName: cleanNullable(r.name) } : {}),
    ...(r.pinned_at != null ? { pinnedAt: r.pinned_at } : {}),
    cwd: r.cwd,
    project: r.project,
    branch: r.branch,
    kind: (["interactive", "background"].includes(r.kind) ? r.kind : "unknown") as SessionKind,
    status: r.status as SessionStatus,
    title: cleanNullable(r.title),
    terminal: a.terminal,
    ...(r.idle_stopped_at != null && r.status !== "ended" ? { idleStopped: true as const } : {}),
    canReceive:
      r.status !== "ended" &&
      (r.idle_stopped_at != null ||
        Boolean(
          socketPath ||
            a.ptySocket ||
            (a.tmuxPane && a.tmuxSocket) ||
            paneTargetOf({
              weztermPane: a.weztermPane,
              weztermSocket: a.weztermSocket,
              kittyListenOn: a.kittyListenOn,
              kittyWindowId: a.kittyWindowId,
            }),
        )),
    startedAt: r.started_at,
    updatedAt: r.updated_at,
    lastSummary: r.last_summary,
    pid: r.pid,
    pidStart: r.pid_start ?? null,
    tmuxPane: a.tmuxPane,
    tmuxSocket: a.tmuxSocket,
    socketPath,
    socketToken: a.token,
    ptySocket: a.ptySocket,
    ptyToken: a.ptyToken,
    movedAt: r.moved_at ?? null,
    weztermPane: a.weztermPane,
    weztermSocket: a.weztermSocket,
    kittyListenOn: a.kittyListenOn,
    kittyWindowId: a.kittyWindowId,
    ...(channel ? { channel } : {}),
    transcript: r.transcript,
    ...(r.status === "ended" ? { endReason: r.end_reason ?? "other" } : {}),
    ...(r.status === "ended" && r.replaced_by ? { replacedBy: r.replaced_by } : {}),
    ...(r.replaces ? { replaces: r.replaces } : {}),
    ...(r.open_turn ? { turnId: r.open_turn } : {}),
  };
}

/** The public view sent to clients: never includes socket tokens or local paths beyond cwd. */
export function publicSession(s: SessionRecord): Session {
  // No process runs it: nothing live is shown, only what a message can continue.
  const over = s.status === "ended" || s.idleStopped === true;
  const atMac = atMacOfSession(s.id);
  return {
    id: s.id,
    name: s.name,
    cwd: s.cwd,
    project: s.project,
    branch: s.branch,
    kind: s.kind,
    status: atMac && !over ? "waiting" : s.status,
    ...(atMac && !over ? { atMac } : {}),
    ...(s.status === "ended" && s.endReason ? { endReason: s.endReason } : {}),
    ...(s.status === "ended" && s.replacedBy ? { replacedBy: s.replacedBy } : {}),
    ...(s.replaces ? { replaces: s.replaces } : {}),
    // Titles taken from an IDE prompt before its context was left out: what's left, or none.
    title: s.title === null ? null : withoutIdeContext(s.title) || null,
    terminal: s.terminal,
    canReceive: s.canReceive,
    startedAt: s.startedAt,
    updatedAt: s.updatedAt,
    lastSummary: s.lastSummary,
    ...(s.originalName !== undefined ? { originalName: s.originalName } : {}),
    ...(s.pinnedAt != null ? { pinnedAt: s.pinnedAt } : {}),
    ...stepOf(s),
    // Such a session runs nothing (its list is cleared right after this upsert goes out).
    ...(over ? {} : { ...backgroundField(s.id), ...stoppedField(s.id) }),
    ...replyRouteOf(s),
    ...channelField(s),
    ...commandsRunField(s),
    ...(over ? {} : { ...heldField(s.id), ...permissionModeField(s.id) }),
    ...(s.idleStopped && s.status !== "ended" ? { idleStopped: true as const } : {}),
    ...(s.movedAt != null && !over ? { movedToTerminal: true as const } : {}),
    // The menu of modes the phone can switch to: only where the helper can press Shift+Tab in the session's terminal.
    ...(over || !modeChangeable(s) ? {} : { permissionModes: offeredModes(s.id) }),
    // Model and effort as Claude Code reports them; left out for app sessions, which get no model picker.
    ...(over || !modelChangeable(s) ? {} : { ...modelOf(s.id), ...pickFields(s.id) }),
    // What is left of the limits (usage-left); an ended session shows none.
    ...(over ? {} : usageField(s.id)),
    // Claude Code's suggested next message (suggestion): only while idle, and only where messages can be sent.
    ...(s.status === "idle" && s.canReceive && !over ? suggestionField(s.id) : {}),
  };
}

function suggestionField(id: string): { suggestion?: string } {
  const suggestion = suggestionOf(id);
  return suggestion ? { suggestion } : {};
}

function usageField(id: string): { usage?: Usage } {
  const usage = usageOf(id);
  return usage ? { usage } : {};
}

let typingPreferred = true;
/** Whether messages are typed into the session (config `preferTyping`); off, they all go to the inbox. */
export function setTypingPreferred(on: boolean): void {
  typingPreferred = on;
}

/** How a reply would arrive: "typed" as the person's own input, or "labelled" through the inbox; absent if none can be sent. */
export function replyRouteOf(s: SessionRecord): {
  replyRoute?: "typed" | "labelled";
  replyFix?: "accessibility";
} {
  if (s.status === "ended") return {};
  if (s.idleStopped) return { replyRoute: "typed" };
  if (!typingPreferred) return inboxUsable(s) ? { replyRoute: "labelled" } : {};
  if (terminalRoutesOf(s, { promised: true }).length > 0) return { replyRoute: "typed" };
  if (process.platform !== "darwin") return inboxUsable(s) ? { replyRoute: "labelled" } : {};
  // The Claude desktop app and the editor extension: typed with Accessibility, which the phone can point to.
  const appSession = isAppSession(s);
  if (appSession && axAllowed()) return { replyRoute: "typed" };
  if (!inboxUsable(s)) return {};
  return appSession ? { replyRoute: "labelled", replyFix: "accessibility" } : { replyRoute: "labelled" };
}

/** Where a message to the session would go right now (see CommandRoute); null when it can't be sent. An ended session has none. */
export function commandRouteOf(
  s: SessionRecord,
  app: { isApp(s: SessionRecord): boolean; allowed(): boolean } = { isApp: isAppSession, allowed: axAllowed },
): CommandRoute | null {
  if (s.status === "ended") return null;
  // No process to type into: the next message continues it.
  if (s.idleStopped) return null;
  if (!typingPreferred) return inboxUsable(s) ? "inbox" : null;
  if (terminalRoutesOf(s, { promised: true }).length > 0) return "terminal";
  if (process.platform === "darwin" && app.isApp(s) && app.allowed()) return "app";
  return inboxUsable(s) ? "inbox" : null;
}

function commandsRunField(s: SessionRecord): { commandsRun?: boolean } {
  const route = commandRouteOf(s);
  return route ? { commandsRun: route !== "inbox" } : {};
}

function pickFields(
  id: string,
): Pick<Session, "pendingModel" | "pendingEffort" | "pendingPermissionMode" | "pickRefusal"> {
  const { model, effort, permissionMode } = pendingPicks.get(id);
  const refusal = pendingPicks.refusal(id);
  return {
    ...(model !== undefined ? { pendingModel: model } : {}),
    ...(effort !== undefined ? { pendingEffort: effort } : {}),
    ...(permissionMode !== undefined ? { pendingPermissionMode: permissionMode } : {}),
    ...(refusal !== undefined ? { pickRefusal: refusal } : {}),
  };
}

function modelOf(id: string): { model?: string; effort?: string } {
  const { model, effort } = sessionModels.get(id);
  return { ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}) };
}

/** A session of the Claude desktop app or an editor extension. */
function isAppSession(s: SessionRecord): boolean {
  return appRouteOf(s) !== null;
}

/** Which app a session of the Claude desktop app or an editor extension lives in; null for a terminal session. */
export function appRouteOf(s: SessionRecord): "desktop app" | "editor extension" | null {
  if (desktopTitle(s.id) !== null) return "desktop app";
  return isIdeSessionSync(transcriptPathFor(s)) ? "editor extension" : null;
}

/** Whether `/model` can be typed into the session's own terminal (not the desktop app, editors or inbox), so the phone may offer the picker. */
function modelChangeable(s: SessionRecord): boolean {
  if (s.idleStopped) return false;
  // An app session that names no terminal has none to find a tab in.
  return terminalRoutesOf(s, { promised: isAppSession(s) }).length > 0;
}

/** Whether Shift+Tab can reach the session: a Relay host or `relay wrap`, or a terminal the helper types into and reads (iTerm, tmux, WezTerm, kitty). */
function modeChangeable(s: SessionRecord): boolean {
  if (s.idleStopped) return false;
  if (s.ptySocket) return !!s.ptyToken && !!s.pid;
  return terminalRoutesOf(s, { promised: true }).length > 0;
}

/** The route a phone reaches the session by. A background session with a live process is typed into through a hidden `claude attach`, whatever pane it once sat in. */
function channelField(s: SessionRecord): { channel?: SessionChannel } {
  if (s.status === "ended") return {};
  if (s.kind === "background" && s.pid && !s.ptySocket) return { channel: { kind: "attach" } };
  if (!s.channel || s.channel.kind === "none") return {};
  return {
    channel: {
      kind: s.channel.kind,
      ...(isResidual(s.channel.kind) ? { limited: true as const } : {}),
      ...(canMakeBackground(s.channel.kind) ? { canBackground: true as const } : {}),
    },
  };
}

/** What still runs in the background (background-work); left out when nothing does. */
function backgroundField(id: string): { background?: BackgroundTask[] } {
  const tasks = backgroundOf(id);
  return tasks.length ? { background: tasks.map((t) => ({ ...t })) } : {};
}

/** The live step while the session works (turn-steps), so a phone that connects mid-turn sees it. */
function stepOf(s: SessionRecord): { step?: TurnStep; turnId?: string } {
  if (s.status !== "working" && s.status !== "waiting") return {};
  const step = liveStep(s.id);
  // The open row is what session.interrupt checks, so the id named here is always one it accepts.
  return { ...(step ? { step } : {}), ...(s.turnId ? { turnId: s.turnId } : {}) };
}

/** Pinned sessions first, newest pin first, like the phones; the rest keep their order. */
export function pinnedFirst<T extends Pick<Session, "pinnedAt">>(list: T[]): T[] {
  return [
    ...list.filter((s) => s.pinnedAt != null).sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0)),
    ...list.filter((s) => s.pinnedAt == null),
  ];
}

export class Registry {
  constructor(
    private readonly db: DB,
    private readonly events: EventLog,
  ) {}

  /** Ticks when a session is set working and when a check starts: a report taken before a prompt is out of date. */
  private tick = 0;
  private readonly workingAt = new Map<string, number>();
  /** Ticks when a hook last touched a session: a check that began earlier can't say the session is gone. */
  private readonly touchedAt = new Map<string, number>();
  private ledger: SessionLedger | null = null;

  /** From now on the ledger decides the status and kind of sessions the helper doesn't run itself. */
  useLedger(ledger: SessionLedger): void {
    this.ledger = ledger;
    // Seeded now: a snapshot would otherwise enter the live sessions with no turn history.
    this.followLedger();
  }

  /** Sessions whose Stop is being processed, by how many: the ledger's status isn't written to them meanwhile. */
  private readonly idleHeld = new Map<string, number>();

  holdLedgerIdle(id: string): void {
    this.idleHeld.set(id, (this.idleHeld.get(id) ?? 0) + 1);
  }

  releaseLedgerIdle(id: string): void {
    const n = (this.idleHeld.get(id) ?? 1) - 1;
    if (n > 0) this.idleHeld.set(id, n);
    else this.idleHeld.delete(id);
    if (n <= 0) this.followLedger([id], true);
  }

  /** Whether the ledger decides this session's status; the helper's own prompt bookkeeping then stays out of it. */
  ledgerDecides(id: string): boolean {
    return this.governed(this.get(id));
  }

  /** Whether the ledger, not a hook handler or reconcile, says what this session is doing. */
  private governed(s: SessionRecord | null): s is SessionRecord {
    return this.ledger !== null && s !== null && !s.idleStopped && !this.parked.has(s.id);
  }

  /**
   * Writes the ledger's status and kind for these sessions (all live ones by default) into their rows. A session
   * the ledger has not heard of yet starts from the status the row has. A hook's change counts as activity.
   */
  followLedger(ids?: string[], activity = false): void {
    const ledger = this.ledger;
    if (!ledger) return;
    const all = ids ?? [...new Set([...this.list().map((s) => s.id), ...ledger.ids()])];
    for (const s of all.map((id) => this.get(id))) {
      if (!this.governed(s) || this.idleHeld.has(s.id)) continue;
      ledger.seed(s.id, s.status, this.hasOpenTurn(s.id) ? true : this.turnsAllEnded(s.id) ? false : null);
      const entry = ledger.get(s.id);
      if (!entry) continue;
      // A session that hooks ended keeps the reason they gave; only a snapshot's end is news here.
      if (entry.status === "ended") {
        if (s.status !== "ended" && entry.source === "snapshot") this.endDead(s);
        continue;
      }
      if (entry.kind && entry.kind !== s.kind) {
        this.db.query("UPDATE sessions SET kind = ? WHERE id = ?").run(entry.kind, s.id);
        this.publish(s.id);
      }
      if (entry.status !== s.status) this.setStatus(s.id, entry.status, { keepUpdatedAt: !activity });
    }
  }

  get(id: string): SessionRecord | null {
    const row = this.db.query(`${SELECT_SESSIONS} WHERE s.id = ?`).get(id) as SessionRow | null;
    return row ? toRecord(row) : null;
  }

  list(includeEnded = false): SessionRecord[] {
    const rows = this.db
      .query(
        includeEnded
          ? `${SELECT_SESSIONS} ORDER BY s.updated_at DESC LIMIT 200`
          : `${SELECT_SESSIONS} WHERE s.status != 'ended' ORDER BY s.updated_at DESC`,
      )
      .all() as SessionRow[];
    return rows.map(toRecord);
  }

  /** Creates or refreshes a session from any hook event. Returns the record and whether it is new. */
  touch(
    id: string,
    fields: {
      cwd?: string;
      transcript?: string;
      env?: HookEnv;
      name?: string | null;
      kind?: SessionKind;
      /** A late SessionEnd for an ended chat keeps the chat it was cleared into. */
      keepSuccessor?: boolean;
    },
    /** False for bookkeeping (the periodic reconcile), so "updated 20 s ago" means real activity. */
    activity = true,
  ): { session: SessionRecord; created: boolean } {
    const now = Date.now();
    if (activity) this.touchedAt.set(id, ++this.tick);
    const existing = this.get(id);
    const env = fields.env ?? {};
    if (!existing) {
      const cwd = fields.cwd ?? process.env.HOME ?? "/";
      this.db
        .query(
          `INSERT INTO sessions (id, name, cwd, project, kind, status, pid, transcript, started_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'idle', ?, ?, ?, ?)`,
        )
        .run(
          id,
          fields.name ?? null,
          cwd,
          basename(cwd) || cwd,
          fields.kind ??
            (env.entrypoint === "sdk-ts" || env.entrypoint === "sdk-py" ? "background" : "unknown"),
          env.claudePid ?? null,
          fields.transcript ?? null,
          now,
          now,
        );
      this.savePidStart(id, env.claudePid ?? null);
      this.resolveChannel(id, env);
      void this.refreshGit(id, cwd);
      return { session: this.get(id) as SessionRecord, created: true };
    }
    // The hook runs under the live process, so its start time is read once per pid, not on every hook.
    const newStart = Boolean(env.claudePid) && (env.claudePid !== existing.pid || existing.pidStart === null);
    this.db
      .query(
        `UPDATE sessions SET
           cwd = COALESCE(?, cwd),
           transcript = COALESCE(?, transcript),
           name = COALESCE(?, name),
           pid = COALESCE(?, pid),
           status = CASE WHEN status = 'ended' THEN 'idle' ELSE status END,
           ended_at = NULL,
           updated_at = CASE WHEN ? THEN ? ELSE updated_at END
         WHERE id = ?`,
      )
      .run(
        fields.cwd ?? null,
        fields.transcript ?? null,
        fields.name ?? null,
        env.claudePid ?? null,
        activity ? 1 : 0,
        now,
        id,
      );
    if (existing.status === "ended") {
      this.db.query("DELETE FROM session_end_reasons WHERE session_id = ?").run(id);
      if (!fields.keepSuccessor)
        this.db.query("UPDATE session_links SET replaced_by = NULL WHERE session_id = ?").run(id);
    }
    if (newStart) this.savePidStart(id, env.claudePid ?? null);
    // A process of someone else's took the chat over.
    if (env.claudePid) this.clearKeptOpen(id);
    this.resolveChannel(id, env);
    return { session: this.get(id) as SessionRecord, created: false };
  }

  private savePidStart(id: string, pid: number | null): void {
    const start = pid ? startTimeOf(pid) : null;
    if (start === null) this.db.query("DELETE FROM session_pid_starts WHERE session_id = ?").run(id);
    else
      this.db
        .query("INSERT OR REPLACE INTO session_pid_starts (session_id, pid_start) VALUES (?, ?)")
        .run(id, start);
  }

  /** The route stored for a session, or null when nothing reported one. */
  channel(id: string): ChannelRecord | null {
    const row = this.db
      .query(
        "SELECT kind AS ch_kind, address AS ch_address, resolved_at AS ch_resolved_at, moved_at FROM session_channels WHERE session_id = ?",
      )
      .get(id) as SessionRow | null;
    return row ? channelOfRow(row) : null;
  }

  private saveChannel(id: string, address: ChannelAddress, movedAt: number | null): void {
    this.db
      .query(
        `INSERT INTO session_channels (session_id, kind, address, resolved_at, moved_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET kind = excluded.kind, address = excluded.address,
           resolved_at = excluded.resolved_at, moved_at = excluded.moved_at`,
      )
      .run(id, kindOf(address), JSON.stringify(address), Date.now(), movedAt);
  }

  /**
   * Computes the session's route from what a hook just reported and stores it in place of the last one, so nothing of
   * an earlier terminal stays. An env without any terminal field (the process list's pid) says nothing about the route.
   * The chat counts as moved when it was in a terminal Relay started (or `leavingHelper`, a process the helper ran)
   * and is not now.
   */
  resolveChannel(id: string, env: HookEnv, leavingHelper = false): void {
    if (!reportsRoute(env) && !leavingHelper) return;
    const prev = this.channel(id);
    const address = addressOf(env);
    if (address.ptySocket && this.terminalHeldByOther(address.ptySocket, id, env.claudePid ?? null)) {
      address.ptySocket = null;
      address.ptyToken = null;
      address.hostId = null;
    }
    // The host's own hooks name its socket without its id; the id belongs to the terminal, so a /clear or
    // /resume inside it takes it from any chat that shares the socket.
    if (address.ptySocket && !address.hostId)
      address.hostId =
        prev?.address.ptySocket === address.ptySocket && prev.address.hostId
          ? prev.address.hostId
          : (this.hostIdOfSocket(address.ptySocket) ?? hostIdOf(address.ptySocket));
    const wasRelays = prev?.address.hostId != null || leavingHelper;
    const movedAt = address.hostId ? null : wasRelays ? Date.now() : (prev?.movedAt ?? null);
    this.saveChannel(id, address, movedAt);
    if (address.ptySocket) this.releasePty(address.ptySocket, id, env.claudePid ?? null);
  }

  /** A live chat that still owns the terminal while the claimant is another process (a nested Claude Code): the claimant gets no key route into it. */
  private terminalHeldByOther(socket: string, self: string, claimantPid: number | null): boolean {
    const others = this.db
      .query<{ session_id: string }, [string, string]>(
        `SELECT c.session_id FROM session_channels c JOIN sessions s ON s.id = c.session_id
         WHERE json_extract(c.address, '$.ptySocket') = ? AND c.session_id != ? AND s.status != 'ended'`,
      )
      .all(socket, self);
    return others.some(
      ({ session_id }) =>
        !this.ownsTerminal(session_id, socket, this.channel(session_id)?.address.hostId ?? null, claimantPid),
    );
  }

  /** A terminal runs one chat: when a hook shows which, the live chats that still point at it lose it, so no key reaches the wrong one. */
  private releasePty(socket: string, owner: string, claimantPid: number | null): void {
    const others = this.db
      .query<{ session_id: string }, [string, string]>(
        `SELECT c.session_id FROM session_channels c JOIN sessions s ON s.id = c.session_id
         WHERE json_extract(c.address, '$.ptySocket') = ? AND c.session_id != ? AND s.status != 'ended'`,
      )
      .all(socket, owner);
    for (const { session_id: other } of others) {
      const prev = this.channel(other);
      if (!prev) continue;
      if (!this.ownsTerminal(other, socket, prev.address.hostId, claimantPid)) continue;
      this.saveChannel(
        other,
        { ...prev.address, ptySocket: null, ptyToken: null, hostId: null },
        prev.movedAt,
      );
      this.publish(other);
    }
  }

  /** A Claude Code started inside the terminal's chat inherits its socket: only the terminal's own process (or one that replaced a dead holder) takes it over. */
  private ownsTerminal(
    holder: string,
    socket: string,
    hostId: string | null,
    claimantPid: number | null,
  ): boolean {
    if (claimantPid === null) return true;
    const row = this.get(holder);
    if (!row || row.pid === null || row.pid === claimantPid || !sessionAlive(row)) return true;
    const state = hostId ? readHostState(dirname(socket), hostId) : null;
    return state?.pid === claimantPid;
  }

  private hostIdOfSocket(socket: string): string | null {
    const row = this.db
      .query<{ id: string | null }, [string]>(
        "SELECT json_extract(address, '$.hostId') AS id FROM session_channels WHERE json_extract(address, '$.ptySocket') = ? AND json_extract(address, '$.hostId') IS NOT NULL LIMIT 1",
      )
      .get(socket);
    return row?.id ?? null;
  }

  /** Called when a chat is kept open without its process: its open turn and prompts end there. */
  onKeptOpen?: (id: string) => void;

  /**
   * The chat stays listed as idle without a terminal or a process (the computer went down under it); the next
   * message continues it. `stopped_pid` stays empty: pids are reused after a boot.
   */
  keepOpen(id: string): void {
    this.db
      .query(
        "INSERT OR REPLACE INTO idle_stopped_sessions (session_id, stopped_at, stopped_pid) VALUES (?, ?, NULL)",
      )
      .run(id, Date.now());
    this.db.query("DELETE FROM session_end_reasons WHERE session_id = ?").run(id);
    this.db.query("UPDATE sessions SET pid = NULL, status = 'idle', ended_at = NULL WHERE id = ?").run(id);
    this.db.query("DELETE FROM session_pid_starts WHERE session_id = ?").run(id);
    const prev = this.channel(id);
    if (prev) this.saveChannel(id, EMPTY_ADDRESS, prev.movedAt);
    this.onKeptOpen?.(id);
    this.publish(id);
  }

  /**
   * Whether the chat's process went down with the computer: it started before this boot and its conversation is on
   * disk. A row with no saved start falls back to when the chat was last written.
   */
  private lostToReboot(s: SessionRecord): boolean {
    const before = s.pidStart !== null ? startedBeforeBoot(s.pidStart) : writtenBeforeBoot(s.updatedAt);
    return before && (transcriptPathFor(s) !== null || chatFile(s.cwd, s.id) !== null);
  }

  /**
   * After a reboot, chats that ended in the minutes before the helper stopped (a clean shutdown ends them first)
   * come back as kept open; `lastAlive` is when the earlier helper last ran.
   */
  reviveAfterReboot(lastAlive: number, windowMs = 120_000): number {
    if (!writtenBeforeBoot(lastAlive)) return 0;
    const rows = this.db
      .query<{ id: string }, [number]>(
        "SELECT id FROM sessions WHERE status = 'ended' AND ended_at >= ? ORDER BY ended_at",
      )
      .all(lastAlive - windowMs);
    let kept = 0;
    for (const { id } of rows) {
      const s = this.get(id);
      if (!s || (s.endReason !== "closed" && s.endReason !== "other") || s.replacedBy) continue;
      if (transcriptPathFor(s) === null && chatFile(s.cwd, s.id) === null) continue;
      this.keepOpen(s.id);
      kept++;
    }
    return kept;
  }

  /** The chat runs again (or ended): it is no longer kept open without a process. */
  clearKeptOpen(id: string): void {
    this.db.query("DELETE FROM idle_stopped_sessions WHERE session_id = ?").run(id);
  }

  /** Whether a hook comes from the process the helper stopped for being idle: it says nothing about the chat now. */
  fromStoppedProcess(id: string, claudePid: number | null | undefined, event?: string): boolean {
    const row = this.db
      .query("SELECT stopped_pid FROM idle_stopped_sessions WHERE session_id = ?")
      .get(id) as { stopped_pid: number | null } | null;
    if (typeof claudePid === "number") return claudePid === row?.stopped_pid;
    // A pid-less SessionEnd is the killed process's hook outliving it.
    return event === "SessionEnd" && row != null;
  }

  /** The hooks recorded turns for this session and every one of them has ended. */
  private turnsAllEnded(sessionId: string): boolean {
    const row = this.db
      .query(
        "SELECT COUNT(*) AS n, COALESCE(SUM(ended_at IS NULL), 0) AS open FROM turns WHERE session_id = ?",
      )
      .get(sessionId) as { n: number; open: number };
    return row.n > 0 && row.open === 0;
  }

  private hasOpenTurn(sessionId: string): boolean {
    return !!this.db
      .query("SELECT 1 FROM turns WHERE session_id = ? AND ended_at IS NULL LIMIT 1")
      .get(sessionId);
  }

  /** Ends the session when its own process is gone, whatever hooks or `claude agents` last said about it. */
  endIfDead(id: string): void {
    const s = this.get(id);
    if (!s || s.status === "ended" || s.idleStopped || this.parked.has(id)) return;
    if (s.pid && !sessionAlive(s)) this.endDead(s);
  }

  /** `running`: sessions a look has just listed with a process. */
  sweepDead(running: Array<{ sessionId: string; pid?: number }> = []): void {
    const listed = new Set(running.filter((r) => r.pid).map((r) => r.sessionId));
    for (const s of this.list()) if (!listed.has(s.id)) this.endIfDead(s.id);
  }

  /** Without `claude agents`: a session whose process is gone has ended; "working" with nothing written for half an hour was left open. */
  private sweep(): void {
    this.sweepDead();
    for (const s of this.list()) {
      if (s.idleStopped || this.parked.has(s.id)) continue;
      const { changed, lastActivity } = this.correctTimes(s, undefined);
      if (
        !this.ledger &&
        s.status === "working" &&
        lastActivity !== null &&
        Date.now() - lastActivity > STALE_MS
      )
        this.setStatus(s.id, "idle", { keepUpdatedAt: true });
      else if (changed) this.publish(s.id);
    }
  }

  /** Started and last-active times from `claude agents` and the transcript; hooks only see what happens after Relay started. */
  private correctTimes(
    session: SessionRecord,
    startedAt: number | undefined,
  ): { changed: boolean; lastActivity: number | null } {
    const path = transcriptPathFor(session);
    const lastActivity = path ? transcriptLastActivity(path) : null;
    const started =
      startedAt && startedAt > 0 && startedAt < session.startedAt ? startedAt : session.startedAt;
    // The transcript is the truth for activity; a minute's slack avoids rewriting on every tick.
    const updated =
      lastActivity !== null && Math.abs(lastActivity - session.updatedAt) > 60_000
        ? lastActivity
        : session.updatedAt;
    if (started === session.startedAt && updated === session.updatedAt)
      return { changed: false, lastActivity };
    this.db
      .query("UPDATE sessions SET started_at = ?, updated_at = ? WHERE id = ?")
      .run(started, updated, session.id);
    return { changed: true, lastActivity };
  }

  /** Called whenever a session becomes ended, whoever ended it. */
  onEnded?: (id: string) => void;

  /** Esc put the turn's prompt back in the box: the turn is over even while Claude Code still reports busy. */
  turnPutBack(id: string): void {
    this.turnClosed(id);
  }

  /**
   * The helper ended the turn itself (a Stop, a missed hook) and Claude Code fires no Stop hook then: the ledger is
   * told, or a snapshot that says busy (a background task is running) would turn the chat back to working.
   */
  turnClosed(id: string, extra?: { lastSummary?: string }): void {
    this.ledger?.hook(id, "Stop");
    this.setStatus(id, "idle", extra);
  }

  /** The last question of a session was answered: its turn goes on, or there was none and it is idle. */
  promptAnswered(id: string): void {
    this.setStatus(id, this.ledger?.promptAnswered(id) ? "idle" : "working");
  }

  setStatus(
    id: string,
    status: SessionStatus,
    extra?: {
      title?: string;
      lastSummary?: string;
      keepUpdatedAt?: boolean;
      endReason?: EndReason;
      arrival?: number;
    },
  ): void {
    const now = Date.now();
    // Hook handlers and the phone's actions still say what they saw; for a governed session the ledger has the final word.
    if (status === "working" && this.ledger && this.governed(this.get(id)))
      this.ledger.turnStarted(id, undefined, extra?.arrival);
    if (status !== "ended" && this.ledger) {
      const fact = this.ledger.get(id);
      if (fact && fact.status !== "ended" && this.governed(this.get(id))) status = fact.status;
    }
    // An end the helper decided (closed, stopped) is a fact the ledger must not undo with an older row.
    if (status === "ended" && this.ledger && this.ledger.status(id) !== "ended")
      this.ledger.hook(id, "SessionEnd");
    if (status === "working") this.workingAt.set(id, ++this.tick);
    if (status === "ended") this.clearKeptOpen(id);
    this.db
      .query(
        `UPDATE sessions SET
           updated_at = CASE WHEN ? THEN updated_at WHEN status != ? OR ? IS NOT NULL THEN ? ELSE updated_at END,
           status = ?,
           title = COALESCE(title, ?),
           last_summary = COALESCE(?, last_summary),
           ended_at = CASE WHEN ? = 'ended' THEN ? ELSE ended_at END
         WHERE id = ?`,
      )
      .run(
        extra?.keepUpdatedAt ? 1 : 0,
        status,
        extra?.lastSummary ?? null,
        now,
        status,
        extra?.title ?? null,
        extra?.lastSummary ?? null,
        status,
        now,
        id,
      );
    if (status !== "ended") {
      this.db.query("DELETE FROM session_end_reasons WHERE session_id = ?").run(id);
      this.db.query("UPDATE session_links SET replaced_by = NULL WHERE session_id = ?").run(id);
    } else
      this.db
        .query("INSERT OR IGNORE INTO session_end_reasons (session_id, reason) VALUES (?, ?)")
        .run(id, extra?.endReason ?? "other");
    if (status === "ended") this.onEnded?.(id);
    this.publish(id);
  }

  /** Joins a chat to the one that took over from it (`/clear`, `/resume`). */
  link(oldId: string, newId: string): void {
    const set = (id: string, col: "replaced_by" | "replaces", other: string) =>
      this.db
        .query(
          `INSERT INTO session_links (session_id, ${col}) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET ${col} = excluded.${col}`,
        )
        .run(id, other);
    set(oldId, "replaced_by", newId);
    set(newId, "replaces", oldId);
    this.publish(oldId);
    this.publish(newId);
  }

  /** A phone's name for the session (null or empty clears it). Not activity: updatedAt stays. */
  rename(id: string, name: string | null): SessionRecord | null {
    if (!this.get(id)) return null;
    this.db.query("UPDATE sessions SET custom_name = ? WHERE id = ?").run(name?.trim() || null, id);
    this.publish(id);
    return this.get(id);
  }

  /** Pins or unpins a session; re-pinning keeps its time. Not activity: updatedAt stays. Ended sessions keep their pin. */
  pin(id: string, pinned: boolean, now = Date.now()): SessionRecord | null {
    if (!this.get(id)) return null;
    this.db
      .query(
        "UPDATE sessions SET pinned_at = CASE WHEN ? THEN COALESCE(pinned_at, ?) ELSE NULL END WHERE id = ?",
      )
      .run(pinned ? 1 : 0, now, id);
    this.publish(id);
    return this.get(id);
  }

  publish(id: string): void {
    const s = this.get(id);
    if (s) this.events.emit({ type: "session.upsert", session: publicSession(s) });
  }

  /** Points a session at a terminal Relay owns; false when nothing changed or the session isn't known. */
  setPty(id: string, socket: string, token: string): boolean {
    const known = this.db.query("SELECT 1 AS ok FROM sessions WHERE id = ?").get(id);
    if (!known) return false;
    const prev = this.channel(id);
    const a = prev?.address ?? EMPTY_ADDRESS;
    if (a.ptySocket === socket && a.ptyToken === token) return false;
    this.saveChannel(id, { ...a, ptySocket: socket, ptyToken: token, hostId: null }, prev?.movedAt ?? null);
    return true;
  }

  /** Forgets a terminal that is gone; returns the sessions that used it. */
  clearPty(socket: string): string[] {
    const ids = this.db
      .query<{ session_id: string }, [string]>(
        "SELECT session_id FROM session_channels WHERE json_extract(address, '$.ptySocket') = ?",
      )
      .all(socket)
      .map((r) => r.session_id);
    for (const id of ids) {
      const prev = this.channel(id);
      if (prev)
        this.saveChannel(
          id,
          { ...prev.address, ptySocket: null, ptyToken: null, hostId: null },
          prev.movedAt,
        );
      this.publish(id);
    }
    return ids;
  }

  private async refreshGit(id: string, cwd: string): Promise<void> {
    try {
      const top = await run(["git", "-C", cwd, "rev-parse", "--show-toplevel", "--abbrev-ref", "HEAD"]);
      const [toplevel, branch] = top.split("\n");
      this.db
        .query("UPDATE sessions SET project = ?, branch = ? WHERE id = ?")
        .run(toplevel ? basename(toplevel) : basename(cwd), branch && branch !== "HEAD" ? branch : null, id);
      this.publish(id);
    } catch {
      // Not a git repository; keep the directory name.
    }
  }

  /**
   * Reconciles with `claude agents --json --all`, which lists every live session, including ones from before Relay's
   * hooks and background sessions whose task is done but whose process still answers.
   */
  async reconcile(claudeBin: string): Promise<void> {
    const askedAt = ++this.tick;
    const lookStartedAt = Date.now();
    let looked: AgentRow[] = [];
    let live: {
      sessionId: string;
      pid?: number;
      cwd: string;
      kind?: string;
      name?: string;
      status?: string;
      /** Epoch ms; sessions found here (not through hooks) would otherwise get the time Relay saw them. */
      startedAt?: number;
    }[];
    try {
      const rows = JSON.parse(await run([claudeBin, "agents", "--json", "--all"], 15_000)) as typeof live;
      looked = rows;
      live = rows.filter((r) => !agentRowEnded(r));
    } catch (err) {
      log.warn("reconcile: claude agents --json --all failed", { err: errMessage(err) });
      this.sweep();
      return;
    }
    if (this.ledger) {
      // This look counts as a snapshot, so it can undo an end the 2 s snapshots decided wrongly.
      this.ledger.snapshot(looked, lookStartedAt);
      this.followLedger();
      this.discover(live);
      this.sweepDead(live);
      return;
    }
    const liveIds = new Set(live.map((s) => s.sessionId));
    for (const s of live) {
      // Ended while the check ran: the list is older than the end, and applying it would revive the session.
      // (A hook that really resumed it has already moved it out of "ended".)
      if (this.get(s.sessionId)?.status === "ended" && (this.touchedAt.get(s.sessionId) ?? 0) > askedAt)
        continue;
      const kind: SessionKind = s.kind === "background" ? "background" : "interactive";
      const { session, created } = this.touch(
        s.sessionId,
        {
          cwd: s.cwd,
          name: s.name ?? null,
          kind,
          env: { claudePid: s.pid ?? null },
        },
        false,
      );
      this.db.query("UPDATE sessions SET kind = ? WHERE id = ?").run(kind, s.sessionId);
      const times = this.correctTimes(session, s.startedAt);
      // "busy" with nothing written for half an hour is a session left open, not one working: it
      // belongs with the idle ones, not under Active. A turn still open is working: the clock includes
      // time the Mac slept, when Claude Code wrote nothing.
      const stale =
        times.lastActivity !== null &&
        Date.now() - times.lastActivity > STALE_MS &&
        !this.hasOpenTurn(s.sessionId);
      const reported: SessionStatus | null =
        s.status === "busy" ? "working" : s.status === "idle" ? "idle" : null;
      // "busy" also covers background shells left running after the turn ended: with recorded turns and none open, it's idle.
      let status = reported === "working" && (stale || this.turnsAllEnded(s.sessionId)) ? "idle" : reported;
      // A prompt started while `claude agents` ran is newer than its idle report; applying it would clear live trackers.
      if (status === "idle" && (this.workingAt.get(s.sessionId) ?? 0) > askedAt) status = null;
      if (created || (status && session.status !== status && session.status !== "waiting")) {
        this.setStatus(s.sessionId, status ?? "idle", { keepUpdatedAt: true });
      } else if (times.changed) this.publish(s.sessionId);
    }
    for (const s of this.list()) {
      if (liveIds.has(s.id) || s.idleStopped || this.parked.has(s.id)) continue;
      // Started or resumed while the check ran: the list is older than the session.
      if (Math.max(this.touchedAt.get(s.id) ?? 0, this.workingAt.get(s.id) ?? 0) > askedAt) continue;
      this.endDead(s);
    }
    this.sweepDead(live);
  }

  /** With the ledger: adds sessions the hooks never reported and fixes their times; status and ends come from the ledger. */
  private discover(
    live: {
      sessionId: string;
      pid?: number;
      cwd: string;
      kind?: string;
      name?: string;
      startedAt?: number;
    }[],
  ): void {
    for (const s of live) {
      // An ended chat comes back through the ledger when a snapshot lists it again, not through this older list.
      if (this.get(s.sessionId)?.status === "ended") continue;
      const { session, created } = this.touch(
        s.sessionId,
        {
          cwd: s.cwd,
          name: s.name ?? null,
          kind: s.kind === "background" ? "background" : "interactive",
          env: { claudePid: s.pid ?? null },
        },
        false,
      );
      const times = this.correctTimes(session, s.startedAt);
      if (created) this.followLedger([s.sessionId]);
      else if (times.changed) this.publish(s.sessionId);
    }
  }

  private readonly parked = new Set<string>();

  /** A start waiting at a dialog: not in `claude agents` yet, so reconcile must not end it. */
  park(id: string): void {
    this.parked.add(id);
  }

  unpark(id: string): void {
    this.parked.delete(id);
  }

  /** Ends a session for a known reason; the notice, when given, is its error line. */
  end(id: string, endReason: EndReason, notice?: string): void {
    if (this.get(id)?.status === "ended") return;
    this.setStatus(id, "ended", { endReason });
    if (notice) this.events.emit({ type: "session.notice", sessionId: id, level: "error", text: notice });
  }

  /** Ends a session; a pid found dead is dropped so a later check can't take a newer process for it. */
  private endDead(s: SessionRecord): void {
    if (s.pid && !sessionAlive(s)) {
      this.db.query("UPDATE sessions SET pid = NULL WHERE id = ?").run(s.id);
      this.db.query("DELETE FROM session_pid_starts WHERE session_id = ?").run(s.id);
    }
    if (this.lostToReboot(s)) {
      this.keepOpen(s.id);
      return;
    }
    this.setStatus(s.id, "ended", { endReason: "closed" });
  }
}

/** False when the process is gone or the pid now belongs to another one; `saved` says which one was meant. */
export function processAlive(pid: number, saved?: SavedProcess): boolean {
  return processState(pid, saved) !== "dead";
}

/** The session's own process is still running (not just some process with its pid). */
export function sessionAlive(s: Pick<SessionRecord, "pid" | "pidStart" | "updatedAt">): boolean {
  return s.pid !== null && processAlive(s.pid, { start: s.pidStart, savedAt: s.updatedAt });
}

async function run(cmd: string[], timeoutMs = 5000): Promise<string> {
  const proc = Bun.spawn(cmd, {
    stdout: "pipe",
    stderr: "ignore",
    env: { ...process.env, PATH: CHILD_PATH, RELAY_INTERNAL: "1" },
  });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  clearTimeout(timer);
  if (code !== 0) throw new Error(`${cmd[0]} exited with ${code}`);
  return out.trim();
}
