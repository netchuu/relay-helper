import { basename, isAbsolute, join, normalize } from "node:path";
import {
  graphemes,
  TURN_STEP_LABEL_MAX,
  TURN_STEP_LABEL_UNITS,
  TURN_STEPS_MAX,
  TURN_THOUGHTS_MAX,
  type TurnStep,
  type TurnStepKind,
} from "../../../protocol/index.ts";
import type { EventLog } from "./events.ts";
import { redact } from "./redact.ts";
import { actionFields, type TimelineEntry, TimelineReader } from "./timeline.ts";

/** Turn steps: short, redacted labels for what Claude is doing, shared by both phones; never contents, outputs, URL paths or prompts. */

export type Tense = "live" | "done";

const PATH_MAX = 60;
const COMMAND_MAX = 40;
const PATTERN_MAX = 30;
const AGENT_MAX = 50;
const SKILL_MAX = 30;

const EDIT_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);

export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** At most `max` characters as people see them (an emoji or an accented letter counts once, never split). */
function clip(text: string, max: number): string {
  const g = graphemes(text);
  return g.length > max ? `${g.slice(0, max - 1).join("")}…` : text;
}

/** At most TURN_STEP_LABEL_MAX characters and TURN_STEP_LABEL_UNITS UTF-16 units, cut between characters with "…". */
/** Without invisible text-direction controls, which can reverse a label on the phone (`build \u202Egnp.exe` showing as "exe.png"). */
export function withoutBidiControls(text: string): string {
  return text.replace(/[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g, "");
}

export function fitLabel(text: string): string {
  const clipped = clip(withoutBidiControls(text), TURN_STEP_LABEL_MAX);
  if (clipped.length <= TURN_STEP_LABEL_UNITS) return clipped;
  const kept: string[] = [];
  let units = 1; // the "…"
  for (const g of graphemes(clipped)) {
    if (units + g.length > TURN_STEP_LABEL_UNITS) break;
    kept.push(g);
    units += g.length;
  }
  return `${kept.join("").replace(/…$/, "")}…`;
}

/** The last `max` characters as people see them, with "…" in front when cut. */
function clipStart(text: string, max: number): string {
  const g = graphemes(text);
  return g.length > max ? `…${g.slice(g.length - (max - 1)).join("")}` : text;
}

/** Relative to the session's folder when inside it, else only the file name; long paths keep their end. */
export function shortPath(file: string, cwd: string | null): string {
  const dir = cwd ? normalize(cwd).replace(/\/+$/, "") : null;
  const full = normalize(isAbsolute(file) || !dir ? file : join(dir, file));
  let shown = dir && full.startsWith(`${dir}/`) ? full.slice(dir.length + 1) : basename(full);
  if (graphemes(shown).length > PATH_MAX) {
    const tail = graphemes(shown)
      .slice(-(PATH_MAX - 2))
      .join("");
    const slash = tail.indexOf("/");
    shown = `…/${slash >= 0 && slash < tail.length - 1 ? tail.slice(slash + 1) : basename(shown)}`;
    shown = clipStart(shown, PATH_MAX);
  }
  return shown;
}

/** The first words of a command: no `cd … &&`, no leading VAR=value, up to the first shell operator. */
export function shortCommand(command: string): string {
  let line = (command.split("\n").find((l) => l.trim()) ?? "").trim();
  for (;;) {
    const before = line;
    line = line.replace(/^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*/, "");
    line = line.replace(/^(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+/, "");
    if (line === before) break;
  }
  line = oneLine(line.split(/\s*(?:\|\||&&|\||;|\d*>|<|&(?!&))\s*/)[0] ?? "");
  if (graphemes(line).length > COMMAND_MAX) {
    const cut = graphemes(line)
      .slice(0, COMMAND_MAX - 1)
      .join("");
    const space = cut.lastIndexOf(" ");
    line = `${space > 10 ? cut.slice(0, space) : cut}…`;
  }
  return line;
}

function host(url: unknown): string | null {
  if (typeof url !== "string") return null;
  try {
    const h = new URL(url).hostname.replace(/^www\./, "");
    return h || null;
  } catch {
    return null;
  }
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v : null);

const LABEL_FIELDS = new Set([
  "file_path",
  "notebook_path",
  "command",
  "pattern",
  "url",
  "description",
  "skill",
  "name",
  "scriptPath",
  "workflow",
]);

/** Kind and label for one tool call, in the live ("Reading …") or finished ("Read …") form. */
export function stepFor(
  toolName: string,
  input: Record<string, unknown> | undefined,
  cwd: string | null,
  tense: Tense,
): { kind: TurnStepKind; label: string } {
  const live = tense === "live";
  // Secrets are removed from the whole value before anything is cut, so a cut never leaves half a token.
  const i: Record<string, unknown> = {};
  // Only the fields a label uses: Write.content or Edit strings can be huge and never reach a label.
  for (const [k, v] of Object.entries(input ?? {}))
    if (LABEL_FIELDS.has(k)) i[k] = typeof v === "string" && k !== "url" ? redact(v) : v;
  const pick = (): { kind: TurnStepKind; label: string } => {
    const file = str(i.file_path) ?? str(i.notebook_path);
    if (toolName === "Read")
      return {
        kind: "read",
        label: file
          ? `${live ? "Reading" : "Read"} ${shortPath(file, cwd)}`
          : live
            ? "Reading"
            : "Read a file",
      };
    if (EDIT_TOOLS.has(toolName))
      return {
        kind: "edit",
        label: file
          ? `${live ? "Editing" : "Edited"} ${shortPath(file, cwd)}`
          : live
            ? "Editing"
            : "Edited a file",
      };
    if (toolName === "Bash") {
      const cmd = str(i.command) ? shortCommand(i.command as string) : "";
      return {
        kind: "run",
        label: cmd ? `${live ? "Running" : "Ran"} ${cmd}` : live ? "Running a command" : "Ran a command",
      };
    }
    if (toolName === "Grep" || toolName === "Glob") {
      const pattern = str(i.pattern);
      const shown = pattern ? `“${clip(oneLine(pattern), PATTERN_MAX)}”` : null;
      const verb = live ? "Searching" : "Searched";
      return { kind: "search", label: shown ? `${verb} for ${shown}` : verb };
    }
    if (toolName === "WebSearch")
      return { kind: "web", label: live ? "Searching the web" : "Searched the web" };
    if (toolName === "WebFetch") {
      const site = host(i.url);
      if (site) return { kind: "web", label: `${live ? "Reading" : "Read"} ${site}` };
      return { kind: "web", label: live ? "Searching the web" : "Searched the web" };
    }
    if (toolName === "Task" || toolName === "Agent") {
      const what = str(i.description);
      const base = live ? "Running an agent" : "Ran an agent";
      return { kind: "agent", label: what ? `${base}: ${clip(oneLine(what), AGENT_MAX)}` : base };
    }
    if (toolName === "TodoWrite")
      return { kind: "todo", label: live ? "Updating the to-do list" : "Updated the to-do list" };
    if (toolName === "AskUserQuestion")
      return { kind: "question", label: live ? "Asking you a question" : "Asked you a question" };
    if (toolName === "ExitPlanMode")
      return { kind: "plan", label: live ? "Showing you the plan" : "Showed you the plan" };
    if (toolName === "Skill") {
      const name = str(i.skill) ?? str(i.name);
      const shown = name ? clip(oneLine(name), SKILL_MAX) : null;
      if (shown) return { kind: "other", label: `${live ? "Running" : "Ran"} the ${shown} skill` };
      return { kind: "other", label: live ? "Running a skill" : "Ran a skill" };
    }
    if (toolName === "Workflow") {
      const script = str(i.scriptPath) ?? str(i.name) ?? str(i.workflow);
      const name = script ? basename(script).replace(/\.[A-Za-z0-9]+$/, "") : "";
      const shown = name ? clip(oneLine(name), SKILL_MAX) : null;
      if (shown) return { kind: "agent", label: `${live ? "Running" : "Ran"} the ${shown} workflow` };
      return { kind: "agent", label: live ? "Running a workflow" : "Ran a workflow" };
    }
    if (toolName === "SendMessage")
      return { kind: "other", label: live ? "Messaging another session" : "Messaged another session" };
    if (toolName === "Monitor") {
      const what = str(i.description);
      const verb = live ? "Watching" : "Watched";
      return { kind: "other", label: `${verb} for ${what ? clip(oneLine(what), AGENT_MAX) : "output"}` };
    }
    if (toolName === "TaskStop")
      return { kind: "other", label: live ? "Stopping a background task" : "Stopped a background task" };
    if (toolName === "TaskOutput")
      return { kind: "other", label: live ? "Checking a background task" : "Checked a background task" };
    if (toolName === "ToolSearch") return { kind: "other", label: live ? "Loading tools" : "Loaded tools" };
    if (toolName === "ScheduleWakeup")
      return { kind: "other", label: live ? "Scheduling a wake-up" : "Scheduled a wake-up" };
    if (toolName === "EnterWorktree")
      return { kind: "other", label: live ? "Entering a worktree" : "Entered a worktree" };
    if (toolName === "ExitWorktree")
      return { kind: "other", label: live ? "Leaving a worktree" : "Left a worktree" };
    // A tool this helper has no wording for: its name, never just "Working".
    const mcp = /^mcp__(.+?)__(.+)$/.exec(toolName);
    const verb = live ? "Using" : "Used";
    return {
      kind: "other",
      label: mcp ? `${verb} ${mcp[2]} (${mcp[1]})` : `${verb} ${toolName || "a tool"}`,
    };
  };
  const { kind, label } = pick();
  return { kind, label: fitLabel(oneLine(redact(label))) };
}

export const THINKING_LABEL = "Thinking";

/** Keeps at most TURN_STEPS_MAX steps; the rest is a count. */
export function capSteps(steps: TurnStep[]): { steps: TurnStep[]; stepsMore?: number } {
  if (steps.length <= TURN_STEPS_MAX) return { steps };
  return { steps: steps.slice(0, TURN_STEPS_MAX), stepsMore: steps.length - TURN_STEPS_MAX };
}

/** A finished turn's steps and thinking lines (turn-timeline), capped, as the Turn's optional fields. */
export function timelineFields(
  steps: TurnStep[],
  thoughts: TurnStep[] = [],
): { steps?: TurnStep[]; stepsMore?: number; thoughts?: TurnStep[] } {
  const capped = capSteps(steps);
  const kept = thoughts.slice(0, TURN_THOUGHTS_MAX);
  return {
    ...(capped.steps.length ? { steps: capped.steps } : {}),
    ...(capped.stepsMore ? { stepsMore: capped.stepsMore } : {}),
    ...(kept.length ? { thoughts: kept } : {}),
  };
}

/** JSON for `turns.steps_json`; null when the turn has neither steps nor thinking lines. */
export function stepsJsonOf(f: ReturnType<typeof timelineFields>): string | null {
  return f.steps || f.thoughts ? JSON.stringify(f) : null;
}

/** `turns.steps_json` back into the Turn's optional fields; nothing for turns from before (NULL). */
export function parseStepsJson(json: string | null | undefined): {
  steps?: TurnStep[];
  stepsMore?: number;
  thoughts?: TurnStep[];
} {
  if (!json) return {};
  try {
    const v = JSON.parse(json) as { steps?: TurnStep[]; stepsMore?: number; thoughts?: TurnStep[] };
    const steps = Array.isArray(v.steps) && v.steps.length ? v.steps : null;
    const thoughts = Array.isArray(v.thoughts) && v.thoughts.length ? v.thoughts : null;
    return {
      ...(steps ? { steps } : {}),
      ...(steps && v.stepsMore ? { stepsMore: v.stepsMore } : {}),
      ...(thoughts ? { thoughts } : {}),
    };
  } catch {
    return {};
  }
}

// Live steps

/** The current step of each working session, read by `session.live` and `publicSession`. */
const current = new Map<string, { turnId: string; step: TurnStep }>();

export function liveStep(sessionId: string, turnId?: string): TurnStep | null {
  const entry = current.get(sessionId);
  if (!entry || (turnId !== undefined && entry.turnId !== turnId)) return null;
  return entry.step;
}

/** Tests only. */
export function resetLiveSteps(): void {
  current.clear();
}

export interface ToolCall {
  toolUseId: string | null;
  toolName: string;
  input: Record<string, unknown> | undefined;
  cwd: string | null;
  /** Set by Claude Code on tool calls made inside a subagent. */
  agentId: string | null;
}

interface TurnState {
  turnId: string;
  /** The newest tool call the transcript has no result for; null between tools. */
  running: TurnStep[];
  sawTool: boolean;
  /** The tool a permission prompt asks about: the live step while the prompt is open, before the transcript has the call. */
  prompt: TurnStep | null;
  current: TurnStep;
  lastSent: string | null;
  lastSentAt: number;
  trailing: unknown;
  thinking: unknown;
  /** The label of a note the screen or a hook put as the live step (a limit wait, a retry, compacting). */
  note: string | null;
}

/** Time and timers, injectable so tests move them by hand. */
export interface StepClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const realClock: StepClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/**
 * The live step of each running turn: the newest tool call the transcript has no result for, else "Thinking" (after
 * a short delay, so a quick next tool doesn't flicker). Emits `turn.step`, throttled per session, never the same
 * label twice in a row. The calls come from the transcript (`toolsRunning`); a permission prompt that is open shows
 * its tool before the transcript has it.
 */
export class StepTracker {
  private readonly clock: StepClock;
  private readonly turns = new Map<string, TurnState>();
  private readonly throttleMs: number;
  private readonly thinkingDelayMs: number;

  constructor(
    private readonly events: EventLog,
    opts: { throttleMs?: number; thinkingDelayMs?: number; clock?: StepClock } = {},
  ) {
    this.clock = opts.clock ?? realClock;
    this.throttleMs = opts.throttleMs ?? 1000;
    this.thinkingDelayMs = opts.thinkingDelayMs ?? 1500;
    // Going idle or ending without a Stop (an interrupt, the idle rule): the turn is over.
    events.subscribe((e) => {
      if (e.type === "session.upsert" && (e.session.status === "idle" || e.session.status === "ended"))
        this.clear(e.session.id);
    });
  }

  turnStarted(sessionId: string, turnId: string): void {
    const previous = this.turns.get(sessionId);
    if (previous) this.end(sessionId, previous);
    const state: TurnState = {
      turnId,
      running: [],
      sawTool: false,
      prompt: null,
      current: { kind: "thinking", label: THINKING_LABEL, at: this.clock.now() },
      lastSent: null,
      lastSentAt: 0,
      trailing: null,
      thinking: null,
      note: null,
    };
    this.turns.set(sessionId, state);
    this.show(sessionId, state, state.current);
  }

  /** A note from the screen or a hook (the usage limit wait, a retry, compacting): the live step says it until the turn goes on. */
  waitStarted(sessionId: string, label: string): void {
    const state = this.turns.get(sessionId);
    const fitted = fitLabel(label);
    if (!state || state.current.label === fitted) return;
    this.cancelThinking(state);
    state.note = fitted;
    this.show(sessionId, state, { kind: "other", label: fitted, at: this.clock.now() });
  }

  waitEnded(sessionId: string): void {
    const state = this.turns.get(sessionId);
    if (!state || state.note === null || state.current.label !== state.note) return;
    state.note = null;
    const running = state.running.at(-1);
    this.show(sessionId, state, running ?? { kind: "thinking", label: THINKING_LABEL, at: this.clock.now() });
  }

  /** The tool calls the transcript has no result for yet, oldest first: the newest is the live step. */
  toolsRunning(sessionId: string, turnId: string, running: TurnStep[]): void {
    const state = this.turns.get(sessionId);
    if (!state || state.turnId !== turnId) return;
    state.running = running;
    const newest = running.at(-1);
    if (newest) {
      state.sawTool = true;
      state.note = null;
    }
    if (state.prompt) return;
    if (newest) {
      this.cancelThinking(state);
      this.show(sessionId, state, newest);
    } else if (state.sawTool) this.scheduleThinking(sessionId, state);
  }

  /** A permission prompt opened for this tool call: the live step says what Claude is asking to do until the prompt closes. */
  promptOpened(
    sessionId: string,
    toolName: string,
    input: Record<string, unknown> | undefined,
    cwd: string | null,
  ): object | null {
    const state = this.turns.get(sessionId);
    if (!state) return null;
    const { tool, title } = actionFields(toolName, input, cwd);
    const prompt = {
      ...stepFor(toolName, input, cwd, "live"),
      tool,
      ...(title && toolName === "Bash" ? { title } : {}),
      at: this.clock.now(),
    };
    state.prompt = prompt;
    this.cancelThinking(state);
    this.show(sessionId, state, prompt);
    return prompt;
  }

  /** The prompt `promptOpened` returned closed, answered anywhere: the step goes back to the newest running call. */
  promptClosed(sessionId: string, handle: object): void {
    const state = this.turns.get(sessionId);
    if (!state?.prompt || state.prompt !== handle) return;
    state.prompt = null;
    const newest = state.running.at(-1);
    if (newest) this.show(sessionId, state, newest);
    else this.scheduleThinking(sessionId, state);
  }

  /** The turn ended: forgets it, and the events of the live step it left. */
  endTurn(sessionId: string, turnId: string): void {
    const state = this.turns.get(sessionId);
    if (!state || state.turnId !== turnId) this.events.deleteTurnSteps(turnId);
    else this.end(sessionId, state);
  }

  /** The session ended or went idle without a Stop. */
  clear(sessionId: string): void {
    const state = this.turns.get(sessionId);
    if (state) this.end(sessionId, state);
  }

  private end(sessionId: string, state: TurnState): void {
    if (state.trailing) this.clock.clearTimeout(state.trailing);
    this.cancelThinking(state);
    this.turns.delete(sessionId);
    if (current.get(sessionId)?.turnId === state.turnId) current.delete(sessionId);
    this.events.deleteTurnSteps(state.turnId);
  }

  private cancelThinking(state: TurnState): void {
    if (state.thinking) this.clock.clearTimeout(state.thinking);
    state.thinking = null;
  }

  private scheduleThinking(sessionId: string, state: TurnState): void {
    this.cancelThinking(state);
    state.thinking = this.clock.setTimeout(() => {
      state.thinking = null;
      if (this.turns.get(sessionId) !== state || state.running.length > 0) return;
      this.show(sessionId, state, { kind: "thinking", label: THINKING_LABEL, at: this.clock.now() });
    }, this.thinkingDelayMs);
  }

  private show(sessionId: string, state: TurnState, step: TurnStep): void {
    state.current = step;
    current.set(sessionId, { turnId: state.turnId, step });
    const wait = state.lastSentAt + this.throttleMs - this.clock.now();
    if (wait <= 0) this.send(sessionId, state);
    else if (!state.trailing)
      state.trailing = this.clock.setTimeout(() => {
        state.trailing = null;
        if (this.turns.get(sessionId) === state) this.send(sessionId, state);
      }, wait);
  }

  private send(sessionId: string, state: TurnState): void {
    const step = state.current;
    if (step.label === state.lastSent) return;
    state.lastSent = step.label;
    state.lastSentAt = this.clock.now();
    this.events.emit({ type: "turn.step", sessionId, turnId: state.turnId, step });
  }
}

// Steps from a transcript

export class TranscriptSteps {
  private readonly reader: TimelineReader;

  private finished = false;

  /** `transcriptPath`: where the session's transcript is, to read its agents' own transcripts (agent-progress). */
  constructor(cwd: string | null, startedAt: number | null = null, transcriptPath: string | null = null) {
    this.reader = new TimelineReader(cwd, startedAt, { transcriptPath });
  }

  /** The tool calls, with their tool, title and detail (turn-timeline). Agents are read as they ended. */
  get steps(): TurnStep[] {
    if (!this.finished) {
      this.finished = true;
      this.reader.finish();
    }
    return this.reader.actions;
  }

  /** The thinking lines ("Thought for 4s"). */
  get thoughts(): TurnStep[] {
    return this.reader.thoughts;
  }

  add(entry: TimelineEntry): void {
    this.reader.add(entry);
  }
}
