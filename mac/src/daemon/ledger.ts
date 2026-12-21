import type { SessionStatus } from "../../../protocol/index.ts";
import { CHILD_PATH } from "../config.ts";
import { errMessage, log } from "../log.ts";

/** A row of `claude agents --json --all`: exited background sessions have a `state` and no `pid` or `status`. */
export interface AgentRow {
  sessionId: string;
  kind?: string;
  pid?: number;
  status?: string;
  waitingFor?: string;
  state?: string;
}

export interface LedgerEntry {
  status: SessionStatus;
  /** Unknown until a snapshot lists the session: a hook says nothing about it. */
  kind?: "interactive" | "background";
  pid: number | null;
  waitingFor?: string;
  /** Background state from the snapshot: working, blocked, done, stopped, failed. */
  state?: string;
  /** Time of the fact that set `status`; a snapshot that started before it is older and doesn't count. */
  observedAt: number;
  source: "hook" | "snapshot";
}

interface Internal extends LedgerEntry {
  /** A turn opened by a hook and not closed by a Stop since: a busy snapshot then is the turn, not a background shell. */
  turnOpen: boolean | null;
  /** Consecutive snapshots that started after `observedAt` and did not list the session. */
  missing: number;
  /** Arrival number of the newest hook that set the status; a snapshot leaves it alone. */
  hookArrival?: number;
}

const WORKING_HOOKS = new Set([
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionDenied",
  "PreCompact",
]);
const WAITING_NOTIFICATIONS = new Set(["permission_prompt", "elicitation_dialog"]);
const MISSING_SNAPSHOTS = 2;

/**
 * Whether a row is a session that is gone. A background session whose task finished (`done`) keeps its process and
 * answers a new prompt, so only `stopped`, `failed`, or a row without a process means it ended.
 */
export function agentRowEnded(row: Pick<AgentRow, "state" | "pid">): boolean {
  if (row.state === "stopped" || row.state === "failed") return true;
  return row.state === "done" && !row.pid;
}

/**
 * What is true about each session, from hooks and from `claude agents --json --all` snapshots. Every fact carries
 * the time it was observed: a snapshot counts only when it started after the fact it would replace, so a hook that
 * arrives while the snapshot runs wins. Nothing here reads a clock for a decision, so no timer is needed.
 */
export class SessionLedger {
  private readonly sessions = new Map<string, Internal>();

  private arrivals = 0;

  constructor(private readonly now: () => number = Date.now) {}

  /** A hook's place in line, taken before anything waits. The clock can tie or step back. */
  arrival(): number {
    return ++this.arrivals;
  }

  get(id: string): LedgerEntry | undefined {
    const e = this.sessions.get(id);
    if (!e) return undefined;
    const { turnOpen: _t, missing: _m, hookArrival: _h, ...entry } = e;
    return entry;
  }

  status(id: string): SessionStatus | undefined {
    return this.sessions.get(id)?.status;
  }

  kind(id: string): "interactive" | "background" | undefined {
    return this.sessions.get(id)?.kind;
  }

  ids(): string[] {
    return [...this.sessions.keys()];
  }

  /** Starts tracking a session the helper already knows, with the status it has and whether a turn is open (null: no turn recorded); the next snapshot corrects it. */
  seed(id: string, status: SessionStatus, turnOpen: boolean | null, at: number = this.now()): void {
    if (this.sessions.has(id)) return;
    const e = this.entry(id, at);
    e.status = status;
    e.turnOpen = turnOpen;
  }

  /** One hook, at the time it is applied. It can have arrived before the last one, which it then doesn't replace. */
  hook(
    id: string,
    event: string,
    payload: Record<string, unknown> = {},
    at: number = this.now(),
    arrival: number = this.arrival(),
  ): void {
    // Compacting by itself neither starts nor ends a turn. A `/compact` is one: whoever records it ends it.
    if (event === "PreCompact" && payload.trigger !== "manual") return;
    if (event === "SessionStart" && payload.source === "compact") return;
    const e = this.entry(id, at);
    // A background agent's tool calls arrive under the session's id, after its turn ended: they are not a turn.
    if (typeof payload.agent_id === "string" && payload.agent_id && WORKING_HOOKS.has(event)) return;
    const set = (status: SessionStatus, turnOpen: boolean | null = e.turnOpen) => {
      if (e.hookArrival !== undefined && arrival < e.hookArrival) return;
      e.hookArrival = arrival;
      e.status = status;
      e.turnOpen = turnOpen;
      e.observedAt = at;
      e.source = "hook";
      e.missing = 0;
      if (status !== "waiting") delete e.waitingFor;
    };
    const type = typeof payload.notification_type === "string" ? payload.notification_type : "";
    if (event === "SessionEnd") set("ended", null);
    else if (event === "Stop" || event === "StopFailure") set("idle", false);
    else if (event === "SessionStart") set("idle", false);
    // A question opens no turn: a background agent asks after its chat's turn ended, and no Stop would close one.
    else if (event === "PermissionRequest" || event === "Elicitation") set("waiting");
    else if (event === "Notification") {
      if (WAITING_NOTIFICATIONS.has(type)) set("waiting");
    } else if (WORKING_HOOKS.has(event)) set("working", true);
  }

  /** The helper opened a turn no hook announced (a queued prompt, a task notice, a `!` command): it is running. */
  turnStarted(id: string, at: number = this.now(), arrival?: number): void {
    const e = this.entry(id, at);
    if (e.status === "ended" || e.status === "working") return;
    // The hook that opened this turn can be handled after a newer one that already ended it.
    if (arrival !== undefined && e.hookArrival !== undefined && arrival < e.hookArrival) return;
    e.status = "working";
    e.turnOpen = true;
    e.observedAt = at;
    e.source = "hook";
    e.missing = 0;
    delete e.waitingFor;
  }

  /** The question was answered. Returns whether no turn was open under it, so the session is idle again. */
  promptAnswered(id: string): boolean {
    const e = this.sessions.get(id);
    if (e?.turnOpen !== false) return false;
    if (e.status === "waiting") {
      e.status = "idle";
      e.observedAt = this.now();
      delete e.waitingFor;
    }
    return true;
  }

  /**
   * The rows of a snapshot that started at `startedAt`. Rows apply only to sessions whose latest fact is older than
   * the snapshot; a session an interactive process no longer lists in two snapshots in a row has ended.
   */
  snapshot(rows: AgentRow[], startedAt: number): void {
    const listed = new Set<string>();
    for (const row of rows) {
      listed.add(row.sessionId);
      const done = this.sessions.get(row.sessionId);
      if (done?.status === "ended" && done.source === "hook") continue;
      const e = this.entry(row.sessionId, startedAt);
      e.kind = row.kind === "background" ? "background" : "interactive";
      if (startedAt <= e.observedAt) continue;
      e.pid = row.pid ?? null;
      e.missing = 0;
      if (row.state) e.state = row.state;
      else delete e.state;
      // A daemon session that is still starting has a state and no status yet.
      const rowStatus =
        row.status ?? (row.state === "working" ? "busy" : row.state === "blocked" ? "waiting" : undefined);
      let status: SessionStatus;
      if (agentRowEnded(row)) status = "ended";
      else if (rowStatus === "waiting") status = "waiting";
      else if (rowStatus === "busy") status = e.turnOpen === false ? "idle" : "working";
      else status = "idle";
      e.status = status;
      e.observedAt = startedAt;
      e.source = "snapshot";
      if (status === "waiting" && row.waitingFor) e.waitingFor = row.waitingFor;
      else delete e.waitingFor;
      if (status === "idle") e.turnOpen = false;
      else if (status === "ended") e.turnOpen = null;
    }
    for (const [id, e] of this.sessions) {
      if (listed.has(id) || e.status === "ended" || startedAt <= e.observedAt) continue;
      e.pid = null;
      if (++e.missing >= MISSING_SNAPSHOTS) {
        e.status = "ended";
        e.turnOpen = null;
        e.observedAt = startedAt;
        e.source = "snapshot";
      }
    }
  }

  private entry(id: string, at: number): Internal {
    let e = this.sessions.get(id);
    if (!e) {
      // No fact yet, so the first snapshot that started at or after `at` fills it in.
      e = {
        status: "idle",
        pid: null,
        observedAt: at - 1,
        source: "hook",
        turnOpen: null,
        missing: 0,
      };
      this.sessions.set(id, e);
    }
    return e;
  }
}

/** Parses the output of `claude agents --json --all`; rows without a session id are dropped. */
export function parseAgentRows(text: string): AgentRow[] {
  const raw: unknown = JSON.parse(text);
  if (!Array.isArray(raw)) throw new Error("agents output is not a list");
  const rows: AgentRow[] = [];
  for (const r of raw) {
    if (typeof r !== "object" || r === null || typeof (r as AgentRow).sessionId !== "string") continue;
    const o = r as Record<string, unknown>;
    rows.push({
      sessionId: o.sessionId as string,
      ...(typeof o.kind === "string" ? { kind: o.kind } : {}),
      ...(typeof o.pid === "number" ? { pid: o.pid } : {}),
      ...(typeof o.status === "string" ? { status: o.status } : {}),
      ...(typeof o.waitingFor === "string" ? { waitingFor: o.waitingFor } : {}),
      ...(typeof o.state === "string" ? { state: o.state } : {}),
    });
  }
  return rows;
}

export interface RegistryView {
  id: string;
  status: string;
  kind?: string;
}

/** Snapshots cost CPU, so they run only while a live session exists. */
export function worthLooking(sessions: RegistryView[]): boolean {
  return sessions.some((s) => s.status !== "ended");
}

/** Compares the ledger with the registry's sessions and logs one line for each disagreement that held for two looks in a row. */
export class ShadowCheck {
  private readonly seen = new Map<string, string>();
  private readonly logged = new Map<string, string>();

  constructor(
    private readonly ledger: SessionLedger,
    private readonly emit: (line: string, fields: Record<string, unknown>) => void = (line, fields) =>
      log.info(line, fields),
  ) {}

  /** The lines logged by this look. */
  check(sessions: RegistryView[]): string[] {
    const lines: string[] = [];
    const live = new Set<string>();
    for (const s of sessions) {
      const entry = this.ledger.get(s.id);
      if (!entry) continue;
      const kind = s.kind ?? "interactive";
      const diff: string[] = [];
      if (entry.status !== s.status) diff.push(`status ledger=${entry.status} registry=${s.status}`);
      // An ended session's kind no longer matters, and a ledger that never saw a row doesn't know it.
      const kindKnown = entry.kind && kind !== "unknown" && entry.status !== "ended" && s.status !== "ended";
      if (kindKnown && entry.kind !== kind) diff.push(`kind ledger=${entry.kind} registry=${kind}`);
      if (diff.length === 0) {
        this.seen.delete(s.id);
        this.logged.delete(s.id);
        continue;
      }
      live.add(s.id);
      const text = diff.join(", ");
      if (this.seen.get(s.id) !== text) {
        this.seen.set(s.id, text);
        continue;
      }
      if (this.logged.get(s.id) === text) continue;
      this.logged.set(s.id, text);
      const line = `ledger disagrees: session ${s.id.slice(0, 8)} ${text} (ledger fact from ${entry.source})`;
      lines.push(line);
      this.emit(line, { sessionId: s.id, ledger: entry.status, registry: s.status, source: entry.source });
    }
    for (const id of [...this.seen.keys()]) if (!live.has(id)) this.seen.delete(id);
    return lines;
  }
}

/** One look at `claude agents --json --all`, fed into the ledger; a failed look is logged once and skipped. */
export async function takeSnapshot(
  ledger: SessionLedger,
  list: () => Promise<string>,
  now: () => number = Date.now,
): Promise<boolean> {
  const startedAt = now();
  let rows: AgentRow[];
  try {
    rows = parseAgentRows(await list());
  } catch (err) {
    log.debug("ledger: agents --all failed", { err: errMessage(err) });
    return false;
  }
  ledger.snapshot(rows, startedAt);
  return true;
}

/** Claude Code starts slowly on a busy or battery-saving computer, so only a real hang should end the wait. */
export const AGENTS_TIMEOUT_MS = 30_000;

/** The output of `claude agents --json --all`. */
export async function listAgents(claudeBin: string, timeoutMs = AGENTS_TIMEOUT_MS): Promise<string> {
  const proc = Bun.spawn([claudeBin, "agents", "--json", "--all"], {
    stdout: "pipe",
    stderr: "ignore",
    env: { ...process.env, PATH: CHILD_PATH, RELAY_INTERNAL: "1" },
  });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  try {
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    if (code !== 0) throw new Error(`claude agents exited with ${code}`);
    return out.trim();
  } finally {
    clearTimeout(timer);
  }
}
