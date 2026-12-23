/** Relay wire protocol shared by the Mac daemon and the iOS app (zod schemas); bump PROTOCOL_VERSION on any breaking change. */
import { z } from "zod";

export const PROTOCOL_VERSION = 1;

// Domain objects

export const SessionStatus = z.enum(["working", "idle", "waiting", "ended"]);
export type SessionStatus = z.infer<typeof SessionStatus>;

export const SessionKind = z.enum(["interactive", "background", "unknown"]);
export type SessionKind = z.infer<typeof SessionKind>;

/** One thing Claude did in a turn: `label` is live in `turn.step`, finished in `Turn.steps`; apps treat an unknown `kind` as "other". */
export const TurnStepKind = z.enum([
  "thinking",
  "read",
  "edit",
  "run",
  "search",
  "web",
  "agent",
  "todo",
  "question",
  "plan",
  "other",
]);
export type TurnStepKind = z.infer<typeof TurnStepKind>;

/** At most this many characters in a step's label (one line, redacted). */
export const TURN_STEP_LABEL_MAX = 80;
/** Storage guard in UTF-16 units (what zod's max counts); the helper also cuts a label to it between characters. */
export const TURN_STEP_LABEL_UNITS = 4000;
/** A finished turn keeps at most this many steps; `Turn.stepsMore` counts the rest. */
export const TURN_STEPS_MAX = 100;

/** At most this many characters in a step's detail (a command, a path); the apps show at most 12 lines of it. */
export const TURN_STEP_DETAIL_MAX = 2000;
/** Storage guard in UTF-16 units for a detail. */
export const TURN_STEP_DETAIL_UNITS = 40_000;
/** A command's output keeps at most its last this many lines. */
export const TURN_STEP_OUTPUT_LINES = 20;
/** At most this many characters in a command's output (its end is kept). */
export const TURN_STEP_OUTPUT_MAX = 2000;
/** Storage guard in UTF-16 units for an output. */
export const TURN_STEP_OUTPUT_UNITS = 8000;
/** A step's `input` and `result` keep at most this many characters and lines (the start is kept). */
export const TURN_STEP_IO_MAX = 2000;
export const TURN_STEP_IO_LINES = 40;
/** Storage guard in UTF-16 units for an input or result. */
export const TURN_STEP_IO_UNITS = 8000;
/** A finished turn keeps at most this many thinking lines (`Turn.thoughts`). */
export const TURN_THOUGHTS_MAX = 100;
/** At most this many `turn.action` items (actions and thinking lines) are sent live per turn. */
export const TURN_ACTIONS_LIVE_MAX = 200;

/** An agent's step list in `children` keeps at most this many steps (agent-progress); `childrenMore` counts the rest. */
export const TURN_STEP_CHILDREN_MAX = 50;

const ioText = z
  .string()
  .max(TURN_STEP_IO_UNITS)
  .refine(
    (t) => graphemes(t).length <= TURN_STEP_IO_MAX && t.split("\n").length <= TURN_STEP_IO_LINES,
    `at most ${TURN_STEP_IO_MAX} characters in ${TURN_STEP_IO_LINES} lines`,
  );

const TurnStepBase = z.object({
  kind: TurnStepKind,
  /** At most TURN_STEP_LABEL_MAX characters as people see them (graphemes, as for session names). */
  label: z
    .string()
    .max(TURN_STEP_LABEL_UNITS)
    .refine((l) => sessionNameLength(l) <= TURN_STEP_LABEL_MAX, `at most ${TURN_STEP_LABEL_MAX} characters`),
  /** When the step started (epoch ms). */
  at: z.number(),
  /** The tool call failed. In a finished turn's steps, and in `turn.action` (turn-timeline). */
  failed: z.boolean().optional(),
  // turn-timeline: what the phones show for each action and thinking line.
  /** The tool call's `tool_use_id`, or the thinking entry's uuid: the same live and in the finished turn. */
  id: z.string().optional(),
  /** The tool's name as people see it ("Bash", "Read", an MCP tool's own name). */
  tool: z.string().optional(),
  /** The tool's own short description when Claude wrote one (Bash, Agent): redacted, one line. */
  title: z
    .string()
    .max(TURN_STEP_LABEL_UNITS)
    .refine((t) => sessionNameLength(t) <= TURN_STEP_LABEL_MAX, `at most ${TURN_STEP_LABEL_MAX} characters`)
    .optional(),
  /** The command, file path, pattern, site or agent description: redacted; may have line breaks. */
  detail: z
    .string()
    .max(TURN_STEP_DETAIL_UNITS)
    .refine((t) => graphemes(t).length <= TURN_STEP_DETAIL_MAX, `at most ${TURN_STEP_DETAIL_MAX} characters`)
    .optional(),
  /** How long a thinking line took, an agent ran, or a tool call took until its result (ms). */
  durationMs: z.number().nonnegative().optional(),
  /** Lines an edit put in, counted from what Claude asked for; only on `edit` steps. Never the text. */
  added: z.number().int().nonnegative().optional(),
  /** Lines an edit took out; absent for a written file, whose old content the helper doesn't know. */
  removed: z.number().int().nonnegative().optional(),
  /**
   * What a shell command printed, once it has ended: redacted, without control codes, its last lines. Only on
   * `run` steps, and only for phones that say `pieces` in `hello`.
   */
  output: z
    .string()
    .max(TURN_STEP_OUTPUT_UNITS)
    .refine(
      (t) => graphemes(t).length <= TURN_STEP_OUTPUT_MAX && t.split("\n").length <= TURN_STEP_OUTPUT_LINES,
      `at most ${TURN_STEP_OUTPUT_MAX} characters in ${TURN_STEP_OUTPUT_LINES} lines`,
    )
    .optional(),
  /** Lines before `output` were left out. Sent only when true. */
  outputCut: z.boolean().optional(),
  /** A shell command's exit status once it has ended: 0 when it went well, the code when it failed. */
  exitCode: z.number().int().nonnegative().optional(),
  /**
   * What the call was given, as text for a detail view: an MCP tool's arguments as pretty JSON, an edit's removed and
   * added lines, a written file's content, an agent's prompt, a search's query. Redacted, the start kept. Not on
   * `run` steps (their command is `detail`). Only for phones that say `pieces` in `hello`.
   */
  input: ioText.optional(),
  /** `input` goes on beyond what is shown. Sent only when true. */
  inputCut: z.boolean().optional(),
  /** What a call returned, once it has ended: redacted, the start kept. Not on `run` steps (they use `output`). Only for phones that say `pieces`. */
  result: ioText.optional(),
  /** `result` goes on beyond what is shown. Sent only when true. */
  resultCut: z.boolean().optional(),
  // agent-progress: an agent's or workflow's step. Older phones ignore these.
  /** The agent is still running: its label is in the live form ("Running an agent: …"), not "Ran …". */
  running: z.boolean().optional(),
  /** A workflow's agent line: "running", "done" or "failed". */
  state: z.string().max(40).optional(),
});

/** One step; an agent's or workflow's also carries progress (`children`, at most TURN_STEP_CHILDREN_MAX, without details). */
export const TurnStep = TurnStepBase.extend({
  /** How many steps the agent has taken so far (all of them, also those beyond `children`). */
  stepCount: z.number().int().nonnegative().optional(),
  /** The agent's current step, in the live form ("Reading lib.ts"); only while it runs. */
  current: z
    .string()
    .max(TURN_STEP_LABEL_UNITS)
    .refine((l) => sessionNameLength(l) <= TURN_STEP_LABEL_MAX, `at most ${TURN_STEP_LABEL_MAX} characters`)
    .optional(),
  children: z.array(TurnStepBase).max(TURN_STEP_CHILDREN_MAX).optional(),
  /** How many of the agent's steps (or a workflow's agents) were left out over TURN_STEP_CHILDREN_MAX. */
  childrenMore: z.number().int().positive().optional(),
});
export type TurnStep = z.infer<typeof TurnStep>;

/** Something Claude wrote between tool calls: Markdown, redacted, cut at TURN_MESSAGE_MAX; sent in `turn.message`. */
export const TURN_MESSAGE_MAX = 2000;
/** Storage guard in UTF-16 units; the helper also cuts a message to it, between characters. */
export const TURN_MESSAGE_UNITS = 40_000;
/** A turn keeps at most this many messages; `Turn.messagesMore` counts the rest. */
export const TURN_MESSAGES_MAX = 50;

export const TurnMessage = z.object({
  /** The transcript entry's uuid: the live event and the finished turn use the same id. */
  id: z.string(),
  /** At most TURN_MESSAGE_MAX characters as people see them, " …" included when cut. */
  text: z
    .string()
    .max(TURN_MESSAGE_UNITS)
    .refine((t) => graphemes(t).length <= TURN_MESSAGE_MAX, `at most ${TURN_MESSAGE_MAX} characters`),
  /** When Claude wrote it (epoch ms). */
  at: z.number(),
  /** The text was cut. Sent only when true. */
  truncated: z.boolean().optional(),
});
export type TurnMessage = z.infer<typeof TurnMessage>;

/** Something Claude left running after a turn (a shell or an agent); apps treat an unknown `kind` as "agent". */
export const BackgroundTask = z.object({
  id: z.string(),
  kind: z.string(),
  /** The task's description, else the command's first words: redacted, one line, at most 80 characters. */
  title: z
    .string()
    .max(TURN_STEP_LABEL_UNITS)
    .refine((t) => sessionNameLength(t) <= TURN_STEP_LABEL_MAX, `at most ${TURN_STEP_LABEL_MAX} characters`),
  /** A shell's command: redacted, at most TURN_STEP_DETAIL_MAX characters. */
  detail: z
    .string()
    .max(TURN_STEP_DETAIL_UNITS)
    .refine((t) => graphemes(t).length <= TURN_STEP_DETAIL_MAX, `at most ${TURN_STEP_DETAIL_MAX} characters`)
    .optional(),
  /** An agent's type ("general-purpose"). */
  agentType: z.string().optional(),
  /** What the agent or workflow was asked to do, when the helper saw it start: redacted, the start kept (like a step's `input`). */
  prompt: ioText.optional(),
  /** `prompt` goes on beyond what is shown. Sent only when true. */
  promptCut: z.boolean().optional(),
  /** When the helper first saw it (epoch ms). */
  startedAt: z.number(),
  /** An agent's newest tool call, in the live form ("Running sleep 15"). */
  activity: TurnStep.optional(),
  /** A phone asked to stop it: held until Claude Code is free, or being carried out. Sent only when true. */
  stopping: z.boolean().optional(),
  /** Why the last stop failed; gone when another is asked. */
  stopError: z.string().max(200).optional(),
});
export type BackgroundTask = z.infer<typeof BackgroundTask>;

// Attachments: photos and files sent from a phone reach Claude as file paths.

/** At most this many attachments in one message (`session.send`). */
export const ATTACHMENTS_MAX = 10;
/** At most this many bytes in one attachment: 50 MB. */
export const ATTACHMENT_MAX_BYTES = 50 * 1024 * 1024;
/** Bytes in one chunk or `attachment.get` reply; as base64 JSON it fits one relay frame (256 KiB, cloud/src/index.ts). */
export const ATTACHMENT_CHUNK_BYTES = 128 * 1024;
/** The largest file sent as one `attachment.body` message: its base64 must fit a 64 MiB message. */
export const ATTACHMENT_BODY_MAX_BYTES = 40 * 1024 * 1024;
/** How long an unfinished upload is kept (ms). */
export const ATTACHMENT_UPLOAD_TTL_MS = 60 * 60_000;
/** How long a saved attachment is kept on the computer (ms). */
export const ATTACHMENT_KEEP_MS = 7 * 86_400_000;

/** An attachment saved on the computer; `path` is as typed into the session (unquoted), so an app can show a chip. */
export const AttachmentRef = z.object({
  id: z.string(),
  /** The file name the phone sent ("IMG_1234.HEIC"), without the helper's id prefix. */
  name: z.string(),
  /** MIME type as the phone sent it ("image/jpeg"); "application/octet-stream" when unknown. */
  mime: z.string(),
  /** Bytes. */
  size: z.number().int().nonnegative(),
  path: z.string(),
  /** The file was removed from the computer (after 7 days): `attachment.get` can't fetch it. Sent only when true. */
  removed: z.boolean().optional(),
});
export type AttachmentRef = z.infer<typeof AttachmentRef>;

/** `attachment.begin`'s result: send `chunks` chunks of `chunkSize` bytes (the last one shorter). */
export const AttachmentUpload = z.object({
  id: z.string(),
  chunkSize: z.number().int().positive(),
  chunks: z.number().int().nonnegative(),
});
export type AttachmentUpload = z.infer<typeof AttachmentUpload>;

/** `attachment.chunk`'s result: how many different chunks of the upload arrived so far. */
export const AttachmentChunkAck = z.object({
  id: z.string(),
  index: z.number().int().nonnegative(),
  received: z.number().int().nonnegative(),
});
export type AttachmentChunkAck = z.infer<typeof AttachmentChunkAck>;

/** `attachment.get`'s result: chunk `index` (base64), or with `thumbnail` a small JPEG; `size` and `sha256` describe what is fetched. */
export const AttachmentData = z.object({
  id: z.string(),
  name: z.string(),
  mime: z.string(),
  size: z.number().int().nonnegative(),
  sha256: z.string(),
  chunkSize: z.number().int().positive(),
  chunks: z.number().int().positive(),
  index: z.number().int().nonnegative(),
  data: z.string(),
  thumbnail: z.boolean().optional(),
});
export type AttachmentData = z.infer<typeof AttachmentData>;

/** `attachment.discard`'s result; `discarded` is false for an unknown or already removed id, which is not an error. */
export const AttachmentDiscarded = z.object({
  id: z.string(),
  discarded: z.boolean(),
});
export type AttachmentDiscarded = z.infer<typeof AttachmentDiscarded>;

/** `session.send`'s result: how it went in (`tmux`, `iterm`, `pty`, `socket`, ...) or `queued`; `repeat` (only true): this `sendId` was delivered already. */
export const SendResult = z.object({
  via: z.string(),
  repeat: z.literal(true).optional(),
  /** With `via: "queued"`: why it waits. Older helpers leave it out, and the phone then says the Mac is locked. */
  reason: z.enum(["locked", "typing", "draft", "dialog"]).optional(),
  /** With `via: "socket"`: Claude Code holds the message for approval at the Mac (only true); `reply.held` events follow. */
  heldAtMac: z.literal(true).optional(),
});
export type SendResult = z.infer<typeof SendResult>;

/** `session.delivered`'s result: whether the helper has the message with this `sendId`, and how it went in. */
export const DeliveryCheck = z.object({
  delivered: z.boolean(),
  via: z.string().optional(),
});
export type DeliveryCheck = z.infer<typeof DeliveryCheck>;

/** At most this long, a `sendId` the phone may ask about or send again. */
export const SEND_ID_MAX = 100;

/** One of the plan's usage limits: how much of the window is used, and when it starts over. */
export const UsageLimit = z.object({
  /** Share of the window already used, 0 to 100. */
  usedPercent: z.number(),
  /** When the window resets, in ms since epoch. Absent when Claude Code doesn't say. */
  resetsAt: z.number().optional(),
});
export type UsageLimit = z.infer<typeof UsageLimit>;

/** What is left of the limits, from Claude Code's status line; every part is optional. */
export const Usage = z.object({
  /** Share of this session's context window still free, 0 to 100. */
  contextLeftPercent: z.number().optional(),
  /** True while Claude Code refuses prompts because the context is full, until it is compacted or cleared. */
  contextFull: z.literal(true).optional(),
  /** The plan's 5-hour limit. */
  fiveHour: UsageLimit.optional(),
  /** The plan's weekly limit. */
  sevenDay: UsageLimit.optional(),
});
export type Usage = z.infer<typeof Usage>;

/** Why a session ended; apps read a value they don't know as `other`. */
export const SESSION_END_REASONS = [
  "exit",
  "clear",
  "resume",
  "logout",
  "closed",
  "untrusted",
  "stopped",
  "other",
] as const;
export const SessionEndReason = z.enum(SESSION_END_REASONS);
export type SessionEndReason = z.infer<typeof SessionEndReason>;

/** A terminal dialog the phone can't answer, shown on the session until it goes away. */
export const AtMacDialog = z.object({
  id: z.string(),
  kind: z.string(),
  title: z.string(),
  /** `session.dialog` with `close` can dismiss it. */
  canClose: z.boolean(),
});
export type AtMacDialog = z.infer<typeof AtMacDialog>;

/** The states of a phone message in `message.state`. */
export const MESSAGE_STATES = [
  "accepted",
  "queued",
  "held",
  "typed",
  "started",
  "ended",
  "dropped",
  "failed",
] as const;

/** A session's change counter; of two copies of the same thing the higher `rev` is newer. Sent only by helpers that say `rev` in their capabilities. */
export const Rev = z.number().int().nonnegative();

/** The `sendId`s of the phone messages a turn answers, in the order they were sent; absent when none. */
export const SendIds = z.array(z.string().min(1).max(SEND_ID_MAX)).max(100);

/** Names a phone command so a repeat after a dropped link is recognised; for a send it equals the `sendId`. */
export const CmdId = z.string().min(1).max(SEND_ID_MAX);

/** How the helper reaches a session: `kind` names the route, `limited` is true when it can't type, stop or show what the terminal shows. */
export const SessionChannel = z.object({
  kind: z.string(),
  limited: z.boolean().optional(),
  /** True when `session.makeBackground` can move this session out of its terminal. */
  canBackground: z.boolean().optional(),
});
export type SessionChannel = z.infer<typeof SessionChannel>;

export const Session = z.object({
  id: z.string(),
  name: z.string().nullable(),
  cwd: z.string(),
  project: z.string(),
  branch: z.string().nullable(),
  kind: SessionKind,
  status: SessionStatus,
  /** First prompt of the session, used as a human-readable title. */
  title: z.string().nullable(),
  terminal: z.string().nullable(),
  /** True when Relay can deliver free text into this session. */
  canReceive: z.boolean(),
  /** How a reply would arrive: "typed" as the person's own input or "labelled" (through the inbox); absent on older helpers. */
  replyRoute: z.enum(["typed", "labelled"]).optional(),
  /** How the helper reaches the session; absent on older helpers. */
  channel: SessionChannel.optional(),
  /** With "labelled": what would make replies arrive typed ("accessibility"); absent when nothing the person can switch on helps. */
  replyFix: z.enum(["accessibility"]).optional(),
  /** True when a typed `/name` runs as a command in this session, false when it would arrive as a note; absent on older helpers and for ended sessions. See `session.commands`. */
  commandsRun: z.boolean().optional(),
  /** Set by older helpers while a session ran in a headless Claude Code process they started; current helpers continue a chat in a terminal of their own and never set it. */
  runsInHelper: z.literal(true).optional(),
  /** No process runs the chat (the computer restarted under it, or an older helper stopped it): still listed, and a message or `session.openChat` with its own id continues it. */
  idleStopped: z.literal(true).optional(),
  /** True when the chat started from the phone and was then continued in the person's own terminal (`terminal` says which). */
  movedToTerminal: z.literal(true).optional(),
  startedAt: z.number(),
  updatedAt: z.number(),
  lastSummary: z.string().nullable(),
  /** Only when renamed from a phone (`session.rename`): what `name` would be without it; `name` then holds the phone's name. */
  originalName: z.string().nullable().optional(),
  /** The session's `rev` when a `session.rename` or `session.pin` reply was made; absent elsewhere. */
  rev: Rev.optional(),
  /** When the session was pinned (`session.pin`), in ms since epoch; present only when pinned, newest pin first. */
  pinnedAt: z.number().nullable().optional(),
  /** What Claude is doing right now (live form), while the session works; absent otherwise. */
  step: TurnStep.nullable().optional(),
  /** The id of the turn running now, while the session works; absent otherwise and on older helpers. */
  turnId: z.string().optional(),
  /** Shells and agents still running in the background (background-work); absent when none. */
  background: z.array(BackgroundTask).optional(),
  /** Ids of background tasks a phone's Stop ended; a task that left the list and is not here finished by itself. */
  stoppedTasks: z.array(z.string()).optional(),
  /** The model the session runs, as people read it ("Fable 5.2"); absent when the helper doesn't know. */
  model: z.string().optional(),
  /** The session's effort level ("medium"), when known; absent otherwise. */
  effort: z.string().optional(),
  /** A model picked while Claude works, typed once it is idle (`session.model` answered `queued`); absent when none waits. */
  pendingModel: z.string().optional(),
  /** Same for an effort level. */
  pendingEffort: z.string().optional(),
  /** A permission mode picked while a question covers Claude Code's prompt, switched to once it is answered. */
  pendingPermissionMode: z.string().optional(),
  /** Why a queued pick could not be applied: a plain sentence, sent once with the update that drops the pick. */
  pickRefusal: z.string().optional(),
  /** What is left of the plan limits and the session's context (usage-left); absent when the helper has none. */
  usage: Usage.optional(),
  /** The next message Claude Code suggests (one line, redacted), present only while idle and readable off the screen. */
  suggestion: z.string().optional(),
  /** Present (true) while a reply to this session waits for approval at the Mac (`reply.held`); absent otherwise. */
  heldAtMac: z.literal(true).optional(),
  /** Claude Code's permission mode from the last hook; a session that skips prompts may need approval at the Mac for inbox replies. */
  permissionMode: z.string().optional(),
  /** The permission modes `session.permissionMode` can switch this session to; absent when the phone can only show the mode. */
  permissionModes: z.array(z.string()).optional(),
  /** Only with status `ended`: why it ended. */
  endReason: z.string().optional(),
  /** The session that took over after this one ended (`/clear`, `/resume`). */
  replacedBy: z.string().optional(),
  /** The session this one took over from. */
  replaces: z.string().optional(),
  /** A terminal dialog that waits at the computer and that the phone can't answer; absent when none. */
  atMac: AtMacDialog.optional(),
});
export type Session = z.infer<typeof Session>;

/** A name given from a phone: one line, at most 60 characters as people see them (grapheme clusters, as Swift's String.count). */
export const SESSION_NAME_MAX = 60;
/** Storage guard for long emoji sequences; far above any 60-character name people type. */
const SESSION_NAME_MAX_UNITS = 1000;
const LINE_BREAK = /[\n\r\v\f\u0085\u2028\u2029]/;
/** Whitespace, separators and invisible format characters (zero-width space, word joiner, BOM…). */
const INVISIBLE = /^[\s\p{Z}\p{Cf}]*$/u;

export function sessionNameLength(name: string): number {
  return graphemes(name).length;
}

/** A text split into characters as people see them (grapheme clusters). */
export function graphemes(text: string): string[] {
  return [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)].map((s) => s.segment);
}

export const TurnStats = z.object({
  durationMs: z.number().nullable(),
  toolCalls: z.number(),
  filesEdited: z.array(z.string()),
});
export type TurnStats = z.infer<typeof TurnStats>;

/** A slash command Claude Code ran without the model; `Turn.summary` is its output or the helper's line. */
export const TurnCommand = z.object({ name: z.string(), args: z.string().optional() });
export type TurnCommand = z.infer<typeof TurnCommand>;

/**
 * What a `!` command (Claude Code's bash mode) printed: redacted, without control codes, each part cut like a step's
 * output (its last lines). The command is in `Turn.prompt` as `! command`; `Turn.summary` holds both parts as text.
 */
export const TurnBash = z.object({
  stdout: z.string().max(TURN_STEP_OUTPUT_UNITS),
  stderr: z.string().max(TURN_STEP_OUTPUT_UNITS),
  /** Lines before what is kept were left out. Sent only when true. */
  cut: z.boolean().optional(),
  /** Which part lost its first lines. Sent only when true; `cut` is true when either is. */
  stdoutCut: z.boolean().optional(),
  stderrCut: z.boolean().optional(),
});
export type TurnBash = z.infer<typeof TurnBash>;

/** The helper typed this turn's prompt itself to stop a background agent. Apps show a small line instead of the prompt and the answer. */
export const TurnAgentStop = z.object({
  taskId: z.string(),
  name: z.string(),
  /** Sent once the turn ended: whether Claude's TaskStop call for this task went through. */
  stopped: z.boolean().optional(),
});
export type TurnAgentStop = z.infer<typeof TurnAgentStop>;

export const Turn = z.object({
  id: z.string(),
  sessionId: z.string(),
  prompt: z.string().nullable(),
  /** Compact, redacted preview of the final assistant message (Markdown). */
  summary: z.string(),
  /** Length of the full (redacted) text; fetch it with `turn.full`. */
  fullLength: z.number(),
  truncated: z.boolean(),
  stats: TurnStats,
  failed: z.boolean(),
  startedAt: z.number().nullable(),
  endedAt: z.number(),
  /** True on a turn the user stopped (the phone's Stop, session.interrupt, or Esc); sent only when true; `failed` stays false. */
  stopped: z.boolean().optional(),
  /** True on the turn_done of a prompt stopped before Claude answered, which Claude Code put back in its box. Apps drop the turn; the helper keeps no record of it. */
  putBack: z.literal(true).optional(),
  /** True on the turn_done event of a turn whose Claude Code process died; sent only when true. Raises no push. */
  died: z.boolean().optional(),
  /** True on the turn_done of a turn a later prompt replaced before its own Stop; sent only when true. Raises no push. */
  replaced: z.literal(true).optional(),
  /** The turn's tool calls, oldest first, in the finished form ("Read …"); at most TURN_STEPS_MAX. */
  steps: z.array(TurnStep).max(TURN_STEPS_MAX).optional(),
  /** How many steps were left out over TURN_STEPS_MAX. */
  stepsMore: z.number().int().positive().optional(),
  /** The turn's thinking lines ("Thought for 4s"), oldest first; apps merge them with steps and messages by `at`. */
  thoughts: z.array(TurnStep).max(TURN_THOUGHTS_MAX).optional(),
  /** What Claude wrote between tool calls, oldest first, without the final answer; at most TURN_MESSAGES_MAX. */
  messages: z.array(TurnMessage).max(TURN_MESSAGES_MAX).optional(),
  /** How many messages were left out over TURN_MESSAGES_MAX. */
  messagesMore: z.number().int().positive().optional(),
  /** Attachments whose paths are in `prompt`, in order; absent when none (`prompt` keeps the paths for older apps). */
  attachments: z.array(AttachmentRef).optional(),
  /** Set on a turn made by a slash command Claude Code ran itself; never pushed as done. Older phones show an ordinary turn. */
  command: TurnCommand.optional(),
  /** Set on the turn of a `!` command once it ended. While it runs, the live turn's prompt starts with `!`. Older phones show an ordinary turn. */
  bash: TurnBash.optional(),
  /** Set when the helper typed the prompt to stop a background agent. Never pushed as done. Older phones show an ordinary turn. */
  agentStop: TurnAgentStop.optional(),
  /** The `sendId`s of the phone messages this turn answers. */
  sendIds: SendIds.optional(),
});
export type Turn = z.infer<typeof Turn>;

/** The turn a session is working on: `session.live`'s result, and `live` in `session.turns` with `withLive`. */
export const LiveTurn = z.object({
  turnId: z.string(),
  prompt: z.string(),
  startedAt: z.number(),
  step: TurnStep.optional(),
  messages: z.array(TurnMessage).optional(),
  actions: z.array(TurnStep).optional(),
  attachments: z.array(AttachmentRef).optional(),
  /** As in `Turn.agentStop`. */
  agentStop: TurnAgentStop.optional(),
  /** The session's `rev` when this was read. */
  rev: Rev.optional(),
  /** As in `Turn.sendIds`. */
  sendIds: SendIds.optional(),
});
export type LiveTurn = z.infer<typeof LiveTurn>;

/** `session.turns` with `withLive`: the page and the running turn (null when none), in one reply. */
export const TurnsWithLive = z.object({
  turns: z.array(Turn),
  live: LiveTurn.nullable(),
  rev: Rev.optional(),
});
export type TurnsWithLive = z.infer<typeof TurnsWithLive>;

/** How session.interrupt reached Claude ("message": asked, not stopped yet); apps treat any other value as a stop. */
export const InterruptVia = z.enum([
  "prompt",
  "pty",
  "tmux",
  "iterm",
  "wezterm",
  "kitty",
  "inbox",
  "message",
  "headless",
]);
export type InterruptVia = z.infer<typeof InterruptVia>;

export const KEY_NAMES = ["escape", "enter", "up", "down", "shiftTab", "x", "stash", "clear"] as const;

export const KeyResult = z.object({ via: InterruptVia });
export type KeyResult = z.infer<typeof KeyResult>;

export const InterruptResult = z.object({
  via: InterruptVia,
  /** The stopped turn, once the helper saw it end (within a few seconds); null otherwise. */
  turnId: z.string().nullable(),
  /** Present (true) when the stop message sits at the Mac waiting for approval: nothing has stopped yet. */
  heldAtMac: z.literal(true).optional(),
  /** Present (true) when Claude Code took the prompt back before answering: the turn left no trace, and the text belongs in the reply box again. */
  putBack: z.literal(true).optional(),
});
export type InterruptResult = z.infer<typeof InterruptResult>;

/** The model names the phone offers; Claude Code's `/model <name>` takes each of them. */
export const MODEL_ALIASES = [
  "default",
  "fable",
  "opus",
  "sonnet",
  "haiku",
  "opusplan",
  "fable[1m]",
  "opus[1m]",
  "sonnet[1m]",
] as const;
export const ModelAlias = z.enum(MODEL_ALIASES);
export type ModelAlias = z.infer<typeof ModelAlias>;

/** The effort levels the phone offers; Claude Code's `/effort <level>` takes each of them. */
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max", "auto"] as const;
export const EffortLevel = z.enum(EFFORT_LEVELS);
export type EffortLevel = z.infer<typeof EffortLevel>;

/** The permission modes the phone can ask for; Claude Code's Shift+Tab cycle reaches each of them. */
export const PERMISSION_MODES = ["default", "acceptEdits", "plan", "auto", "bypassPermissions"] as const;
export const PermissionModeName = z.enum(PERMISSION_MODES);
export type PermissionModeName = z.infer<typeof PermissionModeName>;

/** `session.permissionMode`'s result: the mode the terminal showed once Claude Code switched. */
export const PermissionModeResult = z.object({
  mode: z.string(),
  /** With `wait`: a question is in the way, so the switch happens after it (`Session.pendingPermissionMode`); `mode` is the current one. */
  queued: z.literal(true).optional(),
});
export type PermissionModeResult = z.infer<typeof PermissionModeResult>;

/** `session.model`'s result: the command that was typed, or `queued` while Claude works (the session then carries `pendingModel` or `pendingEffort`). The new model shows in the session once Claude Code reports it. */
export const ModelResult = z.object({
  via: z.string(),
});
export type ModelResult = z.infer<typeof ModelResult>;

export const QuestionOption = z.object({ label: z.string(), description: z.string().optional() });
export const Question = z.object({
  question: z.string(),
  header: z.string().optional(),
  options: z.array(QuestionOption),
  multiSelect: z.boolean().optional(),
});
export type Question = z.infer<typeof Question>;

export const PromptPayload = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("question"), questions: z.array(Question) }),
  z.object({
    kind: z.literal("plan"),
    plan: z.string(),
    planFilePath: z.string().nullable(),
    /** Extra ways to approve this session's plan, `bypassPermissions` and `auto`, when Claude Code offers them there. Older helpers leave it out: the phone offers none. */
    approvalModes: z.array(z.enum(["bypassPermissions", "auto"])).optional(),
  }),
  z.object({
    kind: z.literal("permission"),
    toolName: z.string(),
    /** Human-readable one-liner, e.g. the Bash command or the edited file path. */
    summary: z.string(),
    /** Claude Code's own one-line description of the call (a Bash command's `description`), redacted; may be absent. */
    description: z.string().optional(),
    /** Redacted JSON of the tool input, for the detail view. */
    detail: z.string(),
    canAlwaysAllow: z.boolean(),
  }),
]);
export type PromptPayload = z.infer<typeof PromptPayload>;

export const PromptKind = z.enum(["question", "plan", "permission"]);
export type PromptKind = z.infer<typeof PromptKind>;

export const ResolvedBy = z.enum(["phone", "mac", "timeout", "superseded"]);
export type ResolvedBy = z.infer<typeof ResolvedBy>;

export const PromptDialog = z.object({ kind: z.string(), title: z.string() });
export type PromptDialog = z.infer<typeof PromptDialog>;

export const Prompt = z.object({
  id: z.string(),
  sessionId: z.string(),
  kind: PromptKind,
  payload: PromptPayload,
  status: z.enum(["open", "closed"]),
  resolvedBy: ResolvedBy.nullable(),
  createdAt: z.number(),
  resolvedAt: z.number().nullable(),
  /** What was decided, in a few words ("SwiftData", "Allowed", "Revised: add tests"); null while open or unknown. */
  outcome: z.string().nullable().optional(),
  /** True when a long text in `payload` was cut to fit the relay's limit (each cut ends "… (N more characters)"). */
  truncated: z.boolean().optional(),
  /** On a `question` that is a terminal dialog: `kind` is trust, mcpServer, rateLimit, exitTasks, modelSwitch, confirm or other. */
  dialog: PromptDialog.optional(),
});
export type Prompt = z.infer<typeof Prompt>;

export const Answer = z.discriminatedUnion("kind", [
  /** Maps each question's text to the chosen label(s) (multi-select joined with ", ") or free text. */
  z.object({
    kind: z.literal("question"),
    answers: z.record(z.string(), z.string()),
    /** Question text to the index of the option picked, since a notification button shows a cut title; older phones leave it out. */
    choices: z.record(z.string(), z.number().int().min(0)).optional(),
  }),
  z.object({
    kind: z.literal("plan"),
    action: z.enum([
      "approve",
      "approve_accept_edits",
      "approve_bypass_permissions",
      "approve_auto",
      "revise",
      "reject",
    ]),
    feedback: z.string().optional(),
  }),
  z.object({
    kind: z.literal("permission"),
    action: z.enum(["allow", "allow_always", "deny"]),
    reason: z.string().optional(),
  }),
]);
export type Answer = z.infer<typeof Answer>;

/** The computer the phone is paired with, in the `pair` and `hello` replies; a missing `host` means a Mac. */
export const HostInfo = z.object({
  os: z.enum(["macos", "linux"]),
  /** "Ana's MacBook Pro", or the short hostname on Linux. May be empty. */
  name: z.string(),
  /** True only when the helper can find `claude` and so start a session from the phone (`session.start`). */
  canStartSessions: z.boolean().optional(),
  /** True when `session.start` may leave out `text` and start an empty session. Older helpers lack it. */
  canStartEmpty: z.boolean().optional(),
  /** True when `session.stopBackground` works here. An older helper lacks it: the phone hides Stop. */
  canStopBackground: z.boolean().optional(),
  /** True when `session.stopBackground` also stops an agent, by asking Claude to. Older helpers stop shells only. */
  canStopBackgroundAgents: z.boolean().optional(),
  /** True when `session.chats` and `session.openChat` work here. An older helper lacks it: `/resume` keeps its warning. */
  canResumeChats: z.boolean().optional(),
  /** Plain words when this computer's Claude Code is older than Relay needs: which version, and how to update. The phone shows it as is. */
  claudeNotice: z.string().max(300).optional(),
  /** The helper's own version ("0.10.17"). Older helpers lack it. */
  version: z.string().max(40).optional(),
  /** The newest release Homebrew knew of at the helper's last daily look; absent when it hasn't looked or couldn't. */
  latestVersion: z.string().max(40).optional(),
  /** Whether `helper.update` works here: true only for a Homebrew install run by launchd or systemd. Older helpers lack it: the phone offers no update. */
  canUpdate: z.boolean().optional(),
  /** What this helper does beyond the base protocol: `promptIdTurns`, `rev`, `ledger`, `resume`, `phonePieces`, `attachmentBody`, `turnStop` (`session.interrupt` checks `turnId`), `pickIds` (`session.model` and `session.permissionMode` take `cmdId`), `dialogHold` (`session.send` under a dialog's question is held until it is answered, not refused). A phone ignores a name it doesn't know. */
  capabilities: z.array(z.string().max(50)).max(50).optional(),
});
export type HostInfo = z.infer<typeof HostInfo>;

/** One folder past sessions ran in, as `sessions.directories` lists them. */
export const SessionDirectory = z.object({
  /** Absolute path, the value `session.start` takes. */
  path: z.string(),
  /** The folder's project name (the repository's name, or the folder's own). */
  project: z.string(),
  /** When a session in this folder was last active, epoch ms. */
  lastUsedAt: z.number(),
});
export type SessionDirectory = z.infer<typeof SessionDirectory>;

/** `session.start`'s result: the new session's id, as it appears in `sessions.list`. */
export const SessionStarted = z.object({ sessionId: z.string() });
export type SessionStarted = z.infer<typeof SessionStarted>;

/** One past chat in a folder, as `session.chats` lists it. */
export const ChatSummary = z.object({
  /** The chat's id: what `session.openChat` takes, and the session id once it is open. */
  id: z.string(),
  /** Its name in Claude Code, else its first message; one line, redacted. */
  title: z.string(),
  /** When it was last used, epoch ms. */
  updatedAt: z.number(),
  /** The messages in it: what you wrote and what Claude answered. */
  messages: z.number().int().nonnegative(),
  /** Sent only when true: the chat is open on the computer now. */
  open: z.boolean().optional(),
});
export type ChatSummary = z.infer<typeof ChatSummary>;

/** `session.chats`'s result: newest first; `more` is sent only when another page follows. */
export const ChatList = z.object({ chats: z.array(ChatSummary), more: z.boolean().optional() });
export type ChatList = z.infer<typeof ChatList>;

/** `session.openChat`'s result: the session to open (the chat's own id), and `alreadyOpen` when nothing was started. */
export const ChatOpened = z.object({ sessionId: z.string(), alreadyOpen: z.boolean().optional() });
export type ChatOpened = z.infer<typeof ChatOpened>;

/** `session.resume`'s result: the chat opened in a terminal of the helper's own and the message was typed into it (`via` keeps the name phones already decode). */
export const SessionResumed = z.object({ via: z.literal("headless") });
export type SessionResumed = z.infer<typeof SessionResumed>;

/** Where a slash command comes from: Claude Code itself, `~/.claude`, the session's folder, or an installed plugin. */
export const SlashCommandSource = z.enum(["builtin", "user", "project", "plugin"]);
export type SlashCommandSource = z.infer<typeof SlashCommandSource>;

/** One command or skill the phone can offer; `name` has no leading slash, a plugin's reads `plugin:name`. */
export const SlashCommand = z.object({
  name: z.string(),
  description: z.string(),
  source: SlashCommandSource,
  /** With `withMenus`: what the command does when run; apps treat an unknown value as `output`. */
  opens: z.enum(["turn", "output", "menu", "ends", "replaces"]).optional(),
  /** With `withMenus`: the phone has its own picker for it. */
  phone: z.enum(["model", "effort", "resume"]).optional(),
});
export type SlashCommand = z.infer<typeof SlashCommand>;

/**
 * Where a typed message to the session goes: a "terminal" it is typed into (tmux, iTerm, pty, WezTerm, kitty ...),
 * the desktop "app" or an editor extension (Accessibility), the helper's own Claude Code ("helper"), a new one
 * started with `session.resume` ("resume"), or the "inbox" (arrives as a labelled note). Absent: no way to send.
 */
export const CommandRoute = z.enum(["terminal", "app", "helper", "resume", "inbox"]);
export type CommandRoute = z.infer<typeof CommandRoute>;

/** `session.commands`'s result: `run` is false when a typed `/name` would only arrive as a note (or can't be sent). */
export const SessionCommands = z.object({
  commands: z.array(SlashCommand),
  run: z.boolean(),
  route: CommandRoute.optional(),
});
export type SessionCommands = z.infer<typeof SessionCommands>;

export const DialogResult = z.object({ ok: z.literal(true) });
export type DialogResult = z.infer<typeof DialogResult>;

/** `session.makeBackground` typed the command; the session's route changes when Claude Code reports the new one. */
export const MakeBackgroundResult = z.object({ via: z.string() });
export type MakeBackgroundResult = z.infer<typeof MakeBackgroundResult>;

/** `session.end` ended the chat: "exit" (typed `/exit`), "signal" (its process was asked to quit), "stop" (a background session, through Claude Code) or "ended" (the helper marked it ended). */
export const EndResult = z.object({ via: z.enum(["exit", "signal", "stop", "ended"]) });
export type EndResult = z.infer<typeof EndResult>;

/**
 * What `session.stopBackground` did: "stopped", "finished" (it had ended already), "unreachable" (nothing was
 * pressed) or "held" (it will be done when Claude Code is free; the task's `stopping` and `stopError` say how it goes).
 */
export const BackgroundStopResult = z.object({
  outcome: z.enum(["stopped", "finished", "unreachable", "held"]),
  /** One plain sentence for the phone to show. */
  message: z.string(),
});
export type BackgroundStopResult = z.infer<typeof BackgroundStopResult>;

/**
 * What `session.backgroundOutput` found: a running shell's latest lines in `output`, or what an agent or workflow
 * reported when it finished in `result`. Both are redacted and without control codes; both absent when there is
 * nothing to show yet.
 */
export const BackgroundOutput = z.object({
  /** A shell's last lines (TURN_STEP_OUTPUT_LINES at most, its end kept). */
  output: z.string().max(TURN_STEP_OUTPUT_UNITS).optional(),
  /** Lines before `output` were left out. Sent only when true. */
  outputCut: z.boolean().optional(),
  /** An agent's or workflow's final report (the start kept, like a step's `result`). */
  result: ioText.optional(),
  /** `result` goes on beyond what is shown. Sent only when true. */
  resultCut: z.boolean().optional(),
});
export type BackgroundOutput = z.infer<typeof BackgroundOutput>;

/** One piece of an acked message: `msgId` rises by one per message, `index` counts its pieces from 0. */
export const PiecePosition = z.object({
  msgId: z.number().int().nonnegative(),
  index: z.number().int().nonnegative(),
});
export type PiecePosition = z.infer<typeof PiecePosition>;

/** The receiver's message after each piece it takes in order: everything up to this piece has arrived. */
export const PieceAck = PiecePosition.extend({ type: z.literal("ack") });
export type PieceAck = z.infer<typeof PieceAck>;

/**
 * The result of `hello`. A helper that says `phonePieces` in its capabilities takes the phone's messages as acked
 * pieces, answers each with a `PieceAck`, and puts the last piece it holds in order in `received` (absent: nothing).
 */
export const HelloResult = z.object({
  ok: z.literal(true),
  host: HostInfo.optional(),
  received: PiecePosition.optional(),
});
export type HelloResult = z.infer<typeof HelloResult>;

/** What a phone says in `hello`; unknown fields are ignored. */
export const HelloParams = z.object({
  token: z.string().optional(),
  /** The phone reassembles pieces. */
  pieces: z.boolean().optional(),
  /** The phone knows queued reason `dialog`, `Prompt.dialog`, `Session.atMac` and `session.dialog`. */
  dialogs: z.boolean().optional(),
  /** The phone acknowledges pieces (`PieceAck`): the helper keeps a message until it is acked and sends it again after a reconnect. */
  acks: z.boolean().optional(),
  /** With `acks`: the last piece this phone holds in order, so the helper continues after it. Absent: nothing yet. */
  received: PiecePosition.optional(),
  /** What this phone does beyond the base protocol; names as in `HostInfo.capabilities`. A helper ignores a name it doesn't know. */
  capabilities: z.array(z.string().max(50)).max(50).optional(),
});
export type HelloParams = z.infer<typeof HelloParams>;

export const PresenceMode = z.enum(["auto", "here", "away"]);
export type PresenceMode = z.infer<typeof PresenceMode>;

export const Presence = z.object({
  mode: PresenceMode,
  present: z.boolean(),
  idleSeconds: z.number(),
  locked: z.boolean(),
});
export type Presence = z.infer<typeof Presence>;

// Events (server -> client). Every event carries a monotonic `seq` so clients can resume with `sync`.

export const EventBody = z.discriminatedUnion("type", [
  z.object({ type: z.literal("session.upsert"), session: Session, rev: Rev.optional() }),
  z.object({ type: z.literal("session.removed"), sessionId: z.string(), rev: Rev.optional() }),
  /** The session's whole background list, when it changes (an empty list: nothing runs). Never pushed. */
  z.object({
    type: z.literal("session.background"),
    sessionId: z.string(),
    tasks: z.array(BackgroundTask),
    /** As in `Session.stoppedTasks`. */
    stoppedTasks: z.array(z.string()).optional(),
    rev: Rev.optional(),
  }),
  z.object({ type: z.literal("turn.done"), turn: Turn, rev: Rev.optional() }),
  /** A turn began (a prompt typed on the Mac or sent from the phone): its prompt shows before the answer. */
  z.object({
    type: z.literal("turn.started"),
    turnId: z.string(),
    sessionId: z.string(),
    prompt: z.string(),
    startedAt: z.number(),
    /** Attachments whose paths are in `prompt`, as in `Turn.attachments`; absent when none. */
    attachments: z.array(AttachmentRef).optional(),
    /** The `sendId` of the phone message that started it, when it came from the phone and the helper knows; absent otherwise. */
    sendId: z.string().optional(),
    /** As in `Turn.sendIds`; `sendId` stays for older phones. */
    sendIds: SendIds.optional(),
    /** As in `LiveTurn.rev`. */
    rev: Rev.optional(),
    /** As in `Turn.agentStop`. */
    agentStop: TurnAgentStop.optional(),
  }),
  /** What Claude is doing now in a running turn (live form). At most one a second per session; never pushed. */
  z.object({
    type: z.literal("turn.step"),
    sessionId: z.string(),
    turnId: z.string(),
    step: TurnStep,
    rev: Rev.optional(),
  }),
  /** Something Claude wrote between tool calls in a running turn, once per message, in order; never pushed. */
  /** An action or thinking line of a running turn, as the transcript shows it (turn-timeline); again when it failed. */
  z.object({
    type: z.literal("turn.action"),
    sessionId: z.string(),
    turnId: z.string(),
    step: TurnStep,
    rev: Rev.optional(),
  }),
  z.object({
    type: z.literal("turn.message"),
    sessionId: z.string(),
    turnId: z.string(),
    message: TurnMessage,
    rev: Rev.optional(),
  }),
  z.object({ type: z.literal("prompt.opened"), prompt: Prompt }),
  z.object({
    type: z.literal("prompt.closed"),
    promptId: z.string(),
    resolvedBy: ResolvedBy,
    outcome: z.string().nullable().optional(),
  }),
  z.object({ type: z.literal("presence.changed"), presence: Presence }),
  /** Why replies queued in a session wait (`locked`, `typing`, `draft`); null once nothing waits. Never pushed. */
  z.object({
    type: z.literal("reply.waiting"),
    sessionId: z.string(),
    reason: z.enum(["locked", "typing", "draft", "dialog"]).nullable(),
    rev: Rev.optional(),
  }),
  /** A reply held at the Mac is `waiting`, then `delivered` or `expired`; `stop` marks the phone's Stop. Never pushed. */
  z.object({
    type: z.literal("reply.held"),
    sessionId: z.string(),
    state: z.enum(["waiting", "delivered", "expired"]),
    stop: z.literal(true).optional(),
    /** The `sendId` of the message it is about, when the phone gave one; older helpers leave it out. */
    sendId: z.string().optional(),
    rev: Rev.optional(),
  }),
  /** A message that never ran: blocked by a UserPromptSubmit hook (`text` is its reason) or lost with its session. A dialog is no outcome: the message waits, reason `dialog`. Apps ignore an unknown `outcome`. A `lost` outcome is pushed like an error notice. */
  z.object({
    type: z.literal("reply.outcome"),
    sessionId: z.string(),
    sendId: z.string(),
    outcome: z.enum(["blocked", "lost"]),
    text: z.string(),
    rev: Rev.optional(),
  }),
  /**
   * Where a phone message stands, from `accepted` to `ended`, or `dropped` or `failed` with a `reason`. Apps ignore a
   * `state` they don't know. Never pushed.
   */
  z.object({
    type: z.literal("message.state"),
    sessionId: z.string(),
    sendId: z.string(),
    state: z.enum(MESSAGE_STATES),
    turnId: z.string().optional(),
    reason: z.string().optional(),
    rev: Rev.optional(),
  }),
  z.object({
    type: z.literal("session.notice"),
    sessionId: z.string(),
    level: z.enum(["info", "attention", "error"]),
    text: z.string(),
    rev: Rev.optional(),
  }),
  /**
   * Where a `helper.update` stands, sent to every phone: `started` (Homebrew is upgrading), `done` (upgraded; the
   * helper restarts when nothing is open, so the phone reconnects), `failed` (`message` says so in plain words, and
   * `sessionId` is the chat that now fixes it on the computer, when one could be started).
   */
  z.object({
    type: z.literal("helper.update"),
    state: z.enum(["started", "done", "failed"]),
    /** The release being installed, when known. */
    version: z.string().optional(),
    sessionId: z.string().optional(),
    message: z.string().optional(),
  }),
]);
export type EventBody = z.infer<typeof EventBody>;

export const RelayEvent = z.object({ seq: z.number(), ts: z.number() }).and(EventBody);
export type RelayEvent = { seq: number; ts: number } & EventBody;

/** A session name as a phone sends it; one that shows nothing becomes null. */
const SessionNameInput = z
  .string()
  .trim()
  .max(SESSION_NAME_MAX_UNITS)
  .refine((n) => !LINE_BREAK.test(n), "one line only")
  .refine((n) => sessionNameLength(n) <= SESSION_NAME_MAX, `at most ${SESSION_NAME_MAX} characters`)
  // Nothing visible: the same as clearing it.
  .transform((n) => (INVISIBLE.test(n) ? null : n));

// RPC (client -> server). WebSocket: {id, method, params} -> {id, result} | {id, error}; HTTPS: POST /rpc.

export const RpcSchemas = {
  sync: z.object({ sinceSeq: z.number().int().nonnegative().default(0) }),
  "sessions.list": z.object({ includeEnded: z.boolean().default(false) }),
  /** The folders past sessions ran in, most recent first, without ones that no longer exist. Older helpers: "unknown method". */
  "sessions.directories": z.object({}),
  /**
   * Starts a background session in a `sessions.directories` folder. With `text` it is the first message; without,
   * the session starts empty (HostInfo.canStartEmpty). `name` is the phone's name for it, as `session.rename` sets.
   * Result: SessionStarted.
   */
  "session.start": z.object({
    directory: z.string().min(1).max(4096),
    text: z.string().max(20_000).optional(),
    name: SessionNameInput.nullable().optional(),
    /** As in `session.send`. */
    cmdId: CmdId.optional(),
  }),
  /**
   * The past chats in the folder of `sessionId`'s session, newest first, for `/resume`. `query` keeps those whose
   * title or first message holds the text. Pages by `offset`. Result: ChatList. Older helpers: "unknown method".
   */
  "session.chats": z.object({
    sessionId: z.string(),
    query: z.string().max(200).optional(),
    offset: z.number().int().nonnegative().default(0),
    limit: z.number().int().min(1).max(50).default(20),
  }),
  /**
   * Continues the past chat `chatId` of `sessionId`'s folder as `claude --resume` does, in a terminal the helper types
   * into. A chat that is open already is not started again. Result: ChatOpened.
   */
  "session.openChat": z.object({
    sessionId: z.string(),
    chatId: z.string().max(100),
    /** As in `session.send`. */
    cmdId: CmdId.optional(),
  }),
  /** Continues a session with no live process (`claude --resume`); `conflict` if one runs. Result: SessionResumed. */
  "session.resume": z.object({
    sessionId: z.string(),
    text: z.string().min(1).max(20_000),
    /** Like `session.send`'s: `session.delivered` and a repeated `session.send` with it know this message, also while Claude Code is still starting. */
    sendId: z.string().min(1).max(SEND_ID_MAX).optional(),
    /** As in `session.send`. */
    cmdId: CmdId.optional(),
  }),
  /** A session's finished turns, newest first; `before` pages back by the time the phone's oldest turn started. */
  "session.turns": z.object({
    sessionId: z.string(),
    limit: z.number().int().min(1).max(100).default(20),
    before: z.number().nonnegative().optional(),
    /** Ask for `{turns, live}`: the running turn (as `session.live` answers) comes with the page. Without it the result is the array. */
    withLive: z.boolean().optional(),
  }),
  /** Types a message, then its `attachments` as paths; a repeated `sendId` returns the first result with `repeat: true`. Result: SendResult. */
  "session.send": z.object({
    sessionId: z.string(),
    text: z.string().max(20_000).default(""),
    attachments: z.array(z.string()).max(100).optional(),
    sendId: z.string().min(1).max(SEND_ID_MAX).optional(),
    /** Names this command for `resume`; for a send, the same as `sendId`. */
    cmdId: CmdId.optional(),
  }),
  /** Whether the message with this `sendId` reached the helper, asked before the phone says "Couldn't send". Result: DeliveryCheck. */
  "session.delivered": z.object({
    sessionId: z.string(),
    sendId: z.string().min(1).max(SEND_ID_MAX),
  }),
  /** Starts an upload (`sha256` is the hex digest); refused for an unknown or ended session, a file over ATTACHMENT_MAX_BYTES, or an unsafe name. */
  "attachment.begin": z.object({
    sessionId: z.string(),
    name: z.string().max(1000),
    mime: z.string().max(255).optional(),
    size: z.number().int().nonnegative(),
    sha256: z.string().regex(/^[0-9a-fA-F]{64}$/),
  }),
  /** One base64 chunk of ATTACHMENT_CHUNK_BYTES bytes; sending it again is harmless. Result: AttachmentChunkAck. */
  "attachment.chunk": z.object({
    id: z.string(),
    index: z.number().int().nonnegative(),
    data: z.string().max(Math.ceil(ATTACHMENT_CHUNK_BYTES / 3) * 4 + 4),
  }),
  /**
   * The whole file of an upload as one base64 message, for a helper that says `attachmentBody`. The phone sends it as
   * acked pieces, so it resumes across reconnects, and calls `attachment.end` once the last piece is acked; the reply
   * is not relied on. Replaces `attachment.chunk` for files up to ATTACHMENT_BODY_MAX_BYTES.
   */
  "attachment.body": z.object({
    id: z.string(),
    data: z.string().max(Math.ceil(ATTACHMENT_BODY_MAX_BYTES / 3) * 4 + 4),
  }),
  /** Finishes an upload: checks size and hash, saves the file (0600) under ~/.relay/attachments/<session>/. Result: AttachmentRef. */
  "attachment.end": z.object({ id: z.string() }),
  /** Removes an attachment before it is sent: an unfinished upload is dropped, a saved file deleted. Result: AttachmentDiscarded. */
  "attachment.discard": z.object({ id: z.string() }),
  /** Fetches a saved attachment: chunk `index` of it, or a small JPEG for an image with `thumbnail`. AttachmentData. */
  "attachment.get": z.object({
    id: z.string(),
    index: z.number().int().nonnegative().default(0),
    thumbnail: z.boolean().default(false),
  }),
  /** A name of the phone's own for the session; null or empty clears it. Only in Relay, never in Claude Code. */
  "session.rename": z.object({
    sessionId: z.string(),
    name: SessionNameInput.nullable(),
    /** As in `session.send`. */
    cmdId: CmdId.optional(),
  }),
  /** The slash commands and skills the session can run, without ones that open a terminal dialog. Result: SessionCommands. */
  "session.commands": z.object({ sessionId: z.string(), withMenus: z.boolean().optional() }),
  /** Closes a terminal dialog that waits at the computer (`Session.atMac`). Result: DialogResult. Errors: conflict, unavailable, not_found. */
  "session.dialog": z.object({
    sessionId: z.string(),
    dialogId: z.string(),
    action: z.literal("close"),
    /** As in `session.send`. */
    cmdId: CmdId.optional(),
  }),
  /** Pin the session to the top of the Sessions list, or unpin it. Pinning a pinned session keeps its time. */
  "session.pin": z.object({
    sessionId: z.string(),
    pinned: z.boolean(),
    /** As in `session.send`. */
    cmdId: CmdId.optional(),
  }),
  /** Stops Claude's current turn, as Esc does. Result: InterruptResult. Errors: not_found, conflict (nothing running, or `turnId` is not the running turn), unavailable. */
  "session.interrupt": z.object({
    sessionId: z.string(),
    /** The turn the Stop was pressed on. When another turn runs (or none), nothing is pressed and the call is a conflict. */
    turnId: z.string().optional(),
    /** As in `session.send`. */
    cmdId: CmdId.optional(),
  }),
  /** Presses one key in the session's terminal. Only `relay key` at the Mac may call it; a phone gets unauthorized. Result: KeyResult. Errors: not_found, unauthorized, unavailable. */
  "session.key": z.object({
    sessionId: z.string(),
    key: z.enum(KEY_NAMES),
  }),
  /** Ends a chat: types `/exit` into an interactive session (asking its process to quit when that doesn't work), or stops a background session through `claude stop`. The chat moves to Finished on every phone. Result: EndResult. Errors: not_found (no such chat), unavailable (the session wouldn't end). Ending an ended chat succeeds. */
  "session.end": z.object({
    sessionId: z.string(),
    /** As in `session.send`. */
    cmdId: CmdId.optional(),
  }),
  /** Types `/background` into a session whose route is limited (a tmux, WezTerm or kitty pane), so Claude Code continues it as a background session Relay can attach to. Result: MakeBackgroundResult. Errors: not_found, conflict (the route isn't limited, or a turn is running), unavailable. */
  "session.makeBackground": z.object({
    sessionId: z.string(),
    /** As in `session.send`. */
    cmdId: CmdId.optional(),
  }),
  /** Stops one background shell from `Session.background` through Claude Code's `/tasks` list at the computer. Result: BackgroundStopResult. Errors: not_found (no such session). */
  "session.stopBackground": z.object({
    sessionId: z.string(),
    taskId: z.string(),
    /** As in `session.send`. */
    cmdId: CmdId.optional(),
  }),
  /** A background shell's latest output (it keeps changing: ask again) or a finished agent's report, by task id. Result: BackgroundOutput. Errors: not_found (no such session). */
  "session.backgroundOutput": z.object({ sessionId: z.string(), taskId: z.string() }),
  /** Switches the model or effort (exactly one) by typing `/model` or `/effort` into an idle, empty prompt; while Claude works the pick waits (a later one replaces it) and is typed once idle, before queued messages. Result: ModelResult. */
  "session.model": z
    .object({
      sessionId: z.string(),
      model: ModelAlias.optional(),
      effort: EffortLevel.optional(),
      /** As in `session.send`; a helper takes it here when it says `pickIds`. */
      cmdId: CmdId.optional(),
    })
    .refine(
      (p) => (p.model === undefined) !== (p.effort === undefined),
      "give a model or an effort, not both",
    ),
  /** Presses Shift+Tab in the session's terminal until Claude Code shows `mode`, and gives up after a full turn of the cycle. Result: PermissionModeResult. Errors: not_found, unavailable (this session can't be switched, or the mode never came). */
  "session.permissionMode": z.object({
    sessionId: z.string(),
    mode: PermissionModeName,
    /** The phone shows a held switch: with a question in the way the helper keeps it instead of refusing. */
    wait: z.boolean().optional(),
    /** As in `session.model`. */
    cmdId: CmdId.optional(),
  }),
  "prompt.answer": z.object({
    promptId: z.string(),
    answer: Answer,
    /** As in `session.send`. */
    cmdId: CmdId.optional(),
  }),
  "prompts.open": z.object({}),
  /** Recently settled prompts, newest first: the Inbox history. */
  "prompts.recent": z.object({ limit: z.number().int().min(1).max(200).default(50) }),
  /** A turn's full text. A phone that said `pieces: true` in `hello` gets all of it from `offset` (UTF-16 units, default 0); any other gets pieces under the relay's frame limit, with the result's `more` / `nextOffset`. */
  "turn.full": z.object({ turnId: z.string(), offset: z.number().int().nonnegative().default(0) }),
  /** A step's whole result, for a result the helper cut (`resultCut`): redacted, at most STEP_RESULT_UNITS characters. Result: StepResult. Errors: not_found (no such session, or no finished step with that id in its conversation). */
  "step.result": z.object({ sessionId: z.string(), stepId: z.string().min(1).max(200) }),
  /** Liveness check; any reply proves the computer is there, an "unknown method" error from an older helper too. */
  ping: z.object({}),
  "presence.get": z.object({}),
  "presence.set": z.object({
    mode: PresenceMode,
    /** As in `session.send`. */
    cmdId: CmdId.optional(),
  }),
  /** The device's push token: iOS sends an APNs token (`environment` "sandbox" for debug builds), Android `platform: "fcm"`. */
  "device.registerPush": z.union([
    z.object({
      platform: z.literal("apns").default("apns"),
      token: z.string().regex(/^[0-9a-f]{64,200}$/i),
      environment: z.enum(["sandbox", "production"]),
    }),
    z.object({
      platform: z.literal("fcm"),
      token: z.string().regex(/^[A-Za-z0-9:_-]{20,4096}$/),
      environment: z.enum(["sandbox", "production"]).default("production"),
    }),
  ]),
  "push.test": z.object({ title: z.string().max(100).optional(), body: z.string().max(500).optional() }),
  /** The calling phone's notification key (phones paired before keys existed fetch it once). */
  "push.key": z.object({}),
  /** The turn a session is working on right now, if any: {turnId, prompt, startedAt, step?} or null. */
  "session.live": z.object({ sessionId: z.string() }),
  /**
   * After a reconnect: the events after `eventCursor` and where each command in `pendingCmdIds` stands. Only helpers
   * that say `resume` in their capabilities. Result: ResumeResult.
   */
  resume: z.object({
    eventCursor: z.number().int().nonnegative(),
    pendingCmdIds: z.array(CmdId).max(200),
  }),
  /**
   * Upgrades the helper through Homebrew (`brew upgrade netchuu/tap/relay`). The reply comes at once with
   * HelperUpdateStarted; progress follows as `helper.update` events. Errors: `unavailable` when this isn't a
   * Homebrew install (HostInfo.canUpdate is false), `conflict` while a prompt is open, a session is working, or an
   * update is already running. Older helpers: "unknown method".
   */
  "helper.update": z.object({
    /** As in `session.send`. */
    cmdId: CmdId.optional(),
  }),
  /** Revokes the calling device (the phone's "Unpair"): its token stops working and it gets no more pushes. */
  "device.unpair": z.object({
    /** As in `session.send`. */
    cmdId: CmdId.optional(),
  }),
} as const;
export type RpcMethod = keyof typeof RpcSchemas;

/** `helper.update`'s result: the update has begun. */
export const HelperUpdateStarted = z.object({ state: z.literal("started") });
export type HelperUpdateStarted = z.infer<typeof HelperUpdateStarted>;

/** The relay closes a stream's link on a frame over this many bytes (cloud/src/index.ts MAX_FRAME). */
export const RELAY_FRAME_BYTES = 256 * 1024;
/** What one RPC result's data may take, so the reply (envelope, encryption, stream id) stays under the frame limit. */
export const REPLY_DATA_BYTES = 192 * 1024;

/** `turn.full`'s result; `more` and `nextOffset` are absent on the last piece. */
export const TurnFullResult = z.object({
  text: z.string(),
  more: z.boolean().optional(),
  nextOffset: z.number().int().optional(),
});
export type TurnFullResult = z.infer<typeof TurnFullResult>;

/** The most characters (UTF-16 units) `step.result` sends: a reply must fit one relay frame. */
export const STEP_RESULT_UNITS = 60_000;

/** `step.result`'s result. `truncated` is set when the result went beyond STEP_RESULT_UNITS; `note` then says so in words, and `total` is its full length. */
export const StepResult = z.object({
  text: z.string(),
  truncated: z.boolean().optional(),
  total: z.number().int().optional(),
  note: z.string().optional(),
});
export type StepResult = z.infer<typeof StepResult>;

/** Where one command stands: the result it had, once it ended. */
export const CommandStatus = z.object({
  cmdId: CmdId,
  state: z.enum(["pending", "done", "failed", "unknown"]),
  result: z.unknown().optional(),
});
export type CommandStatus = z.infer<typeof CommandStatus>;

/** `resume`'s result; `snapshot`, `events`, `latestSeq`, `more` and `eventLogId` are as in `sync`. */
export const ResumeResult = z.object({
  snapshot: z.object({ sessions: z.array(Session), prompts: z.array(Prompt), presence: Presence }).optional(),
  events: z.array(RelayEvent),
  latestSeq: z.number(),
  more: z.boolean().optional(),
  eventLogId: z.string().optional(),
  commands: z.array(CommandStatus),
});
export type ResumeResult = z.infer<typeof ResumeResult>;

/** `sync`'s result; with `more` true, `latestSeq` is the last event sent and the phone syncs again from there. */
export const SyncResult = z.object({
  snapshot: z.object({ sessions: z.array(Session), prompts: z.array(Prompt), presence: Presence }).optional(),
  events: z.array(RelayEvent),
  latestSeq: z.number(),
  more: z.boolean().optional(),
  /** Names this helper's event log. A phone that knew another one starts over: its seq numbers don't match. */
  eventLogId: z.string().optional(),
});
export type SyncResult = z.infer<typeof SyncResult>;

export const RpcRequest = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.unknown().optional(),
});
export type RpcRequest = z.infer<typeof RpcRequest>;

export interface RpcError {
  code: "bad_request" | "not_found" | "conflict" | "unauthorized" | "internal" | "unavailable";
  message: string;
  /** Only true: on a failed `session.send`, no live process exists but the conversation is on disk, so `session.resume` can continue it. */
  canResume?: true;
}

/** QR payload shown by `relay pair`: v1 = direct (Tailscale), v2 = through the Cloudflare relay. */
export const PairingPayload = z.discriminatedUnion("v", [
  z.object({
    v: z.literal(1),
    /** Base URL of the daemon as seen from the phone, e.g. https://mac.tailnet.ts.net */
    url: z.string(),
    code: z.string(),
  }),
  z.object({
    v: z.literal(2),
    /** wss:// URL of the Cloudflare relay */
    relay: z.string(),
    /** Room id: b64url(sha256(Mac's Ed25519 key))[0..22] */
    mac: z.string(),
    /** The Mac's static X25519 public key (b64url), anchors the end-to-end encryption */
    key: z.string(),
    code: z.string(),
  }),
]);
export type PairingPayload = z.infer<typeof PairingPayload>;

// The iOS app's notices file, served at /v1/app/ios.json. The app reads it leniently: an unknown field is ignored,
// and a schema number it doesn't know shows nothing. New fields are optional.

export const APP_NOTICE_LANGUAGES = ["en", "de", "es", "fr", "ja", "ko", "pt", "ru", "zh-Hans"] as const;

/** A text in the app's languages; the app falls back to `en`. */
export const AppNoticeText = z
  .object({
    en: z.string().min(1).max(400),
    de: z.string().min(1).max(400).optional(),
    es: z.string().min(1).max(400).optional(),
    fr: z.string().min(1).max(400).optional(),
    ja: z.string().min(1).max(400).optional(),
    ko: z.string().min(1).max(400).optional(),
    pt: z.string().min(1).max(400).optional(),
    ru: z.string().min(1).max(400).optional(),
    "zh-Hans": z.string().min(1).max(400).optional(),
  })
  .strict();
export type AppNoticeText = z.infer<typeof AppNoticeText>;

const AppVersion = z.string().regex(/^\d+(\.\d+){0,2}$/);

/** Compares dotted versions as numbers ("1.10" is above "1.9"). */
function compareAppVersions(a: string, b: string): number {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** What a button does, from a fixed list: the file changes words and picks among these, it adds no feature. */
export const AppNoticeAction = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("appStore"), label: AppNoticeText }).strict(),
  /** A page on Relay's own host: a path only, so the file can't name another site. */
  z
    .object({
      kind: z.literal("page"),
      label: AppNoticeText,
      path: z.string().regex(/^\/[A-Za-z0-9_\-/]*$/),
    })
    .strict(),
  z.object({ kind: z.literal("settings"), label: AppNoticeText }).strict(),
  z.object({ kind: z.literal("notificationSettings"), label: AppNoticeText }).strict(),
  z.object({ kind: z.literal("updateHelper"), label: AppNoticeText }).strict(),
]);
export type AppNoticeAction = z.infer<typeof AppNoticeAction>;

export const AppNotice = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    title: AppNoticeText,
    text: AppNoticeText,
    action: AppNoticeAction.optional(),
    /** Shown from this app version up to and including `maxVersion`. */
    minVersion: AppVersion.optional(),
    maxVersion: AppVersion.optional(),
    start: z.iso.datetime().optional(),
    end: z.iso.datetime().optional(),
  })
  .strict();
export type AppNotice = z.infer<typeof AppNotice>;

export const AppNoticesFile = z
  .object({
    schema: z.literal(1),
    latest: z
      .object({
        version: AppVersion,
        /** False until the version can be downloaded: the app shows no update card for it. */
        inStore: z.boolean(),
        /** The app's number in the App Store; the app builds the page address from it. */
        appStoreId: z
          .string()
          .regex(/^\d{6,12}$/)
          .optional(),
        lines: z.array(AppNoticeText).max(3),
      })
      .strict(),
    /** Below this version the app shows only "Update Relay to continue". */
    minimum: AppVersion.nullable(),
    remindAfterDays: z.number().int().min(1).max(90),
    notices: z.array(AppNotice).max(10),
    /** Local to-dos the app may show; the app decides from its own state whether one is needed. */
    todos: z
      .array(z.enum(["notifications"]))
      .max(5)
      .optional(),
  })
  .strict()
  .superRefine((file, ctx) => {
    if (file.minimum === null) return;
    // A cutoff needs somewhere to go: a downloadable version at or above it, and its store page.
    if (
      !file.latest.inStore ||
      !file.latest.appStoreId ||
      compareAppVersions(file.latest.version, file.minimum) < 0
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["minimum"],
        message: "minimum needs latest to be inStore, with an appStoreId, at or above it",
      });
    }
  });
export type AppNoticesFile = z.infer<typeof AppNoticesFile>;
