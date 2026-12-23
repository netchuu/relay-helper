import { closeSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import { type BackgroundOutput, BackgroundTask, type TurnAgentStop } from "../../../protocol/index.ts";
import type { EventLog } from "./events.ts";
import { redact } from "./redact.ts";
import { fitLabel, oneLine, shortCommand, stepFor } from "./steps.ts";
import { cutDetail, inputText, shownOutput, shownText } from "./timeline.ts";

/** Shells and agents Claude left running, per session, from each Stop hook's `background_tasks` (in memory). */

const lists = new Map<string, BackgroundTask[]>();

/** Tasks a phone's Stop ended, newest last: a phone that only sees the latest list still learns of them. */
const stoppedIds = new Map<string, string[]>();
const STOPPED_KEPT = 16;

const stopKey = (sessionId: string, taskId: string) => `${sessionId}\0${taskId}`;

/** `stoppedTasks` as sessions and lists carry it. */
export function stoppedField(sessionId: string): { stoppedTasks?: string[] } {
  const ids = stoppedIds.get(sessionId);
  return ids?.length ? { stoppedTasks: [...ids] } : {};
}

/** The session's background list, for `publicSession`. */
export function backgroundOf(sessionId: string): BackgroundTask[] {
  return lists.get(sessionId) ?? [];
}

/** Whether background shells or agents still run: phones show it as working and the "finished" push waits. */
export function runsInBackground(sessionId: string): boolean {
  return (lists.get(sessionId)?.length ?? 0) > 0;
}

/** Tests only. */
export function resetBackground(): void {
  lists.clear();
  stoppedIds.clear();
}

interface RawTask {
  id?: unknown;
  type?: unknown;
  status?: unknown;
  description?: unknown;
  command?: unknown;
  agent_type?: unknown;
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v : null);

/** The task id a `<task-notification>` prompt is about, or null. */
export function notifiedTaskId(prompt: string): string | null {
  if (!/^\s*<task-notification>/.test(prompt)) return null;
  return /<task-id>\s*([^<\s]+)\s*<\/task-id>/.exec(prompt)?.[1] ?? null;
}

/** How many not-yet-listed agents per session keep their latest activity until a Stop lists them. */
/** How long a typed stop request waits for its prompt hook. */
const STOP_REQUEST_KEEP_MS = 120_000;
const EARLY_KEPT = 16;

/** How many launched agents per session keep their prompt until a Stop lists them. */
const LAUNCHED_KEPT = 16;

/** How many finished agents per session keep their report. */
const RESULTS_KEPT = 16;

/** How much of a shell's output file is read: its end, whatever its size. */
const OUTPUT_TAIL_BYTES = 16_384;

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** The `<result>` of a `<task-notification>`: up to the last closing tag, since a report may hold tags itself. */
export function notifiedResult(prompt: string): string | null {
  const start = prompt.indexOf("<result>");
  const end = prompt.lastIndexOf("</result>");
  if (start === -1 || end < start) return null;
  return prompt.slice(start + "<result>".length, end);
}

/**
 * The last bytes of a shell's output file. Claude Code writes it at `<tmp>/claude-<uid>/<project>/<session>/tasks/<task>.output`;
 * the project folder is found by listing, so a changed naming of it doesn't matter. Null when there is no such regular file.
 */
export function readShellTail(root: string, sessionId: string, taskId: string): string | null {
  if (!SAFE_ID.test(sessionId) || !SAFE_ID.test(taskId)) return null;
  let top: string[];
  try {
    top = readdirSync(root).filter((n) => n.startsWith("claude-"));
  } catch {
    return null;
  }
  for (const claude of top) {
    let projects: string[];
    try {
      projects = readdirSync(join(root, claude));
    } catch {
      continue;
    }
    for (const project of projects) {
      const path = join(root, claude, project, sessionId, "tasks", `${taskId}.output`);
      try {
        // A shell's file is a plain file; an agent's is a link to its transcript.
        const info = lstatSync(path);
        if (!info.isFile()) continue;
        const length = Math.min(info.size, OUTPUT_TAIL_BYTES);
        const buf = Buffer.alloc(length);
        const fd = openSync(path, "r");
        try {
          readSync(fd, buf, 0, length, info.size - length);
        } finally {
          closeSync(fd);
        }
        const text = buf.toString("utf8");
        // The read began inside a line: leave that line out.
        return info.size > length ? text.slice(text.indexOf("\n") + 1) : text;
      } catch {}
    }
  }
  return null;
}

interface Launched {
  prompt: string;
  promptCut: boolean;
}

export type TaskStopAnswer = "stopped" | "finished" | "failed" | "silent";
export interface TaskStopWait {
  answer: Promise<TaskStopAnswer>;
  cancel(): void;
}

export class BackgroundTracker {
  private readonly throttleMs: number;
  /** Activity of agents no Stop has listed yet: their first tool calls can arrive before that Stop. */
  private readonly early = new Map<string, Map<string, BackgroundTask["activity"]>>();
  /** What each agent or workflow was asked, per description in launch order, from the tool call that started it. */
  private readonly launches = new Map<string, Map<string, Launched[]>>();
  /** What finished agents and workflows reported, per session by task id, newest last. */
  private readonly results = new Map<string, Map<string, { text: string; cut: boolean }>>();
  private readonly stopWaiters = new Map<
    string,
    Set<{ taskId: string; settle: (a: TaskStopAnswer) => void }>
  >();
  /** Tasks Claude's TaskStop ended per session, by when: their notice is part of that turn, not a new one. */
  private readonly stoppedAt = new Map<string, Map<string, number>>();
  /** Stop requests the helper typed and whose prompt hasn't come back as a hook yet, per session. */
  private readonly stopRequests = new Map<string, { text: string; agent: TurnAgentStop; at: number }[]>();
  private readonly lastSent = new Map<string, number>();
  private readonly trailing = new Map<string, ReturnType<typeof setTimeout>>();

  private readonly tasksRoot: string;
  /** Stops being carried out right now; a task marked `stopping` and not here waits for Claude Code to be free. */
  private readonly running = new Set<string>();

  constructor(
    private readonly events: EventLog,
    opts: { throttleMs?: number; tasksRoot?: string } = {},
  ) {
    this.throttleMs = opts.throttleMs ?? 1000;
    this.tasksRoot = opts.tasksRoot ?? process.env.CLAUDE_CODE_TMPDIR ?? "/tmp";
    events.subscribe((e) => {
      if (e.type === "session.upsert" && (e.session.status === "ended" || e.session.idleStopped))
        this.clear(e.session.id);
    });
  }

  /** After a restart: reload each live session's last list (phones already have it, so nothing is sent). */
  restore(isLive: (sessionId: string) => boolean): void {
    for (const { sessionId, tasks, stoppedTasks } of this.events.latestBackground()) {
      if (!Array.isArray(tasks) || !isLive(sessionId)) continue;
      if (Array.isArray(stoppedTasks))
        stoppedIds.set(
          sessionId,
          stoppedTasks.filter((x) => str(x) !== null),
        );
      const kept = tasks.flatMap((t) => {
        const parsed = BackgroundTask.safeParse(t);
        return parsed.success ? [parsed.data] : [];
      });
      if (kept.length) lists.set(sessionId, kept);
    }
  }

  /** A Stop hook's `background_tasks`: the session's whole list now. Older Claude Code sends none: no change. */
  stopped(sessionId: string, raw: unknown): void {
    if (!Array.isArray(raw)) return;
    const before = lists.get(sessionId) ?? [];
    const known = new Map(before.map((t) => [t.id, t]));
    const now = Date.now();
    const next: BackgroundTask[] = [];
    for (const item of raw as RawTask[]) {
      const id = str(item?.id);
      if (!id || (item.status !== undefined && item.status !== "running")) continue;
      if (next.some((t) => t.id === id)) continue;
      const shell = item.type === "shell";
      const command = shell ? str(item.command) : null;
      const description = str(item.description);
      // The command's first words; when those are empty (a command that starts with `|` or `&&`), the command on
      // one line; else the kind.
      const fromCommand = command
        ? fitLabel(shortCommand(redact(command))).trim() || fitLabel(oneLine(redact(command))).trim()
        : "";
      const title = description
        ? fitLabel(oneLine(redact(description)))
        : fromCommand || (shell ? "Shell" : "Agent");
      const old = known.get(id);
      const agentType = shell ? null : str(item.agent_type);
      const launch = shell || old?.prompt ? undefined : this.takeLaunch(sessionId, title);
      const earlyActivity = shell ? undefined : this.early.get(sessionId)?.get(id);
      next.push({
        id,
        kind: shell ? "shell" : item.type === "workflow" ? "workflow" : "agent",
        title,
        ...(command ? { detail: cutDetail(command) } : {}),
        ...(agentType ? { agentType } : {}),
        ...(old?.prompt ? { prompt: old.prompt, ...(old.promptCut ? { promptCut: true } : {}) } : {}),
        ...(launch ? { prompt: launch.prompt, ...(launch.promptCut ? { promptCut: true } : {}) } : {}),
        startedAt: old?.startedAt ?? now,
        ...(!shell && (old?.activity ?? earlyActivity) ? { activity: old?.activity ?? earlyActivity } : {}),
        ...(old?.stopping ? { stopping: true } : {}),
        ...(old?.stopError ? { stopError: old.stopError } : {}),
      });
    }
    this.early.delete(sessionId);
    this.set(sessionId, next);
  }

  /** A background Agent or Task call, or a Workflow call: its prompt, kept for the Stop that lists it as a background task. */
  launched(sessionId: string, toolName: string, input: Record<string, unknown>): void {
    if (
      toolName !== "Workflow" &&
      !((toolName === "Agent" || toolName === "Task") && input.run_in_background === true)
    )
      return;
    const description = str(input.description) ?? str(input.name) ?? str(input.workflow);
    const raw = inputText(toolName, input);
    const shown = raw ? shownText(raw) : null;
    if (!description || !shown) return;
    const key = fitLabel(oneLine(redact(description)));
    const kept = this.launches.get(sessionId) ?? new Map<string, Launched[]>();
    const same = kept.get(key) ?? [];
    kept.delete(key);
    same.push({ prompt: shown.text, promptCut: shown.cut });
    while (same.length > LAUNCHED_KEPT) same.shift();
    kept.set(key, same);
    while (kept.size > LAUNCHED_KEPT) kept.delete(kept.keys().next().value as string);
    this.launches.set(sessionId, kept);
  }

  /** The oldest unused launch with this description: each new task id gets one. */
  private takeLaunch(sessionId: string, title: string): Launched | undefined {
    const kept = this.launches.get(sessionId);
    const same = kept?.get(title);
    const launch = same?.shift();
    if (same && !same.length) kept?.delete(title);
    return launch;
  }

  /** The helper is about to type `text` to stop an agent: the turn it starts is that agent's Stop, not a message. */
  expectStopRequest(sessionId: string, text: string, agent: TurnAgentStop): () => void {
    const entry = { text, agent, at: Date.now() };
    const kept = (this.stopRequests.get(sessionId) ?? []).filter(
      (e) => entry.at - e.at < STOP_REQUEST_KEEP_MS,
    );
    kept.push(entry);
    this.stopRequests.set(sessionId, kept);
    return () => {
      const left = (this.stopRequests.get(sessionId) ?? []).filter((e) => e !== entry);
      if (left.length) this.stopRequests.set(sessionId, left);
      else this.stopRequests.delete(sessionId);
    };
  }

  /** The agent a submitted prompt stops, when it is exactly the text the helper typed for that; used once. */
  takeStopRequest(sessionId: string, prompt: string): TurnAgentStop | null {
    const list = this.stopRequests.get(sessionId) ?? [];
    const at = list.findIndex((e) => e.text === prompt.trim() && Date.now() - e.at < STOP_REQUEST_KEEP_MS);
    if (at < 0) return null;
    const [entry] = list.splice(at, 1);
    if (!list.length) this.stopRequests.delete(sessionId);
    return (entry as { agent: TurnAgentStop }).agent;
  }

  /** A `<task-notification>` started a turn: that task finished. */
  notified(sessionId: string, prompt: string): void {
    const id = notifiedTaskId(prompt);
    if (id) this.keepResult(sessionId, id, notifiedResult(prompt));
    const list = lists.get(sessionId);
    if (!id || !list?.some((t) => t.id === id)) return;
    this.set(
      sessionId,
      list.filter((t) => t.id !== id),
    );
  }

  /** Waits for Claude's own TaskStop call on `taskId`: "stopped", "finished" (no such task any more) or "silent". */
  awaitTaskStop(sessionId: string, taskId: string, timeoutMs: number): TaskStopWait {
    let settle: (answer: TaskStopAnswer) => void = () => {};
    const answer = new Promise<TaskStopAnswer>((resolve) => {
      settle = resolve;
    });
    const waiter = { taskId, settle };
    const waiting = this.stopWaiters.get(sessionId) ?? new Set();
    waiting.add(waiter);
    this.stopWaiters.set(sessionId, waiting);
    const timer = setTimeout(() => settle("silent"), timeoutMs);
    const done = () => {
      clearTimeout(timer);
      waiting.delete(waiter);
      if (!waiting.size) this.stopWaiters.delete(sessionId);
    };
    return {
      answer: answer.finally(done),
      cancel: () => {
        settle("silent");
        done();
      },
    };
  }

  /** A TaskStop call ended in the session (PostToolUse, or PostToolUseFailure with its error text). */
  taskStopEnded(sessionId: string, taskId: string, failed: boolean, error: string | null): void {
    if (!failed) {
      const kept = this.stoppedAt.get(sessionId) ?? new Map();
      kept.set(taskId, Date.now());
      while (kept.size > 16) kept.delete(kept.keys().next().value as string);
      this.stoppedAt.set(sessionId, kept);
    }
    for (const w of this.stopWaiters.get(sessionId) ?? []) {
      if (w.taskId !== taskId) continue;
      if (!failed) w.settle("stopped");
      else w.settle(error && /no task found/i.test(error) ? "finished" : "failed");
    }
  }

  /** Whether Claude's TaskStop ended this task in the last minute. */
  stoppedLately(sessionId: string, taskId: string): boolean {
    const at = this.stoppedAt.get(sessionId)?.get(taskId);
    return at !== undefined && Date.now() - at < 60_000;
  }

  private keepResult(sessionId: string, taskId: string, raw: string | null): void {
    const shown = raw ? shownText(raw) : null;
    if (!shown) return;
    const kept = this.results.get(sessionId) ?? new Map();
    // The same task can report again after it is resumed: the newest report replaces the older.
    kept.delete(taskId);
    kept.set(taskId, { text: shown.text, cut: shown.cut });
    while (kept.size > RESULTS_KEPT) kept.delete(kept.keys().next().value as string);
    this.results.set(sessionId, kept);
  }

  /** What `session.backgroundOutput` answers: a listed shell's latest lines, or a finished agent's report. */
  output(sessionId: string, taskId: string): BackgroundOutput {
    const task = backgroundOf(sessionId).find((t) => t.id === taskId);
    if (task?.kind === "shell") {
      const tail = readShellTail(this.tasksRoot, sessionId, taskId);
      const shown = tail ? shownOutput(tail) : {};
      return shown.output === undefined
        ? {}
        : shown.outputCut
          ? { output: shown.output, outputCut: true }
          : { output: shown.output };
    }
    if (task) return {};
    const report = this.results.get(sessionId)?.get(taskId);
    if (!report) return {};
    return report.cut ? { result: report.text, resultCut: true } : { result: report.text };
  }

  /** The phone stopped this task (or found it gone): it leaves the list now, ahead of any notification. */
  remove(sessionId: string, taskId: string, stopped = false): void {
    this.running.delete(stopKey(sessionId, taskId));
    if (stopped) {
      const ids = (stoppedIds.get(sessionId) ?? []).filter((id) => id !== taskId);
      stoppedIds.set(sessionId, [...ids, taskId].slice(-STOPPED_KEPT));
    }
    const list = lists.get(sessionId);
    if (list?.some((t) => t.id === taskId))
      this.set(
        sessionId,
        list.filter((t) => t.id !== taskId),
      );
    // A Stop hook or a notice took it off first: the list is the same, but now says it was stopped.
    else if (stopped) this.send(sessionId);
  }

  /** A stop of this task is being carried out. */
  stopBegan(sessionId: string, taskId: string): void {
    this.running.add(stopKey(sessionId, taskId));
    this.mark(sessionId, taskId, { stopping: true });
  }

  /** It can't run now: the task stays `stopping` until `heldStops` hands it out again. */
  stopHeld(sessionId: string, taskId: string): void {
    this.running.delete(stopKey(sessionId, taskId));
    this.mark(sessionId, taskId, { stopping: true });
  }

  stopFailed(sessionId: string, taskId: string, reason: string): void {
    this.running.delete(stopKey(sessionId, taskId));
    this.mark(sessionId, taskId, { stopError: reason });
  }

  /** The stops waiting for their turn, including those a restart of the helper cut off. */
  heldStops(): { sessionId: string; taskId: string }[] {
    return [...lists].flatMap(([sessionId, tasks]) =>
      tasks
        .filter((t) => t.stopping && !this.running.has(stopKey(sessionId, t.id)))
        .map((t) => ({ sessionId, taskId: t.id })),
    );
  }

  private mark(sessionId: string, taskId: string, state: { stopping?: true; stopError?: string }): void {
    const list = lists.get(sessionId);
    if (!list) return;
    this.set(
      sessionId,
      list.map((t) => {
        if (t.id !== taskId) return t;
        const { stopping: _s, stopError: _e, ...rest } = t;
        return { ...rest, ...state };
      }),
    );
  }

  /** A tool call inside a background agent (a hook with its `agent_id`): the agent's activity. */
  agentTool(
    sessionId: string,
    agentId: string,
    toolName: string,
    input: Record<string, unknown>,
    cwd: string | null,
    /** From a PostToolUse: only fills in an agent with no activity yet, so a call finishing never replaces a newer running one. */
    finished = false,
  ): void {
    const activity = { ...stepFor(toolName, input, cwd, "live"), at: Date.now() };
    const list = lists.get(sessionId);
    const task = list?.find((t) => t.id === agentId && t.kind !== "shell");
    if (!list || !task) {
      // Not listed yet (or a foreground subagent): remember it in case the next Stop lists this agent.
      if (list?.some((t) => t.id === agentId)) return;
      const early = this.early.get(sessionId) ?? new Map();
      if (finished && early.has(agentId)) return;
      early.delete(agentId);
      early.set(agentId, activity);
      while (early.size > EARLY_KEPT) early.delete(early.keys().next().value as string);
      this.early.set(sessionId, early);
      return;
    }
    if (task.activity?.label === activity.label || (finished && task.activity)) return;
    lists.set(
      sessionId,
      list.map((t) => (t === task ? { ...t, activity } : t)),
    );
    this.sendThrottled(sessionId);
  }

  /** The session ended: nothing of it runs any more. */
  clear(sessionId: string): void {
    this.early.delete(sessionId);
    this.launches.delete(sessionId);
    this.results.delete(sessionId);
    this.stoppedAt.delete(sessionId);
    this.stopRequests.delete(sessionId);
    for (const w of this.stopWaiters.get(sessionId) ?? []) w.settle("silent");
    stoppedIds.delete(sessionId);
    if (lists.has(sessionId)) this.set(sessionId, []);
  }

  private set(sessionId: string, next: BackgroundTask[]): void {
    const before = lists.get(sessionId) ?? [];
    // A task that is listed again (a resumed agent) is no longer a stopped one.
    const ids = stoppedIds.get(sessionId);
    if (ids?.length)
      stoppedIds.set(
        sessionId,
        ids.filter((id) => !next.some((t) => t.id === id)),
      );
    if (next.length) lists.set(sessionId, next);
    else lists.delete(sessionId);
    if (JSON.stringify(before) === JSON.stringify(next)) return;
    // A changed list goes out at once and carries any pending activity; only activity counts for the limit.
    this.cancelTrailing(sessionId);
    this.emit(sessionId);
  }

  private cancelTrailing(sessionId: string): void {
    const pending = this.trailing.get(sessionId);
    if (pending) clearTimeout(pending);
    this.trailing.delete(sessionId);
  }

  private sendThrottled(sessionId: string): void {
    const wait = (this.lastSent.get(sessionId) ?? 0) + this.throttleMs - Date.now();
    if (wait <= 0) {
      this.send(sessionId);
      return;
    }
    if (this.trailing.has(sessionId)) return;
    this.trailing.set(
      sessionId,
      setTimeout(() => {
        this.trailing.delete(sessionId);
        this.send(sessionId);
      }, wait),
    );
  }

  private send(sessionId: string): void {
    this.cancelTrailing(sessionId);
    this.lastSent.set(sessionId, Date.now());
    this.emit(sessionId);
  }

  private emit(sessionId: string): void {
    // Only the newest list of a session matters (sync replays only that): drop the older ones as it goes out.
    this.events.deleteSessionBackground(sessionId);
    this.events.emit({
      type: "session.background",
      sessionId,
      tasks: backgroundOf(sessionId).map((t) => ({ ...t })),
      ...stoppedField(sessionId),
    });
  }
}
