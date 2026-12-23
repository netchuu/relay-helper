/** Writes protocol/fixtures/*.json, one validated example of every daemon message, which the Swift tests decode; `bun protocol/fixtures.ts`. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { transcriptTurns } from "../mac/src/daemon/transcript.ts";
import {
  Answer,
  AppNoticesFile,
  ATTACHMENT_CHUNK_BYTES,
  AttachmentChunkAck,
  AttachmentData,
  AttachmentDiscarded,
  AttachmentRef,
  AttachmentUpload,
  BackgroundOutput,
  BackgroundStopResult,
  BackgroundTask,
  ChatList,
  ChatOpened,
  CommandStatus,
  DeliveryCheck,
  DialogResult,
  EndResult,
  HelloParams,
  HelperUpdateStarted,
  HostInfo,
  InterruptResult,
  MakeBackgroundResult,
  ModelResult,
  PermissionModeResult,
  Presence,
  Prompt,
  RelayEvent,
  ResumeResult,
  RpcSchemas,
  SendResult,
  Session,
  SessionCommands,
  SessionDirectory,
  SessionResumed,
  SessionStarted,
  StepResult,
  Turn,
  TurnFullResult,
  TurnMessage,
  TurnStep,
  TurnsWithLive,
  Usage,
} from "./index.ts";

const now = 1793620000000;

const session = Session.parse({
  id: "4375b77a-1111-2222-3333-444455556666",
  name: "web-shop",
  cwd: "/Users/me/Projects/web-shop",
  project: "web-shop",
  branch: "fix/cart-total",
  kind: "interactive",
  status: "waiting",
  title: "The cart total is off by a cent sometimes",
  terminal: "iTerm.app",
  canReceive: true,
  // In iTerm2, so replies are typed in.
  replyRoute: "typed",
  startedAt: now - 600_000,
  updatedAt: now,
  lastSummary: "Fixed the rounding. Totals are now summed in cents.",
});

const sessionMinimal = Session.parse({
  id: "s-min",
  name: null,
  cwd: "/tmp",
  project: "tmp",
  branch: null,
  kind: "unknown",
  status: "idle",
  title: null,
  terminal: null,
  canReceive: false,
  startedAt: now,
  updatedAt: now,
  lastSummary: null,
});

const turn = Turn.parse({
  id: "t_abc",
  sessionId: session.id,
  prompt: "Fix the cart total",
  summary: "Fixed the rounding. …",
  fullLength: 1840,
  truncated: true,
  stats: { durationMs: 241_000, toolCalls: 14, filesEdited: ["/src/cart.ts", "/src/money.ts"] },
  failed: false,
  startedAt: now - 241_000,
  endedAt: now,
});

const question = Prompt.parse({
  id: "p_question",
  sessionId: session.id,
  kind: "question",
  payload: {
    kind: "question",
    questions: [
      {
        question: "Which storage should the health sync use?",
        header: "Storage",
        options: [{ label: "SwiftData", description: "Native" }, { label: "SQLite" }],
        multiSelect: false,
      },
      { question: "Which data?", options: [{ label: "Steps" }, { label: "Sleep" }], multiSelect: true },
    ],
  },
  status: "open",
  resolvedBy: null,
  createdAt: now,
  resolvedAt: null,
});

const plan = Prompt.parse({
  id: "p_plan",
  sessionId: session.id,
  kind: "plan",
  payload: { kind: "plan", plan: "## Add Stripe checkout\n1. Route\n2. Webhook", planFilePath: null },
  status: "open",
  resolvedBy: null,
  createdAt: now,
  resolvedAt: null,
});

// A plan the session may start with bypass permissions or auto mode (`approvalModes`); answers carry the matching action.
const planApproval = {
  prompt: Prompt.parse({
    ...plan,
    id: "p_plan_modes",
    payload: { ...plan.payload, approvalModes: ["bypassPermissions", "auto"] },
  }),
  plain: plan,
  bypass: Answer.parse({ kind: "plan", action: "approve_bypass_permissions" }),
  auto: Answer.parse({ kind: "plan", action: "approve_auto" }),
};

const permission = Prompt.parse({
  id: "p_perm",
  sessionId: session.id,
  kind: "permission",
  payload: {
    kind: "permission",
    toolName: "Bash",
    summary: "npm run migrate -- --env staging",
    description: "Run the staging migration",
    detail: '{\n  "command": "npm run migrate"\n}',
    canAlwaysAllow: true,
  },
  status: "closed",
  resolvedBy: "phone",
  createdAt: now,
  resolvedAt: now + 5000,
  outcome: "Allowed",
});

const presence = Presence.parse({ mode: "auto", present: false, idleSeconds: 340, locked: true });

const events = z.array(RelayEvent).parse([
  { seq: 1, ts: now, type: "session.upsert", session },
  { seq: 2, ts: now, type: "session.upsert", session: sessionMinimal },
  { seq: 3, ts: now, type: "prompt.opened", prompt: question },
  { seq: 4, ts: now, type: "prompt.opened", prompt: plan },
  { seq: 5, ts: now, type: "prompt.opened", prompt: permission },
  {
    seq: 6,
    ts: now,
    type: "prompt.closed",
    promptId: "p_question",
    resolvedBy: "mac",
    outcome: "Answered on the Mac",
  },
  { seq: 7, ts: now, type: "turn.done", turn },
  { seq: 8, ts: now, type: "presence.changed", presence },
  { seq: 9, ts: now, type: "session.notice", sessionId: session.id, level: "error", text: "rate_limit: 429" },
  { seq: 10, ts: now, type: "session.removed", sessionId: "s-min" },
]);

// turn.full in pieces: a request with an offset, a middle piece (more + nextOffset), the last piece (neither).
const turnFull = {
  paramsFirst: RpcSchemas["turn.full"].parse({ turnId: turn.id }),
  params: RpcSchemas["turn.full"].parse({ turnId: turn.id, offset: 1000 }),
  middle: TurnFullResult.parse({ text: "The first part of a long reply, ", more: true, nextOffset: 1000 }),
  last: TurnFullResult.parse({ text: "and its end." }),
};

// step.result: the whole result of a step whose `result` came cut, and one the helper itself cut.
const stepResult = {
  params: RpcSchemas["step.result"].parse({ sessionId: session.id, stepId: "toolu_mcp" }),
  whole: StepResult.parse({ text: "line 1\nline 2\nthe last line" }),
  truncated: StepResult.parse({
    text: "The start of a very long result.",
    truncated: true,
    total: 250000,
    note: "Only the first 60,000 of 250,000 characters are shown. The rest stays on the computer.",
  }),
};

const sync = {
  snapshot: { sessions: [session, sessionMinimal], prompts: [question, plan], presence },
  events: [],
  latestSeq: 10,
  eventLogId: "3f9a1c07b2d84e65",
  // A replay cut by size says so: latestSeq is the last event sent and the phone asks again from there.
  more: true,
};

// A session renamed from a phone (session.rename's reply): name is the phone's, originalName Claude Code's.
// Also an example of a session whose replies arrive through the inbox, marked as from another session.
const sessionRenamed = Session.parse({
  ...session,
  name: "Cart bug",
  originalName: "web-shop",
  replyRoute: "labelled",
  replyFix: "accessibility",
  rev: 7,
});

// A session pinned to the top of the Sessions list (session.pin's reply).
const sessionPinned = Session.parse({ ...session, pinnedAt: 1_762_250_000_000, rev: 8 });

// A session with what is left of the limits (usage-left): the 5-hour and weekly limits and the context.
const sessionUsage = Session.parse({
  ...session,
  usage: Usage.parse({
    contextLeftPercent: 62,
    fiveHour: { usedPercent: 38, resetsAt: now + 7_200_000 },
    sevenDay: { usedPercent: 71, resetsAt: now + 3 * 86_400_000 },
  }),
});

// An idle session whose Claude Code prompt shows a suggested next message (suggestion).
const sessionSuggestion = Session.parse({
  ...session,
  status: "idle",
  suggestion: "run the tests and fix what fails",
});

// A turn the user stopped from the phone (session.interrupt): what Claude wrote before it stopped.
const turnStopped = Turn.parse({
  id: "t_stop",
  sessionId: session.id,
  prompt: "Rewrite the checkout in Svelte",
  summary: "Starting with the cart page.",
  fullLength: 27,
  truncated: false,
  stats: { durationMs: 38_000, toolCalls: 3, filesEdited: ["/src/cart.svelte"] },
  failed: false,
  startedAt: now - 38_000,
  endedAt: now,
  stopped: true,
});
const interrupted = InterruptResult.parse({ via: "tmux", turnId: "t_stop" });

// WebSocket frames exactly as the daemon sends them.
const frames = [
  { type: "event", event: events[0] },
  { type: "rpc", id: 1, result: sync },
  { type: "rpc", id: 2, result: { ok: true } },
  { type: "rpc", id: 3, error: { code: "conflict", message: "already closed (mac)" } },
  { type: "rpc", id: null, error: { code: "bad_request", message: "invalid JSON-RPC message" } },
  { type: "rpc", id: 4, result: sessionRenamed },
  { type: "rpc", id: 5, result: sessionPinned },
  { type: "rpc", id: 6, result: interrupted },
  { type: "event", event: { seq: 11, ts: now, type: "turn.done", turn: turnStopped } },
];

// turn-steps: in a file of its own, so the counts both apps assert on events.json don't change.
const thinking = TurnStep.parse({ kind: "thinking", label: "Thinking", at: now - 30_000 });
const reading = TurnStep.parse({ kind: "read", label: "Reading src/cart.ts", at: now - 20_000 });
// A live command step: the tool and its description come with it, as the finished action will have them.
const liveRun = TurnStep.parse({
  kind: "run",
  label: "Running cat > /tmp/issue.md",
  at: now - 10_000,
  tool: "Bash",
  title: "File the page swipe speed issue",
});
const steps = {
  liveRun,
  events: z.array(RelayEvent).parse([
    { seq: 11, ts: now - 30_000, type: "turn.step", sessionId: session.id, turnId: "t_live", step: thinking },
    { seq: 12, ts: now - 20_000, type: "turn.step", sessionId: session.id, turnId: "t_live", step: reading },
  ]),
  turn: Turn.parse({
    ...turn,
    id: "t_steps",
    steps: [
      { kind: "read", label: "Read src/cart.ts", at: now - 200_000 },
      { kind: "run", label: "Ran bun test", at: now - 120_000, failed: true },
      { kind: "agent", label: "Ran an agent: Check the totals", at: now - 60_000 },
    ],
    stepsMore: 37,
  }),
  session: Session.parse({ ...session, status: "working", step: reading, turnId: "t_live" }),
  live: { turnId: "t_live", prompt: "Fix the cart total", startedAt: now - 30_000, step: reading },
};

// live-messages: in a file of its own too. The live turn's messages, then the same ids in the finished turn.
const looking = TurnMessage.parse({
  id: "9b1c7e2a-0d4f-4c55-8f0e-2b7a61c3d001",
  text: "Let me look at how the cart adds up the **total** first.",
  at: now - 25_000,
});
const found = TurnMessage.parse({
  id: "9b1c7e2a-0d4f-4c55-8f0e-2b7a61c3d002",
  text: "Found it: the discount is applied twice in `src/cart.ts`.\n\nThe second time comes from …",
  at: now - 15_000,
  truncated: true,
});
const messages = {
  events: z.array(RelayEvent).parse([
    {
      seq: 21,
      ts: now - 25_000,
      type: "turn.message",
      sessionId: session.id,
      turnId: "t_live",
      message: looking,
    },
    {
      seq: 22,
      ts: now - 15_000,
      type: "turn.message",
      sessionId: session.id,
      turnId: "t_live",
      message: found,
    },
  ]),
  turn: Turn.parse({ ...turn, id: "t_messages", messages: [looking, found], messagesMore: 3 }),
  live: {
    turnId: "t_live",
    prompt: "Fix the cart total",
    startedAt: now - 30_000,
    messages: [looking, found],
  },
};

// turn-timeline: in a file of its own too. A thinking line and an action (then the same action failed), live, and
// the finished turn with its steps' tool, title and detail and its thinking lines.
const thought = TurnStep.parse({
  kind: "thinking",
  label: "Thought for 4s",
  id: "0f2c1d4e-0000-4000-8000-00000000a001",
  at: now - 26_000,
  durationMs: 4200,
});
const build = TurnStep.parse({
  kind: "run",
  label: "Ran swift build",
  id: "toolu_01TimelineBuild",
  tool: "Bash",
  title: "Update settings/README and rebuild",
  detail: "cd ios && swift build 2>&1 | tail -3\necho done",
  at: now - 22_000,
});
const readCart = TurnStep.parse({
  kind: "read",
  label: "Read src/cart.ts",
  id: "toolu_01TimelineRead",
  tool: "Read",
  detail: "src/cart.ts",
  at: now - 20_000,
});
const timeline = {
  events: z.array(RelayEvent).parse([
    {
      seq: 31,
      ts: now - 26_000,
      type: "turn.action",
      sessionId: session.id,
      turnId: "t_live",
      step: thought,
    },
    { seq: 32, ts: now - 22_000, type: "turn.action", sessionId: session.id, turnId: "t_live", step: build },
    {
      seq: 33,
      ts: now - 18_000,
      type: "turn.action",
      sessionId: session.id,
      turnId: "t_live",
      step: { ...build, failed: true },
    },
  ]),
  turn: Turn.parse({
    ...turn,
    id: "t_timeline",
    steps: [{ ...build, failed: true }, readCart],
    thoughts: [thought],
  }),
  live: {
    turnId: "t_live",
    prompt: "Fix the cart total",
    startedAt: now - 30_000,
    actions: [thought, { ...build, failed: true }],
  },
};

// agent-progress: the same file. An agent's step live (running, count and current step, by the same id), finished
// (count and time, its own steps) and a workflow's (one line per agent). Older phones ignore the new fields.
const agentChildren = [
  { kind: "read", label: "Read lib.ts", at: now - 70_000, id: "toolu_01AgentR1", tool: "Read" },
  { kind: "run", label: "Ran bun test", at: now - 60_000, id: "toolu_01AgentR2", tool: "Bash", failed: true },
  { kind: "read", label: "Read app.ts", at: now - 50_000, id: "toolu_01AgentR3", tool: "Read" },
];
const agentRunning = TurnStep.parse({
  kind: "agent",
  label: "Running an agent: Review PR #30",
  at: now - 80_000,
  id: "toolu_01AgentReview",
  tool: "Agent",
  title: "Review PR #30",
  running: true,
  stepCount: 12,
  current: "Reading lib.ts",
  children: agentChildren,
  childrenMore: 9,
});
const agentDone = TurnStep.parse({
  kind: "agent",
  label: "Ran an agent: Review PR #30",
  at: now - 80_000,
  id: "toolu_01AgentReview",
  tool: "Agent",
  title: "Review PR #30",
  stepCount: 34,
  durationMs: 240_000,
  children: agentChildren,
  childrenMore: 31,
});
const workflowDone = TurnStep.parse({
  kind: "agent",
  label: "Ran the deploy workflow",
  at: now - 90_000,
  id: "toolu_01WorkflowDeploy",
  tool: "Workflow",
  durationMs: 600_000,
  children: [
    { kind: "agent", label: "Build the site", at: now - 85_000, id: "agent-a1", state: "done" },
    { kind: "agent", label: "Run the tests", at: now - 84_000, id: "agent-a2", state: "running" },
    { kind: "agent", label: "Upload the release", at: now - 83_000, id: "agent-a3", state: "failed" },
  ],
});
const agentProgress = {
  events: z.array(RelayEvent).parse([
    {
      seq: 35,
      ts: now - 70_000,
      type: "turn.action",
      sessionId: session.id,
      turnId: "t_agent",
      step: agentRunning,
    },
    {
      seq: 36,
      ts: now - 10_000,
      type: "turn.action",
      sessionId: session.id,
      turnId: "t_agent",
      step: agentDone,
    },
  ]),
  turn: Turn.parse({ ...turn, id: "t_agent", steps: [agentDone, workflowDone] }),
};

// edit-counts: the same file. An edit's lines put in and taken out; a written file has only the lines put in.
const edited = TurnStep.parse({
  kind: "edit",
  label: "Edited src/cart.ts",
  at: now - 16_000,
  id: "toolu_01CountsEdit",
  tool: "Edit",
  detail: "src/cart.ts",
  added: 48,
  removed: 6,
  durationMs: 150,
});
const written = TurnStep.parse({
  kind: "edit",
  label: "Edited src/money.ts",
  at: now - 14_000,
  id: "toolu_01CountsWrite",
  tool: "Write",
  detail: "src/money.ts",
  added: 12,
});
const editCounts = {
  events: z.array(RelayEvent).parse([
    { seq: 37, ts: now - 16_000, type: "turn.action", sessionId: session.id, turnId: "t_edit", step: edited },
    {
      seq: 38,
      ts: now - 14_000,
      type: "turn.action",
      sessionId: session.id,
      turnId: "t_edit",
      step: written,
    },
  ]),
  turn: Turn.parse({ ...turn, id: "t_edit", steps: [edited, written] }),
};

// command-output: the same file. A command's step is sent again with what it printed once it has ended.
const running = TurnStep.parse({
  kind: "run",
  label: "Ran bun test",
  at: now - 12_000,
  id: "toolu_01OutputTests",
  tool: "Bash",
  title: "Run the cart tests",
  detail: "bun test src/cart.test.ts",
});
const ran = TurnStep.parse({
  ...running,
  durationMs: 420,
  exitCode: 0,
  output:
    "src/cart.test.ts:\n(pass) adds an item [0.42ms]\n(pass) totals the cart [0.11ms]\n\n 2 pass\n 0 fail",
});
const ranFailed = TurnStep.parse({
  kind: "run",
  label: "Ran bun run build",
  at: now - 9_000,
  id: "toolu_01OutputBuild",
  tool: "Bash",
  detail: "bun run build",
  failed: true,
  durationMs: 2_300,
  exitCode: 1,
  output: 'src/money.ts:14:3 error: Type "string" is not assignable to type "number".\nFound 1 error.',
  outputCut: true,
});
const commandOutput = {
  events: z.array(RelayEvent).parse([
    {
      seq: 39,
      ts: now - 12_000,
      type: "turn.action",
      sessionId: session.id,
      turnId: "t_output",
      step: running,
    },
    { seq: 40, ts: now - 10_000, type: "turn.action", sessionId: session.id, turnId: "t_output", step: ran },
    {
      seq: 41,
      ts: now - 8_000,
      type: "turn.action",
      sessionId: session.id,
      turnId: "t_output",
      step: ranFailed,
    },
  ]),
  turn: Turn.parse({ ...turn, id: "t_output", steps: [ran, ranFailed] }),
};

// background-work: in a file of its own too. A shell and an agent running, then nothing.
const devServer = BackgroundTask.parse({
  id: "bonwwqtte",
  kind: "shell",
  title: "Start the dev server",
  detail: "npm run dev -- --port 5180",
  startedAt: now - 2_820_000,
});
const helperTests = BackgroundTask.parse({
  id: "a009ac2509eecfda6",
  kind: "agent",
  title: "Test the helper side",
  agentType: "general-purpose",
  prompt: "Run the helper tests and report which ones fail.\nDo not change any file.",
  startedAt: now - 371_000,
  activity: { kind: "run", label: "Running bun test", at: now - 4_000 },
});
const background = {
  events: z.array(RelayEvent).parse([
    {
      seq: 41,
      ts: now - 4_000,
      type: "session.background",
      sessionId: session.id,
      tasks: [devServer, helperTests],
    },
    { seq: 42, ts: now, type: "session.background", sessionId: session.id, tasks: [] },
  ]),
  session: Session.parse({ ...session, status: "idle", background: [devServer, helperTests] }),
  // session.stopBackground: Stop on the dev server. Three outcomes, each with the line the phone shows.
  stopParams: RpcSchemas["session.stopBackground"].parse({ sessionId: session.id, taskId: devServer.id }),
  stopped: BackgroundStopResult.parse({ outcome: "stopped", message: "Stopped." }),
  finished: BackgroundStopResult.parse({ outcome: "finished", message: "It had already finished." }),
  // Claude is busy: the helper keeps the stop and the task says so until it is done or has failed.
  held: BackgroundStopResult.parse({ outcome: "held", message: "Relay will stop it when Claude is free." }),
  stoppingTask: BackgroundTask.parse({ ...devServer, stopping: true }),
  // The held Stop happened: the list no longer has the task, and says it was stopped.
  stoppedList: RelayEvent.parse({
    seq: 43,
    ts: now,
    type: "session.background",
    sessionId: session.id,
    tasks: [helperTests],
    stoppedTasks: [devServer.id],
  }),
  failedTask: BackgroundTask.parse({
    ...devServer,
    stopError: "Claude Code didn't stop it. Stop it at the computer.",
  }),
  unreachable: BackgroundStopResult.parse({
    outcome: "unreachable",
    message: "Relay can't reach Claude Code's terminal. Stop it at the computer.",
  }),
  // An agent is stopped by asking Claude to; the answer waits for Claude's own stop call, or says it didn't come.
  agentUnanswered: BackgroundStopResult.parse({
    outcome: "unreachable",
    message: "Claude hasn't stopped it yet. Look in the chat.",
  }),
  // An older helper doesn't know the method; its host info lacks canStopBackground.
  olderHelper: {
    type: "rpc",
    id: 85,
    error: { code: "bad_request", message: "unknown method session.stopBackground" },
  },
  // session.backgroundOutput: the dev server's latest lines, a finished agent's report, and a task with nothing yet.
  outputParams: RpcSchemas["session.backgroundOutput"].parse({ sessionId: session.id, taskId: devServer.id }),
  shellOutput: BackgroundOutput.parse({ output: "VITE ready in 312 ms\nLocal: http://localhost:5173/" }),
  shellOutputCut: BackgroundOutput.parse({ output: "GET /cart 200\nGET /pay 200", outputCut: true }),
  agentResult: BackgroundOutput.parse({
    result: "Found 2 failing tests in cart.test.ts. Both come from the rounding in totals().",
  }),
  agentResultCut: BackgroundOutput.parse({
    result: "Found 2 failing tests in cart.test.ts. …",
    resultCut: true,
  }),
  nothingYet: BackgroundOutput.parse({}),
  olderHelperOutput: {
    type: "rpc",
    id: 86,
    error: { code: "bad_request", message: "unknown method session.backgroundOutput" },
  },
};

// attachments: in a file of its own too. The upload of a photo in chunks, a message with it and a PDF, the turn and
// turn.started that list them, fetching a chunk and a thumbnail back, and the refusals the phone shows as they are.
const photoPath = `/Users/me/.relay/attachments/${session.id}/3f9a1c2e-IMG_1234.HEIC`;
const pdfPath = `/Users/me/.relay/attachments/${session.id}/b71d04aa-Cart totals.pdf`;
const photo = AttachmentRef.parse({
  id: "3f9a1c2e5b7d9f01",
  name: "IMG_1234.HEIC",
  mime: "image/heic",
  size: 200_000,
  path: photoPath,
});
const pdf = AttachmentRef.parse({
  id: "b71d04aa66e2c3f5",
  name: "Cart totals.pdf",
  mime: "application/pdf",
  size: 48_213,
  path: pdfPath,
});
const prompt = `Why is the total off here?\n${photoPath}\n"${pdfPath}"`;
const tinyJpeg =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP////////////////////////////////////////////////////////////////////////////////////8AAP/Z";
const attachments = {
  limits: { attachmentsMax: 10, maxBytes: 50 * 1024 * 1024, chunkBytes: ATTACHMENT_CHUNK_BYTES },
  begin: {
    params: RpcSchemas["attachment.begin"].parse({
      sessionId: session.id,
      name: "IMG_1234.HEIC",
      mime: "image/heic",
      size: 200_000,
      sha256: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    }),
    result: AttachmentUpload.parse({ id: photo.id, chunkSize: ATTACHMENT_CHUNK_BYTES, chunks: 2 }),
  },
  chunk: {
    // data is the chunk in standard base64: 131072 bytes, then the last 68928; shortened here.
    params: RpcSchemas["attachment.chunk"].parse({ id: photo.id, index: 1, data: "AAECAwQFBgc=" }),
    result: AttachmentChunkAck.parse({ id: photo.id, index: 1, received: 2 }),
  },
  // The whole file as one message (base64, shortened here) for a helper that says `attachmentBody`; the reply isn't relied on.
  body: {
    params: RpcSchemas["attachment.body"].parse({ id: photo.id, data: "AAECAwQFBgc=" }),
    result: AttachmentChunkAck.parse({ id: photo.id, index: 0, received: 2 }),
  },
  end: { params: RpcSchemas["attachment.end"].parse({ id: photo.id }), result: photo },
  // A picked attachment removed before Send: its upload, finished or not, goes from the computer. An older
  // helper doesn't know the method; the phone ignores that answer.
  discard: {
    params: RpcSchemas["attachment.discard"].parse({ id: photo.id }),
    result: AttachmentDiscarded.parse({ id: photo.id, discarded: true }),
    resultNothing: AttachmentDiscarded.parse({ id: "0000000000000000", discarded: false }),
    olderHelper: {
      type: "rpc",
      id: 65,
      error: { code: "bad_request", message: "unknown method attachment.discard" },
    },
  },
  send: {
    params: RpcSchemas["session.send"].parse({
      sessionId: session.id,
      text: "Why is the total off here?",
      attachments: [photo.id, pdf.id],
    }),
    // Only attachments, no text.
    paramsNoText: RpcSchemas["session.send"].parse({
      sessionId: session.id,
      text: "",
      attachments: [photo.id],
    }),
    result: { via: "tmux" },
    // What was typed into the session: the message, then each path on its own line, quoted when it has spaces.
    typed: prompt,
  },
  // data is the whole chunk in base64 (here the PDF's 48213 bytes); shortened here.
  get: {
    params: RpcSchemas["attachment.get"].parse({ id: pdf.id, index: 0 }),
    result: AttachmentData.parse({
      id: pdf.id,
      name: pdf.name,
      mime: pdf.mime,
      size: pdf.size,
      sha256: "60303ae22b998861bce3b28f33eec1be758a213c86c93c076dbe9f558c11c752",
      chunkSize: ATTACHMENT_CHUNK_BYTES,
      chunks: 1,
      index: 0,
      data: "JVBERi0xLjQK",
    }),
    thumbnailParams: RpcSchemas["attachment.get"].parse({ id: photo.id, thumbnail: true }),
    thumbnail: AttachmentData.parse({
      id: photo.id,
      name: photo.name,
      mime: "image/jpeg",
      size: 93,
      sha256: "0aeb869eee19deae9306ca9432011f483487f7ac69e64e14ab36a9cb08b938b1",
      chunkSize: ATTACHMENT_CHUNK_BYTES,
      chunks: 1,
      index: 0,
      data: tinyJpeg,
      thumbnail: true,
    }),
  },
  events: z.array(RelayEvent).parse([
    {
      seq: 51,
      ts: now - 60_000,
      type: "turn.started",
      turnId: "t_attach",
      sessionId: session.id,
      prompt,
      startedAt: now - 60_000,
      attachments: [photo, pdf],
    },
  ]),
  turn: Turn.parse({ ...turn, id: "t_attach", prompt, attachments: [photo, pdf] }),
  // After 7 days the files are removed from the computer; the turn still lists them.
  turnRemoved: Turn.parse({
    ...turn,
    id: "t_attach_old",
    prompt: photoPath,
    attachments: [{ ...photo, removed: true }],
  }),
  live: { turnId: "t_attach", prompt, startedAt: now - 60_000, attachments: [photo, pdf] },
  errors: [
    {
      type: "rpc",
      id: 61,
      error: { code: "bad_request", message: "You can attach up to 10 files to one message." },
    },
    {
      type: "rpc",
      id: 62,
      error: { code: "bad_request", message: "IMG_1234.MOV is too large. Files can be up to 50 MB." },
    },
    {
      type: "rpc",
      id: 63,
      error: { code: "conflict", message: "IMG_1234.HEIC didn't arrive intact. Send it again." },
    },
    {
      type: "rpc",
      id: 64,
      error: { code: "not_found", message: "This session has ended, so files can't be sent to it." },
    },
  ],
};

// A message's own id, so a send whose reply was lost is neither typed twice nor shown as "Couldn't send".
const sendId = "8f14e45f-ceea-467a-9575-6d0f5e1c3b2a";
const sends = {
  // The phone's id for the message; Try Again sends the same one.
  params: RpcSchemas["session.send"].parse({ sessionId: session.id, text: "Ship it", sendId }),
  result: SendResult.parse({ via: "tmux" }),
  // Waiting for a pause in your typing, typed then: the id is remembered all the same.
  resultQueued: SendResult.parse({ via: "queued" }),
  // Why it waits. Without a reason (an older helper) the phone says the Mac is locked.
  resultQueuedLocked: SendResult.parse({ via: "queued", reason: "locked" }),
  resultQueuedTyping: SendResult.parse({ via: "queued", reason: "typing" }),
  resultQueuedDraft: SendResult.parse({ via: "queued", reason: "draft" }),
  // Only to phones that said `dialogs: true` in `hello`: a dialog waits at the computer.
  resultQueuedDialog: SendResult.parse({ via: "queued", reason: "dialog" }),
  // To any other phone the send is refused with the sentence.
  dialogRefused: {
    type: "rpc",
    id: 72,
    error: {
      code: "conflict",
      message: "Claude Code is asking something: Choose a theme. Answer it, then send again.",
    },
  },
  waitingDialogEvent: RelayEvent.parse({
    seq: 53,
    ts: now,
    type: "reply.waiting",
    sessionId: session.id,
    reason: "dialog",
  }),
  // A message that never ran (a hook stopped it, or its session ended first); apps ignore an outcome they don't know. Never pushed.
  outcomeEvents: z.array(RelayEvent).parse([
    {
      seq: 64,
      ts: now,
      type: "reply.outcome",
      sessionId: session.id,
      sendId,
      outcome: "blocked",
      text: "A hook on your computer blocked this message: no secrets in prompts",
    },
    {
      seq: 65,
      ts: now,
      type: "reply.outcome",
      sessionId: session.id,
      sendId,
      outcome: "lost",
      text: "Claude Code ended before it read this message.",
    },
  ]),
  // The reason changing while it waits, then nothing waiting: the draft was sent at the Mac.
  waitingEvents: z.array(RelayEvent).parse([
    { seq: 50, ts: now, type: "reply.waiting", sessionId: session.id, reason: "draft" },
    { seq: 51, ts: now, type: "reply.waiting", sessionId: session.id, reason: "typing" },
    { seq: 52, ts: now, type: "reply.waiting", sessionId: session.id, reason: null },
  ]),
  // Through the inbox, but Claude Code holds the message at the Mac for approval: it isn't delivered yet. Older
  // helpers leave `heldAtMac` out and the phone shows it as sent.
  resultHeld: SendResult.parse({ via: "socket", heldAtMac: true }),
  // Then it is delivered (the Mac approved it) or expired (nobody did): `reply.held` events; `stop` marks the phone's Stop.
  heldEvents: z.array(RelayEvent).parse([
    { seq: 60, ts: now, type: "reply.held", sessionId: session.id, state: "waiting", sendId },
    { seq: 61, ts: now, type: "reply.held", sessionId: session.id, state: "delivered", sendId },
    { seq: 62, ts: now, type: "reply.held", sessionId: session.id, state: "waiting", stop: true },
    { seq: 63, ts: now, type: "reply.held", sessionId: session.id, state: "expired", stop: true },
  ]),
  // The turn that message started names it, so the phone settles the right bubble however the two clocks differ.
  startedEvent: RelayEvent.parse({
    seq: 55,
    ts: now,
    type: "turn.started",
    turnId: "t_sent",
    sessionId: session.id,
    prompt: "Ship it",
    startedAt: now,
    sendId,
  }),
  // A session whose replies wait at the Mac now, and one that reports its permission mode beforehand.
  sessionHeld: Session.parse({ ...session, heldAtMac: true, permissionMode: "bypassPermissions" }),
  // The phone's Stop held at the Mac: nothing stopped.
  interruptHeld: InterruptResult.parse({ via: "message", turnId: null, heldAtMac: true }),
  // The phone's Stop right after a send: Claude Code took the prompt back, so the text goes back in the reply box.
  interruptPutBack: InterruptResult.parse({ via: "tmux", turnId: "t_put_back", putBack: true }),
  turnPutBack: Turn.parse({
    id: "t_put_back",
    sessionId: session.id,
    prompt: "Rewrite the checkout in Svelte",
    summary: "",
    fullLength: 0,
    truncated: false,
    stats: { durationMs: 900, toolCalls: 0, filesEdited: [] },
    failed: false,
    startedAt: now - 900,
    endedAt: now,
    stopped: true,
    putBack: true,
  }),
  // The phone's Stop pressed as Esc in a WezTerm pane or a kitty window.
  interruptWezterm: InterruptResult.parse({ via: "wezterm", turnId: null }),
  interruptKitty: InterruptResult.parse({ via: "kitty", turnId: null }),
  // The same id again: nothing typed, the first send's answer.
  resultRepeat: SendResult.parse({ via: "tmux", repeat: true }),
  // No reply came: the phone asks once.
  check: RpcSchemas["session.delivered"].parse({ sessionId: session.id, sendId }),
  delivered: DeliveryCheck.parse({ delivered: true, via: "tmux" }),
  deliveredQueued: DeliveryCheck.parse({ delivered: true, via: "queued" }),
  notDelivered: DeliveryCheck.parse({ delivered: false }),
  // An older helper, without `session.delivered`: the phone says "Couldn't send", as it did.
  olderHelper: {
    type: "rpc",
    id: 71,
    error: { code: "bad_request", message: "unknown method session.delivered" },
  },
};

const dialogQuestion = (id: string, kind: string, title: string, text: string, options: string[]) =>
  Prompt.parse({
    id,
    sessionId: session.id,
    kind: "question",
    payload: {
      kind: "question",
      questions: [{ question: text, options: options.map((label) => ({ label })) }],
    },
    status: "open",
    resolvedBy: null,
    createdAt: now,
    resolvedAt: null,
    dialog: { kind, title },
  });
// Starting a session from the phone: the folders of past chats, then a first message, or none, in one of them.
const start = {
  // `hello` and `pair` say the helper can start sessions; an older helper leaves the field out.
  host: HostInfo.parse({
    os: "macos",
    name: "Ana's MacBook Pro",
    canStartSessions: true,
    canStartEmpty: true,
    canStopBackground: true,
    canStopBackgroundAgents: true,
    canResumeChats: true,
  }),
  hostOlder: HostInfo.parse({ os: "macos", name: "Ana's MacBook Pro" }),
  // Claude Code on the computer is below the version Relay needs.
  hostOldClaude: HostInfo.parse({
    os: "macos",
    name: "Ana's MacBook Pro",
    canStartSessions: true,
    claudeNotice:
      'Claude Code 2.1.200 is too old for Relay. Relay needs 2.1.333 or newer. To update, run "claude update" on the computer.',
  }),
  directoriesParams: RpcSchemas["sessions.directories"].parse({}),
  // One entry per folder, most recently used first.
  directories: z.array(SessionDirectory).parse([
    { path: "/Users/me/Projects/web-shop", project: "web-shop", lastUsedAt: now },
    { path: "/Users/me/Projects/scratch", project: "scratch", lastUsedAt: now - 86_400_000 },
  ]),
  params: RpcSchemas["session.start"].parse({
    directory: "/Users/me/Projects/web-shop",
    text: "Fix the cart total when a coupon is applied",
  }),
  // No first message and the phone's name for the chat: the session starts empty (HostInfo.canStartEmpty).
  paramsEmpty: RpcSchemas["session.start"].parse({
    directory: "/Users/me/Projects/web-shop",
    name: "Coupon fix",
  }),
  paramsEmptyUnnamed: RpcSchemas["session.start"].parse({ directory: "/Users/me/Projects/web-shop" }),
  result: SessionStarted.parse({ sessionId: "7c1d2e3f-aaaa-bbbb-cccc-ddddeeeeffff" }),
  // Plain sentences the phone can show.
  errors: [
    {
      type: "rpc",
      id: 80,
      error: { code: "not_found", message: "That folder isn't one of your past chats' folders." },
    },
    {
      type: "rpc",
      id: 81,
      error: { code: "not_found", message: "That folder no longer exists on this computer." },
    },
    {
      type: "rpc",
      id: 82,
      error: { code: "bad_request", message: "Write a first message to start a session." },
    },
    {
      type: "rpc",
      id: 84,
      error: { code: "unavailable", message: "You didn't trust this folder, so the chat didn't start." },
    },
  ],
  // The chat's first screen is a dialog: the call returns once it shows, and the session waits.
  resultDialog: SessionStarted.parse({ sessionId: "7c1d2e3f-aaaa-bbbb-cccc-ddddeeeeffff" }),
  // The trust screen is a question with a dialog kind, never `atMac`: Esc there quits Claude Code, so no Close It.
  sessionDialog: Session.parse({ ...session, status: "waiting" }),
  sessionDialogQuestion: dialogQuestion(
    "p_start_trust",
    "trust",
    "Trust this folder?",
    "Trust this folder?\n/Users/me/Projects/web-shop\nClaude Code will be able to read, edit, and run files here.",
    ["No, exit", "Yes, I trust this folder"],
  ),
  // An older helper: the phone hides the entry point, and a call that went out anyway gets this.
  olderHelper: {
    type: "rpc",
    id: 83,
    error: { code: "bad_request", message: "unknown method session.start" },
  },
};

// A chat started from the phone, then resumed in the person's own terminal: the session says so, once.
const moved = {
  session: Session.parse({ ...session, terminal: "iTerm.app", status: "idle", movedToTerminal: true }),
};

// `/resume` on the phone: the past chats of the open session's folder, then the one picked (session.chats, session.openChat).
const chats = {
  params: RpcSchemas["session.chats"].parse({ sessionId: session.id }),
  // Newest first; a title is Claude Code's name for the chat, else its first message. `open` only when true.
  result: ChatList.parse({
    chats: [
      {
        id: "9a3f1c52-6b7d-4e08-8c14-2d5e7f90a1b3",
        title: "Fix the coupon rounding",
        updatedAt: now - 3_600_000,
        messages: 14,
        open: true,
      },
      {
        id: "0c8e4d17-52a9-4b36-9f61-7e2b3a4c5d68",
        title: "Add a dark mode to the cart page",
        updatedAt: now - 172_800_000,
        messages: 6,
      },
    ],
    more: true,
  }),
  paramsSearch: RpcSchemas["session.chats"].parse({
    sessionId: session.id,
    query: "dark",
    offset: 0,
    limit: 20,
  }),
  paramsNextPage: RpcSchemas["session.chats"].parse({ sessionId: session.id, offset: 20, limit: 20 }),
  // The last page has no `more`; an empty folder is an empty list.
  resultLast: ChatList.parse({
    chats: [
      {
        id: "5b2d9e83-1f4a-4c70-a6d2-8e3f1b0c7a94",
        title: "Rename the checkout button",
        updatedAt: now - 2_592_000_000,
        messages: 2,
      },
    ],
  }),
  resultEmpty: ChatList.parse({ chats: [] }),
  openParams: RpcSchemas["session.openChat"].parse({
    sessionId: session.id,
    chatId: "0c8e4d17-52a9-4b36-9f61-7e2b3a4c5d68",
  }),
  // The chat keeps its id, so the phone opens that session.
  opened: ChatOpened.parse({ sessionId: "0c8e4d17-52a9-4b36-9f61-7e2b3a4c5d68" }),
  openedAlready: ChatOpened.parse({
    sessionId: "9a3f1c52-6b7d-4e08-8c14-2d5e7f90a1b3",
    alreadyOpen: true,
  }),
  errors: [
    {
      type: "rpc",
      id: 90,
      error: { code: "not_found", message: "That chat isn't in this folder any more." },
    },
    { type: "rpc", id: 91, error: { code: "not_found", message: "That chat isn't open any more." } },
    {
      type: "rpc",
      id: 92,
      error: { code: "unavailable", message: "Claude Code couldn't start: No conversation found" },
    },
  ],
};

// Continuing a session whose terminal is closed (session.resume): the helper runs Claude Code for it without a
// terminal. A send to such a session fails with `canResume`; the phone may then offer the resume.
const resume = {
  // A session the helper runs itself: it takes replies, and says so. Older apps ignore the field.
  session: Session.parse({
    ...session,
    terminal: null,
    status: "working",
    replyRoute: "typed",
    runsInHelper: true,
  }),
  params: RpcSchemas["session.resume"].parse({
    sessionId: session.id,
    text: "Carry on with the coupon fix",
    sendId: "5d1c2b7e-3f0a-4e55-9a51-6c7f0d2a8b13",
  }),
  // The helper stopped such a chat after an hour without activity: it stays listed, without a terminal.
  idleStopped: Session.parse({
    ...session,
    terminal: null,
    status: "idle",
    canReceive: true,
    replyRoute: "typed",
    idleStopped: true,
  }),
  result: SessionResumed.parse({ via: "headless" }),
  // Later messages go to the helper's process: `session.send` answers with this route.
  sendResult: SendResult.parse({ via: "headless" }),
  // `session.send` to a session with no live process: the answer says it can be resumed.
  sendRefused: {
    type: "rpc",
    id: 90,
    error: { code: "not_found", message: "session not found or ended", canResume: true },
  },
  // The refusals carry no `canResume`: a plain sentence the phone can show.
  refused: [
    {
      type: "rpc",
      id: 91,
      error: {
        code: "conflict",
        message: "This session is still running on the computer. Reply to it instead of continuing it again.",
      },
    },
    {
      type: "rpc",
      id: 92,
      error: { code: "not_found", message: "This session's conversation is no longer on the computer." },
    },
  ],
  // An older helper: no `session.resume`.
  olderHelper: {
    type: "rpc",
    id: 93,
    error: { code: "bad_request", message: "unknown method session.resume" },
  },
};

// recorded-transcripts: turns made from real Claude Code transcripts, oldest first, as the phone lists them.
const transcriptsDir = join(import.meta.dir, "..", "mac", "test", "fixtures", "transcripts");
const recordedIndex = JSON.parse(readFileSync(join(transcriptsDir, "index.json"), "utf8")) as Record<
  string,
  { about: string; claudeVersion: string }
>;
const recorded = Object.fromEntries(
  Object.entries(recordedIndex).map(([name, info]) => [
    name,
    {
      about: info.about,
      claudeVersion: info.claudeVersion,
      turns: z.array(Turn).parse(
        transcriptTurns(`rec-${name}`, join(transcriptsDir, `${name}.jsonl`), {
          limit: 10,
          previewChars: 600,
          working: false,
          cwd: "/Users/me/Projects/scratch",
        }).reverse(),
      ),
    },
  ]),
);

// queued-prompts: the events the helper sends when two prompts are typed during an answer (the recorded
// `queued-pair` session): each turn starts and the next prompt closes the one before it. The first and the last
// turns end with the answer; the one in between ends replaced once the session is idle.
const queuedTurn = (id: string, prompt: string, summary: string, startedAt: number, endedAt: number) =>
  Turn.parse({
    id,
    sessionId: session.id,
    prompt,
    summary,
    fullLength: summary.length,
    truncated: false,
    stats: { durationMs: endedAt - startedAt, toolCalls: 0, filesEdited: [] },
    failed: false,
    startedAt,
    endedAt,
  });
const queuedStarted = (id: string, prompt: string, startedAt: number) =>
  ({ type: "turn.started", turnId: id, sessionId: session.id, prompt, startedAt }) as const;
const queuedPrompts = z.array(RelayEvent).parse([
  { seq: 1, ts: now, ...queuedStarted("t_q1", "Write a 300 word story about a lighthouse keeper.", now) },
  { seq: 2, ts: now + 4000, ...queuedStarted("t_q2", "Say A.", now + 4000) },
  { seq: 3, ts: now + 4001, ...queuedStarted("t_q3", "Say B.", now + 4001) },
  {
    seq: 4,
    ts: now + 4100,
    type: "turn.done",
    turn: queuedTurn(
      "t_q1",
      "Write a 300 word story about a lighthouse keeper.",
      "The Last Light",
      now,
      now + 4000,
    ),
  },
  {
    seq: 5,
    ts: now + 5100,
    type: "turn.done",
    turn: queuedTurn("t_q3", "Say B.", "A\nB", now + 4001, now + 5100),
  },
  {
    seq: 6,
    ts: now + 5101,
    type: "turn.done",
    turn: { ...queuedTurn("t_q2", "Say A.", "", now + 4000, now + 4001), replaced: true },
  },
]);

// queued-stop: the same with Esc pressed during the answer (the recorded `queued-stop` session): the answer ends
// stopped with its partial text, the last carries the answer and the first queued prompt ends replaced.
const queuedStop = z.array(RelayEvent).parse([
  { seq: 1, ts: now, ...queuedStarted("t_s1", "Write a 1500 word story about a lighthouse keeper.", now) },
  { seq: 2, ts: now + 4000, ...queuedStarted("t_s2", "Say A.", now + 4000) },
  { seq: 3, ts: now + 4001, ...queuedStarted("t_s3", "Say B.", now + 4001) },
  {
    seq: 4,
    ts: now + 4100,
    type: "turn.done",
    turn: {
      ...queuedTurn(
        "t_s1",
        "Write a 1500 word story about a lighthouse keeper.",
        "The Last Watch",
        now,
        now + 4000,
      ),
      stopped: true,
    },
  },
  {
    seq: 5,
    ts: now + 5100,
    type: "turn.done",
    turn: queuedTurn("t_s3", "Say B.", "A.\nB.", now + 4001, now + 5100),
  },
  {
    seq: 6,
    ts: now + 5101,
    type: "turn.done",
    turn: { ...queuedTurn("t_s2", "Say A.", "", now + 4000, now + 4001), replaced: true },
  },
]);

// Choosing the model from the phone (session.model): the session shows its model and effort once known.
const model = {
  session: Session.parse({ ...session, model: "Fable 5.2", effort: "medium" }),
  // A session whose model the helper doesn't know carries neither field.
  sessionUnknown: sessionMinimal,
  setModel: RpcSchemas["session.model"].parse({ sessionId: session.id, model: "opus" }),
  setModelLong: RpcSchemas["session.model"].parse({ sessionId: session.id, model: "sonnet[1m]" }),
  setEffort: RpcSchemas["session.model"].parse({ sessionId: session.id, effort: "high" }),
  // With a helper that says `pickIds`.
  setModelOnce: RpcSchemas["session.model"].parse({
    sessionId: session.id,
    model: "opus",
    cmdId: "c_model_1",
  }),
  result: ModelResult.parse({ via: "tmux" }),
  // Picked while Claude works: the session shows it as pending, then drops it (with a refusal if typing failed).
  resultQueued: ModelResult.parse({ via: "queued" }),
  sessionPending: Session.parse({
    ...session,
    status: "working",
    model: "Fable 5.2",
    effort: "medium",
    pendingModel: "opus",
    pendingEffort: "high",
  }),
  sessionRefused: Session.parse({
    ...session,
    status: "idle",
    model: "Fable 5.2",
    effort: "medium",
    pickRefusal: "There is text in the prompt at the computer. Send or clear it first.",
  }),
  // Refusals are plain sentences the phone shows; the pill stays as it was.
  errors: [
    {
      type: "rpc",
      id: 80,
      error: { code: "conflict", message: "Claude is working. Change the model when it is done." },
    },
    {
      type: "rpc",
      id: 81,
      error: {
        code: "conflict",
        message: "There is text in the prompt at the computer. Send or clear it first.",
      },
    },
    {
      type: "rpc",
      id: 82,
      error: { code: "unavailable", message: "This session can't be changed from the phone." },
    },
    { type: "rpc", id: 83, error: { code: "not_found", message: "This session has ended." } },
  ],
  // An older helper, without `session.model`.
  olderHelper: {
    type: "rpc",
    id: 84,
    error: { code: "bad_request", message: "unknown method session.model" },
  },
};

// Switching the permission mode from the phone (session.permissionMode): the pill shows `permissionMode`, the menu `permissionModes`.
const permissionMode = {
  session: Session.parse({
    ...session,
    permissionMode: "plan",
    permissionModes: ["default", "acceptEdits", "plan", "bypassPermissions"],
  }),
  // No `permissionModes`: the phone only shows the mode.
  sessionReadOnly: Session.parse({ ...session, permissionMode: "acceptEdits" }),
  set: RpcSchemas["session.permissionMode"].parse({ sessionId: session.id, mode: "acceptEdits" }),
  setBypass: RpcSchemas["session.permissionMode"].parse({
    sessionId: session.id,
    mode: "bypassPermissions",
  }),
  // With a helper that says `pickIds`.
  setOnce: RpcSchemas["session.permissionMode"].parse({
    sessionId: session.id,
    mode: "acceptEdits",
    cmdId: "c_mode_1",
  }),
  result: PermissionModeResult.parse({ mode: "acceptEdits" }),
  // With a question in the way and `wait`: kept, and switched once it is answered.
  setWait: RpcSchemas["session.permissionMode"].parse({
    sessionId: session.id,
    mode: "acceptEdits",
    wait: true,
  }),
  queuedResult: PermissionModeResult.parse({ mode: "plan", queued: true }),
  sessionPending: Session.parse({
    ...session,
    permissionMode: "plan",
    permissionModes: ["default", "acceptEdits", "plan"],
    pendingPermissionMode: "acceptEdits",
  }),
  errors: [
    {
      type: "rpc",
      id: 90,
      error: {
        code: "unavailable",
        message: "Claude Code didn't switch to Plan mode. Press Shift+Tab at the computer.",
      },
    },
    {
      type: "rpc",
      id: 91,
      error: { code: "unavailable", message: "This session's mode can't be changed from the phone." },
    },
    { type: "rpc", id: 92, error: { code: "not_found", message: "This session has ended." } },
  ],
  // An older helper, without `session.permissionMode`.
  olderHelper: {
    type: "rpc",
    id: 93,
    error: { code: "bad_request", message: "unknown method session.permissionMode" },
  },
};

// `session.commands`: one command of each source, then the same session when a typed `/name` only arrives as a note.
const commands = {
  params: RpcSchemas["session.commands"].parse({ sessionId: session.id }),
  result: SessionCommands.parse({
    commands: [
      { name: "compact", description: "Summarize the conversation to free up context", source: "builtin" },
      { name: "ship-it", description: "Run the checks, then push the branch", source: "project" },
      { name: "tidy-notes", description: "Sort today's notes into folders", source: "user" },
      { name: "garden:water-plants", description: "Water the plants in the greenhouse", source: "plugin" },
    ],
    run: true,
    route: "terminal",
  }),
  // The inbox: the message arrives labelled, so a command typed on the phone doesn't run.
  note: SessionCommands.parse({ commands: [], run: false, route: "inbox" }),
  // No way to send at all: no `route`.
  none: SessionCommands.parse({ commands: [], run: false }),
  // `Session.commandsRun` follows the route: true when typing runs a command, false for the inbox.
  session: Session.parse({ ...session, commandsRun: true }),
  sessionNote: Session.parse({ ...session, replyRoute: "labelled", commandsRun: false }),
};

// Slash commands Claude Code ran without the model: the turn carries `command`, `summary` is the output or the helper's line.
const commandTurn = (id: string, name: string, args: string | undefined, summary: string, at: number) =>
  Turn.parse({
    id,
    sessionId: session.id,
    prompt: args ? `/${name} ${args}` : `/${name}`,
    summary,
    fullLength: summary.length,
    truncated: false,
    stats: { durationMs: null, toolCalls: 0, filesEdited: [] },
    failed: false,
    startedAt: at,
    endedAt: at,
    command: args ? { name, args } : { name },
  });
const commandTurns = {
  // `/context` with its output, started from the phone: the `sendId` settles the bubble.
  context: commandTurn(
    "t_cmd_context",
    "context",
    undefined,
    "Context: 41k of 200k tokens used (20%)",
    now - 5000,
  ),
  contextStarted: RelayEvent.parse({
    seq: 70,
    ts: now,
    type: "turn.started",
    turnId: "t_cmd_context",
    sessionId: session.id,
    prompt: "/context",
    startedAt: now - 5000,
    sendId,
  }),
  contextDone: RelayEvent.parse({
    seq: 71,
    ts: now,
    type: "turn.done",
    turn: commandTurn(
      "t_cmd_context",
      "context",
      undefined,
      "Context: 41k of 200k tokens used (20%)",
      now - 5000,
    ),
  }),
  // `/color` prints nothing: the helper's own line.
  color: commandTurn("t_cmd_color", "color", "blue", "Ran /color blue", now - 4000),
  // `/exit` and `/clear` come before the ended upsert.
  exit: commandTurn("t_cmd_exit", "exit", undefined, "Claude Code was quit.", now - 1000),
  clear: commandTurn(
    "t_cmd_clear",
    "clear",
    undefined,
    "Cleared. The conversation continues in a new chat.",
    now - 1000,
  ),
  exitThenEnded: z.array(RelayEvent).parse([
    {
      seq: 72,
      ts: now,
      type: "turn.done",
      turn: commandTurn("t_cmd_exit", "exit", undefined, "Claude Code was quit.", now - 1000),
    },
    {
      seq: 73,
      ts: now,
      type: "session.upsert",
      session: Session.parse({ ...session, status: "ended", endReason: "exit" }),
    },
  ]),
  clearThenEnded: z.array(RelayEvent).parse([
    {
      seq: 74,
      ts: now,
      type: "turn.done",
      turn: commandTurn(
        "t_cmd_clear",
        "clear",
        undefined,
        "Cleared. The conversation continues in a new chat.",
        now - 1000,
      ),
    },
    {
      seq: 75,
      ts: now,
      type: "session.upsert",
      session: Session.parse({
        ...session,
        status: "ended",
        endReason: "clear",
        replacedBy: "9a8b7c6d-aaaa-bbbb-cccc-111122223333",
      }),
    },
  ]),
  // A phone that doesn't know `command` decodes it as an ordinary turn.
  withoutCommand: Turn.parse({
    ...commandTurn("t_cmd_old", "context", undefined, "Context: 41k of 200k tokens used (20%)", now - 5000),
    command: undefined,
  }),
};

// `!` commands (bash mode): the prompt is `! command`, the summary holds both parts for phones that don't know `bash`.
const bashTurn = (id: string, command: string, stdout: string, stderr: string, at: number) =>
  Turn.parse({
    id,
    sessionId: session.id,
    prompt: `! ${command}`,
    summary: [stdout, stderr].filter(Boolean).join("\n"),
    fullLength: [stdout, stderr].filter(Boolean).join("\n").length,
    truncated: false,
    stats: { durationMs: null, toolCalls: 0, filesEdited: [] },
    failed: stderr !== "" && stdout === "",
    startedAt: at,
    endedAt: at + 2000,
    bash: { stdout, stderr },
  });
const bashTurns = {
  // No exit code in the transcript: failed when only stderr has text.
  failed: bashTurn(
    "t_bash_failed",
    "cd ~/Projects/my-app && git pu",
    "",
    "git: 'pu' is not a git command. See 'git --help'.\n\nThe most similar commands are\n\tpull\n\tpush\n\tp4",
    now - 5000,
  ),
  done: bashTurn(
    "t_bash_done",
    "cd ~/Projects/my-app && git push",
    "To https://github.com/example/my-app.git\n   647d070..744ba8e  main -> main",
    "",
    now - 3000,
  ),
  doneStarted: RelayEvent.parse({
    seq: 80,
    ts: now,
    type: "turn.started",
    turnId: "t_bash_done",
    sessionId: session.id,
    prompt: "! cd ~/Projects/my-app && git push",
    startedAt: now - 3000,
    sendId,
  }),
  doneEnded: RelayEvent.parse({
    seq: 81,
    ts: now,
    type: "turn.done",
    turn: bashTurn(
      "t_bash_done",
      "cd ~/Projects/my-app && git push",
      "To https://github.com/example/my-app.git\n   647d070..744ba8e  main -> main",
      "",
      now - 3000,
    ),
  }),
  // Only stderr lost its first lines.
  stderrCut: Turn.parse({
    ...bashTurn("t_bash_stderr_cut", "make", "built", "warning: last", now - 2000),
    bash: { stdout: "built", stderr: "warning: last", cut: true, stderrCut: true },
  }),
  // A phone that doesn't know `bash` shows an ordinary turn.
  withoutBash: Turn.parse({
    ...bashTurn("t_bash_old", "echo hi", "hi", "", now - 1000),
    bash: undefined,
  }),
};

// Stop on a background agent when no key route is open: the helper types a request, and the phone shows a small line.
const agentStopTurn = Turn.parse({
  id: "t_agent_stop",
  sessionId: session.id,
  prompt:
    "Stop the background task with id a009ac2509eecfda6 using your task-stopping tool. Do nothing else.",
  summary: "Stopped it.",
  fullLength: 11,
  truncated: false,
  stats: { durationMs: 4000, toolCalls: 1, filesEdited: [] },
  failed: false,
  startedAt: now - 5000,
  endedAt: now - 1000,
  agentStop: { taskId: "a009ac2509eecfda6", name: "Count to three slowly", stopped: true },
});
// Claude answered the request without stopping the agent.
const agentStopNotStopped = Turn.parse({
  ...agentStopTurn,
  id: "t_agent_stop_none",
  summary: "I can't find that task.",
  agentStop: { taskId: "a009ac2509eecfda6", name: "Count to three slowly", stopped: false },
});
const agentStopTurns = {
  started: RelayEvent.parse({
    seq: 90,
    ts: now,
    type: "turn.started",
    turnId: "t_agent_stop",
    sessionId: session.id,
    prompt: agentStopTurn.prompt,
    startedAt: now - 5000,
    agentStop: { taskId: "a009ac2509eecfda6", name: "Count to three slowly" },
  }),
  done: agentStopTurn,
  notStopped: agentStopNotStopped,
  doneEvent: RelayEvent.parse({ seq: 91, ts: now, type: "turn.done", turn: agentStopTurn }),
};

// How a session ended, and which session took over.
const endedSession = (endReason: string, extra: Record<string, unknown> = {}) =>
  Session.parse({ ...session, status: "ended", canReceive: false, endReason, ...extra });
const sessionEnds = {
  exit: endedSession("exit"),
  clear: endedSession("clear", { replacedBy: "9a8b7c6d-aaaa-bbbb-cccc-111122223333" }),
  clearedInto: Session.parse({
    ...session,
    id: "9a8b7c6d-aaaa-bbbb-cccc-111122223333",
    replaces: session.id,
  }),
  resume: endedSession("resume", { replacedBy: "5e4d3c2b-aaaa-bbbb-cccc-444455556666" }),
  logout: endedSession("logout"),
  closed: endedSession("closed"),
  untrusted: endedSession("untrusted"),
  stopped: endedSession("stopped"),
  other: endedSession("other"),
  // A reason a newer helper may send: apps read it as `other`.
  unknownReason: endedSession("quota"),
  // Older helpers leave the reason out.
  noReason: Session.parse({ ...session, status: "ended", canReceive: false }),
};

// Terminal dialogs: answerable ones are questions with `dialog`, the rest wait at the computer (`atMac`).
const atMac = { id: "d_7f3a", kind: "other", title: "Choose a theme", canClose: true };
const dialogs = {
  trust: dialogQuestion(
    "p_trust",
    "trust",
    "Trust this folder?",
    "Trust this folder?\n/Users/me/Projects/web-shop\nClaude Code will be able to read, edit, and run files here.",
    ["No, exit", "Yes, I trust this folder"],
  ),
  mcpServer: dialogQuestion(
    "p_mcp",
    "mcpServer",
    "New MCP server",
    'Use the MCP server "docs" from .mcp.json?',
    ["Use this and all future servers", "Use this server", "Don't use it"],
  ),
  rateLimit: dialogQuestion("p_limit", "rateLimit", "Usage limit reached", "You've hit your limit.", [
    "Stop and wait for the limit to reset",
    "Switch to another model",
  ]),
  modelSwitch: dialogQuestion(
    "p_switch",
    "modelSwitch",
    "Switch model?",
    "Your next response will be slower and use more tokens",
    ["Yes, switch to Sonnet 5.6", "No, go back"],
  ),
  // A kind this phone doesn't know reads as a plain question.
  unknownKind: dialogQuestion("p_new", "newKind", "Something new", "Pick one", ["A", "B"]),
  opened: RelayEvent.parse({
    seq: 80,
    ts: now,
    type: "prompt.opened",
    prompt: dialogQuestion(
      "p_trust",
      "trust",
      "Trust this folder?",
      "Trust this folder?\n/Users/me/Projects/web-shop\nClaude Code will be able to read, edit, and run files here.",
      ["No, exit", "Yes, I trust this folder"],
    ),
  }),
  // A dialog the phone can't answer: the session waits at the computer.
  sessionAtMac: Session.parse({ ...session, status: "waiting", atMac }),
  sessionAtMacFixed: Session.parse({ ...session, status: "waiting", atMac: { ...atMac, canClose: false } }),
  noDialog: session,
  closeParams: RpcSchemas["session.dialog"].parse({
    sessionId: session.id,
    dialogId: atMac.id,
    action: "close",
  }),
  closeResult: DialogResult.parse({ ok: true }),
  errors: [
    {
      type: "rpc",
      id: 90,
      error: { code: "conflict", message: "That question is no longer open on your computer." },
    },
    {
      type: "rpc",
      id: 91,
      error: { code: "unavailable", message: "Relay can't reach this chat's terminal." },
    },
    { type: "rpc", id: 92, error: { code: "not_found", message: "session not found" } },
  ],
  // An older helper: no `session.dialog`.
  olderHelper: {
    type: "rpc",
    id: 93,
    error: { code: "bad_request", message: "unknown method session.dialog" },
  },
  hello: HelloParams.parse({ token: "t", dialogs: true }),
  helloOlder: HelloParams.parse({ token: "t" }),
};

const commandsWithMenus = {
  ...commands,
  paramsWithMenus: RpcSchemas["session.commands"].parse({ sessionId: session.id, withMenus: true }),
  // With `withMenus` every entry says what it does; without it the list is unchanged.
  resultWithMenus: SessionCommands.parse({
    commands: [
      {
        name: "compact",
        description: "Summarize the conversation to free up context",
        source: "builtin",
        opens: "turn",
      },
      { name: "context", description: "Show how full the context is", source: "builtin", opens: "output" },
      { name: "model", description: "Switch the model", source: "builtin", opens: "menu", phone: "model" },
      {
        name: "effort",
        description: "Set the effort level",
        source: "builtin",
        opens: "menu",
        phone: "effort",
      },
      { name: "config", description: "Open settings", source: "builtin", opens: "menu" },
      { name: "exit", description: "End the chat", source: "builtin", opens: "ends" },
      { name: "clear", description: "Start a new chat", source: "builtin", opens: "replaces" },
      {
        name: "resume",
        description: "Continue an earlier conversation",
        source: "builtin",
        opens: "replaces",
        phone: "resume",
      },
      {
        name: "ship-it",
        description: "Run the checks, then push the branch",
        source: "project",
        opens: "turn",
      },
    ],
    run: true,
    route: "terminal",
  }),
};

// step-details: what every kind of step carries for its detail view. Invented data.
const detailStep = (fields: Record<string, unknown>) =>
  TurnStep.parse({ at: now - 60_000, durationMs: 800, ...fields });
const stepDetails = {
  mcp: detailStep({
    kind: "other",
    label: "Used list_logs (render)",
    id: "toolu_mcp",
    tool: "list_logs",
    detail: '{"resource":["srv-1"],"limit":2}',
    input: '{\n  "resource": [\n    "srv-1"\n  ],\n  "limit": 2\n}',
    result: '{"logs":[{"message":"listening on 8080"},{"message":"GET /health 200"}]}',
  }),
  read: detailStep({
    kind: "read",
    label: "Read src/cart.ts",
    id: "toolu_read",
    tool: "Read",
    detail: "src/cart.ts",
    result: "1\texport const total = (items: number[]) =>\n2\t  items.reduce((a, b) => a + b, 0);",
  }),
  edit: detailStep({
    kind: "edit",
    label: "Edited src/cart.ts",
    id: "toolu_edit",
    tool: "Edit",
    detail: "src/cart.ts",
    added: 1,
    removed: 1,
    input: "- return a + b;\n+ return Math.round((a + b) * 100) / 100;",
    result: "The file src/cart.ts has been updated.",
  }),
  grep: detailStep({
    kind: "search",
    label: "Searched for “total”",
    id: "toolu_grep",
    tool: "Grep",
    detail: "total in src",
    result: "src/cart.ts:1\nsrc/money.ts:7",
  }),
  webFetch: detailStep({
    kind: "web",
    label: "Read example.com",
    id: "toolu_web",
    tool: "WebFetch",
    detail: "https://example.com/docs/rounding",
    input: "https://example.com/docs/rounding\n\nWhich rounding mode does it use?",
    result: "It rounds half to even.",
  }),
  agent: detailStep({
    kind: "agent",
    label: "Ran an agent: Check the rounding",
    id: "toolu_agent",
    tool: "Agent",
    title: "Check the rounding",
    detail: "Find every place that rounds a price.",
    input: "Find every place that rounds a price.\nReport the file and line of each.",
    result: "Two places round: src/cart.ts:12 and src/money.ts:7.",
    resultCut: true,
    stepCount: 4,
  }),
};

const dir = join(import.meta.dir, "fixtures");
mkdirSync(dir, { recursive: true });
const write = (name: string, value: unknown) =>
  writeFileSync(join(dir, name), `${JSON.stringify(value, null, 2)}\n`);
write("events.json", events);
write("sync.json", sync);
write("frames.json", frames);
write("turns.json", [turn]);
// session.turns with withLive: the page and the running turn together, or live null; without it the plain array.
write("turns-with-live.json", {
  running: TurnsWithLive.parse({ turns: [turn], live: steps.live }),
  idle: TurnsWithLive.parse({ turns: [turn], live: null }),
  plain: [turn],
});
write("turn-full.json", turnFull);
write("steps.json", steps);
write("step-details.json", stepDetails);
write("step-result.json", stepResult);
// usage-left: a session with every part, one with only the context, and one the helper has nothing for.
write("usage.json", {
  full: sessionUsage,
  contextOnly: Session.parse({ ...session, usage: { contextLeftPercent: 8 } }),
  contextFull: Session.parse({ ...session, usage: { contextLeftPercent: 0, contextFull: true } }),
  none: session,
});
write("suggestion.json", { shown: sessionSuggestion, none: session });
write("messages.json", messages);
write("timeline.json", { ...timeline, agent: agentProgress, edit: editCounts, output: commandOutput });
write("background.json", background);
write("attachments.json", attachments);
write("sends.json", sends);
write("model.json", model);
write("permission-mode.json", permissionMode);
write("plan-approval.json", planApproval);
write("commands.json", { ...commandsWithMenus });
write("command-turns.json", commandTurns);
write("bash-turns.json", bashTurns);
write("agent-stop-turns.json", agentStopTurns);
write("session-ends.json", sessionEnds);
write("dialogs.json", dialogs);
write("start.json", start);
write("resume.json", resume);
write("chats.json", chats);
write("moved.json", moved);
write("recorded.json", recorded);
write("queued-prompts.json", queuedPrompts);
write("queued-stop.json", queuedStop);

// The ledger contract: every field is optional, so a message without them is the old one.
const rev = 42;
const ledger = {
  // The phone lists what it knows, the helper what it does; a name the other side doesn't know is ignored.
  hello: HelloParams.parse({ token: "t", capabilities: ["promptIdTurns", "rev", "ledger", "resume"] }),
  host: HostInfo.parse({
    os: "macos",
    name: "Ana's MacBook Pro",
    capabilities: ["promptIdTurns", "rev", "ledger", "resume", "somethingNewer"],
  }),
  // A send names itself twice: cmdId is the same value as sendId.
  sendParams: RpcSchemas["session.send"].parse({
    sessionId: session.id,
    text: "Ship it",
    sendId,
    cmdId: sendId,
  }),
  renameParams: RpcSchemas["session.rename"].parse({
    sessionId: session.id,
    name: "Cart bug",
    cmdId: "c_rename_1",
  }),
  pinParams: RpcSchemas["session.pin"].parse({ sessionId: session.id, pinned: true, cmdId: "c_pin_1" }),
  resumeParams: RpcSchemas.resume.parse({ eventCursor: 10, pendingCmdIds: [sendId, "c_pin_1", "c_gone"] }),
  resumeResult: ResumeResult.parse({
    events: [
      {
        seq: 11,
        ts: now,
        type: "message.state",
        sessionId: session.id,
        sendId,
        state: "typed",
        rev: rev - 1,
      },
    ],
    latestSeq: 11,
    eventLogId: "3f9a1c07b2d84e65",
    commands: [
      { cmdId: sendId, state: "done", result: { via: "tmux" } },
      { cmdId: "c_pin_1", state: "pending" },
      { cmdId: "c_gone", state: "unknown" },
    ],
  }),
  commandStatuses: z.array(CommandStatus).parse([
    { cmdId: "a", state: "pending" },
    { cmdId: "b", state: "done", result: { pinned: true } },
    { cmdId: "c", state: "failed", result: { code: "conflict", message: "nothing running" } },
    { cmdId: "d", state: "unknown" },
  ]),
  // One event per state; a state the phone doesn't know is ignored.
  messageStates: z.array(RelayEvent).parse(
    ["accepted", "queued", "held", "typed", "started", "ended", "dropped", "failed"].map((state, i) => ({
      seq: 20 + i,
      ts: now,
      type: "message.state",
      sessionId: session.id,
      sendId,
      state,
      ...(state === "started" || state === "ended" ? { turnId: "t_abc" } : {}),
      ...(state === "dropped" || state === "failed"
        ? { reason: "Claude Code never started the message" }
        : {}),
      rev: rev + i,
    })),
  ),
  // Session events carry the session's rev; the higher one is newer.
  revEvents: z.array(RelayEvent).parse([
    { seq: 30, ts: now, type: "session.upsert", session, rev },
    {
      seq: 31,
      ts: now,
      type: "turn.started",
      turnId: "t_abc",
      sessionId: session.id,
      prompt: "Ship it",
      startedAt: now,
      sendId,
      sendIds: [sendId, "s_2"],
      rev: rev + 1,
    },
    { seq: 32, ts: now, type: "turn.done", turn: { ...turn, sendIds: [sendId, "s_2"] }, rev: rev + 2 },
    {
      seq: 33,
      ts: now,
      type: "session.notice",
      sessionId: session.id,
      level: "info",
      text: "Done",
      rev: rev + 3,
    },
  ]),
  turnWithSendIds: Turn.parse({ ...turn, sendIds: [sendId, "s_2"] }),
  turnsWithLive: TurnsWithLive.parse({
    turns: [{ ...turn, sendIds: [sendId] }],
    live: { ...steps.live, rev, sendIds: ["s_2"] },
    rev,
  }),
  idleTurns: TurnsWithLive.parse({ turns: [turn], live: null, rev }),
  // The route the helper reaches the session by; `limited` when it can't do everything.
  sessionChannel: Session.parse({ ...session, channel: { kind: "pty" } }),
  sessionChannelLimited: Session.parse({
    ...session,
    channel: { kind: "tmux", limited: true, canBackground: true },
  }),
  makeBackgroundParams: RpcSchemas["session.makeBackground"].parse({ sessionId: session.id }),
  makeBackgroundResult: MakeBackgroundResult.parse({ via: "tmux" }),
  endParams: RpcSchemas["session.end"].parse({ sessionId: session.id }),
  endResult: EndResult.parse({ via: "exit" }),
  endResultBackground: EndResult.parse({ via: "stop" }),
};
write("ledger.json", ledger);
console.log(`wrote fixtures to ${dir}`);

// Rows of `claude agents --json --all` as Claude Code 2.1.333 prints them (not a daemon message).
const agentRow = (n: number, more: Record<string, unknown>) => ({
  cwd: "/Users/me/project",
  startedAt: 1796000000000,
  sessionId: `00000000-0000-4000-8000-00000000000${n}`,
  name: `chat ${n}`,
  ...more,
});
write("agents-rows.json", {
  interactiveBusy: agentRow(1, { pid: 2545, kind: "interactive", status: "busy" }),
  interactiveIdle: agentRow(2, { pid: 2578, kind: "interactive", status: "idle" }),
  daemonWorking: agentRow(3, {
    pid: 60627,
    id: "00000003",
    kind: "background",
    status: "busy",
    state: "working",
  }),
  daemonStarting: agentRow(7, { id: "00000007", kind: "background", state: "working" }),
  daemonBlocked: agentRow(4, {
    pid: 57646,
    id: "00000004",
    kind: "background",
    status: "waiting",
    waitingFor: "permission prompt",
    state: "blocked",
  }),
  daemonDone: agentRow(3, {
    pid: 60627,
    id: "00000003",
    kind: "background",
    status: "idle",
    state: "done",
  }),
  daemonStopped: agentRow(5, { id: "00000005", kind: "background", state: "stopped" }),
  daemonFailed: agentRow(6, { id: "00000006", kind: "background", state: "failed" }),
});

// Updating the helper from the phone: what `hello` says about versions, the request, and its progress events.
const updateHost = { os: "macos", name: "Ana's MacBook Pro" } as const;
write("helper-update.json", {
  hostOutdated: HostInfo.parse({
    ...updateHost,
    version: "0.10.17",
    latestVersion: "0.10.18",
    canUpdate: true,
  }),
  hostCurrent: HostInfo.parse({
    ...updateHost,
    version: "0.10.18",
    latestVersion: "0.10.18",
    canUpdate: true,
  }),
  hostNotHomebrew: HostInfo.parse({ ...updateHost, version: "0.10.17", canUpdate: false }),
  hostOlder: HostInfo.parse(updateHost),
  params: RpcSchemas["helper.update"].parse({}),
  result: HelperUpdateStarted.parse({ state: "started" }),
  eventStarted: RelayEvent.parse({
    seq: 31,
    ts: now,
    type: "helper.update",
    state: "started",
    version: "0.10.18",
  }),
  eventDone: RelayEvent.parse({ seq: 32, ts: now, type: "helper.update", state: "done", version: "0.10.18" }),
  eventFailedChat: RelayEvent.parse({
    seq: 32,
    ts: now,
    type: "helper.update",
    state: "failed",
    version: "0.10.18",
    sessionId: "9b1f0e52-7c3a-4d1e-8a64-2f5d9c0b7e11",
    message: "Homebrew couldn't update Relay. Claude is looking into it on your computer.",
  }),
  eventFailed: RelayEvent.parse({
    seq: 32,
    ts: now,
    type: "helper.update",
    state: "failed",
    message: "Homebrew couldn't update Relay.",
  }),
});

// The iOS app's notices file (cloud/app/ios.json): the file as shipped, and one that uses every part.
write("app-notices.json", {
  shipped: AppNoticesFile.parse(
    JSON.parse(readFileSync(join(import.meta.dir, "../cloud/app/ios.json"), "utf8")),
  ),
  full: AppNoticesFile.parse({
    schema: 1,
    latest: {
      version: "1.10",
      inStore: true,
      appStoreId: "6760000000",
      lines: [
        {
          en: "Chats open faster.",
          de: "Chats öffnen schneller.",
          fr: "Les discussions s'ouvrent plus vite.",
        },
        { en: "Fewer dropped connections." },
      ],
    },
    minimum: "1.2",
    remindAfterDays: 3,
    todos: ["notifications"],
    notices: [
      {
        id: "slow-relay",
        title: { en: "Messages are slow today", de: "Nachrichten sind heute langsam" },
        text: { en: "We know about it and are working on it." },
        action: { kind: "page", label: { en: "Read more" }, path: "/support" },
        minVersion: "1.0",
        maxVersion: "1.9",
        start: "2026-12-20T08:00:00Z",
        end: "2026-12-22T08:00:00Z",
      },
      {
        id: "turn-on-helper-update",
        title: { en: "Update Relay on your Mac" },
        text: { en: "A new version of the helper is ready." },
        action: { kind: "updateHelper", label: { en: "Update" } },
      },
    ],
  }),
});
