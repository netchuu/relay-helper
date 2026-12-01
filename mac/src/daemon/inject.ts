import { connect } from "node:net";
import { CHILD_PATH } from "../config.ts";
import {
  askForAccessibility,
  axAllowed,
  type DesktopResult,
  desktopReady,
  desktopSessionWithoutPermission,
  sendToDesktop,
} from "../integrations/claudeDesktop.ts";
import { type IdeResult, isIdeSessionSync, sendToIde } from "../integrations/ideExtension.ts";
import { log } from "../log.ts";
import {
  claudeInFront,
  type Proc,
  PS_SNAPSHOT_ARGS,
  parseProcs,
  snapshotProcs,
  wrapperTtys,
} from "../platform/foreground.ts";
import { platform } from "../platform/index.ts";
import type { TabView, TypingRoute } from "../platform/types.ts";
import type { TypeReply, TypeRequest } from "../shell/ptyShell.ts";
import { cleanTypedText } from "../shell/typedText.ts";
import { type AgentManager, readAgentManager, rowsTitled } from "./agentManager.ts";
import { detectDialog } from "./dialogs.ts";
import {
  type PaneInfo,
  type PaneTarget,
  PartlyTyped,
  paneArrow,
  paneClear,
  paneEnter,
  paneEscape,
  paneInfo,
  paneScreen,
  paneShiftTab,
  paneStash,
  paneTargetOf,
  paneType,
  paneX,
} from "./paneTerminals.ts";
import {
  afterBreak,
  isRule,
  noKeySincePrompt,
  type PromptOptions,
  promptDraft,
  promptHoldsText,
  promptSuggestionRead,
  promptTextRead,
  styledLine,
} from "./promptLine.ts";
import type { SessionRecord } from "./registry.ts";
import {
  noteSuggestionKnown,
  noteSuggestionSeen,
  suggestionKnownOf,
  suggestionSeenOf,
  untypedStopAt,
} from "./suggestionSeen.ts";
import { readTasksPanel, sameCommand, type TasksPanel } from "./tasksPanel.ts";
import { transcriptPathFor } from "./transcript.ts";

export type DeliveryRoute =
  | "pty"
  | "tmux"
  | "wezterm"
  | "kitty"
  | "iterm"
  | "desktop"
  | "ide"
  | "socket"
  | "headless";

/** The Claude Code processes the helper owns (headless.ts): a message for one of their sessions goes to its stdin. */
export interface HeadlessRoute {
  has(sessionId: string): boolean;
  send(sessionId: string, text: string, onLost?: () => void): Promise<void>;
}

export interface DeliveryResult {
  via: DeliveryRoute;
  /** False when the message was typed but never seen to arrive (terminal: Enter pressed twice; app or editor: no transcript). */
  submitted?: false;
}

export class DeliveryError extends Error {}

/** An editor session whose Claude Code panel isn't visible and that has no inbox socket: nothing can take the message. */
export class OpenEditorPanel extends DeliveryError {
  constructor() {
    super("Open the Claude Code panel in your editor on the Mac, then send again");
  }
}

/** A terminal dialog is on the screen: typing now would answer it, so nothing is typed. */
export class DialogOpen extends DeliveryError {
  constructor(readonly title: string) {
    super(`Claude Code is asking something on your computer: ${title}. Answer it, then send again.`);
  }
}

/** A command for the session itself (`/model`) can't go in while the prompt holds text the person typed. */
export class DraftInPrompt extends DeliveryError {}

/** Terminals Relay types into, as opposed to the desktop app, the editor extension and the inbox. */
export type TerminalRoute = "pty" | "tmux" | PaneTarget["kind"] | TypingRoute;

/** Honest provenance line; Claude Code itself frames socket messages as coming from a peer session. */
export const PHONE_PREFIX = "📱 From the user, sent from their phone via Relay:";

export interface DeliverOptions {
  /** The editor extension's own rule (active in the last 8 s): it steps aside then, to the inbox. */
  userTypingNow: boolean;
  preferTyping: boolean;
  locked?: boolean;
  /**
   * Whether the message's UserPromptSubmit hook has arrived (the prompt was submitted). Given, a message typed into a
   * terminal is checked: no hook within `submitWaitMs` and the text still in the prompt, Enter is pressed once more.
   */
  submitted?: () => boolean;
  /** How long to wait for the hook before pressing Enter again (SUBMIT_WAIT_MS). */
  submitWaitMs?: number;
  /**
   * Only the session's own terminal (a slash command like `/model` means nothing to the desktop app, the editor or
   * the inbox): none Relay can type into throws a DeliveryError.
   */
  terminalOnly?: boolean;
  /** Processes the helper runs itself: a session among them gets the message on its stdin, before any other route. */
  headless?: HeadlessRoute;
  /** A message to a process the helper runs was answered as delivered, then the process ended without reading it. */
  onLost?: () => void;
}

/** After an Esc Claude Code is still handling the interrupt and loses keys; a message waits for its screen to settle, this long at most. */
export const ESC_WAIT_MAX_MS = 1500;

/** A typed message whose prompt hook hasn't arrived by now is checked, and gets Enter once more. */
export const SUBMIT_WAIT_MS = 4000;

/** When Relay last pressed Esc in a session's terminal (pressEscape). */
const lastEscape = new Map<string, number>();

/** How `deliver` reaches terminals; tests swap them. */
/** The processes of one delivery attempt: read once on first use, then shared by every check. */
export type Procs = () => Promise<Proc[]>;

/** The ttys tmux told while reading a pane's screen, by socket and pane, so asking for one costs nothing more. */
export type PaneTtys = Map<string, string | null>;

export interface TypeOps {
  pty(
    socketPath: string,
    token: string,
    pid: number,
    text: string,
    opts?: { stash?: boolean },
  ): Promise<TypeReply>;
  /** The screen of a chat in a Relay host or `relay wrap`; null when it can't be read (an older `relay shell`). */
  ptyScreen?(socketPath: string, token: string): Promise<string | null>;
  /** The pane's visible text; null when the pane can't be read (it's gone). */
  tmuxScreen(socket: string, pane: string, seen?: PaneTtys): Promise<string | null>;
  tmux(socket: string, pane: string, text: string): Promise<void>;
  /** The tty of the pane's own terminal; null when tmux can't tell. Absent: the pane isn't checked against the process. */
  tmuxPaneTty?(socket: string, pane: string, seen?: PaneTtys): Promise<string | null>;
  /** WezTerm panes and kitty windows (paneTerminals.ts): the pane's text, typing, Enter, and what it tells about itself. */
  paneScreen?(target: PaneTarget): Promise<string | null>;
  paneType?(target: PaneTarget, text: string): Promise<void>;
  paneEnter?(target: PaneTarget): Promise<void>;
  paneStash?(target: PaneTarget): Promise<void>;
  /** Ctrl+C, for a prompt Claude Code put back after a Stop. */
  paneClear?(target: PaneTarget): Promise<void>;
  /** Arrow keys, to move a dialog's cursor. Absent: the route can't answer a dialog. */
  ptyArrow?(socketPath: string, token: string, pid: number, key: "up" | "down"): Promise<TypeReply>;
  tmuxArrow?(socket: string, pane: string, key: "up" | "down"): Promise<void>;
  /** The letter x alone, which stops a task in Claude Code's `/tasks` list. Absent: that route can't stop one. */
  ptyX?(socketPath: string, token: string, pid: number): Promise<TypeReply>;
  tmuxX?(socket: string, pane: string): Promise<void>;
  paneX?(target: PaneTarget): Promise<void>;
  paneArrow?(target: PaneTarget, key: "up" | "down"): Promise<void>;
  arrow?(route: TypingRoute, tty: string, key: "up" | "down"): Promise<boolean>;
  /** Shift+Tab, which cycles Claude Code's permission mode. Absent: the mode can't be switched. */
  ptyShiftTab?(socketPath: string, token: string, pid: number): Promise<TypeReply>;
  /** Ctrl+C, for a prompt Claude Code put back after a Stop. */
  ptyClear?(socketPath: string, token: string, pid: number): Promise<TypeReply>;
  /** Ctrl+S, to set a draft aside on the pty route. */
  ptyStash?(socketPath: string, token: string, pid: number): Promise<TypeReply>;
  /** Esc, to close a dialog. Absent: the route can't close one. */
  ptyEscape?(socketPath: string, token: string, pid: number): Promise<TypeReply>;
  tmuxEscape?(socket: string, pane: string): Promise<void>;
  paneEscape?(target: PaneTarget): Promise<void>;
  /** Shift+Tab in a tab, tmux pane or WezTerm/kitty pane, to switch the permission mode. Absent: that route can't. */
  tmuxShiftTab?(socket: string, pane: string): Promise<void>;
  paneShiftTab?(target: PaneTarget): Promise<void>;
  shiftTab?(route: TypingRoute, tty: string): Promise<boolean>;
  escape?(route: TypingRoute, tty: string): Promise<boolean>;
  paneInfo?(target: PaneTarget): Promise<PaneInfo | null>;
  routes(termProgram: string | null): TypingRoute[];
  ttyOf(pid: number | null, procs?: Procs): Promise<string | null>;
  /** The terminals of the wrappers Claude Code runs under (its own pty), nearest first. */
  wrapperTtysOf?(pid: number, procs?: Procs): Promise<WrapperTty[]>;
  peek(route: TypingRoute, tty: string): Promise<TabView | null>;
  type(route: TypingRoute, tty: string, text: string): Promise<boolean>;
  /** Whether process `pid` is in front in its terminal (`tty` null: tmux) or tab; otherwise keys would reach a shell. */
  inFront(pid: number, tty: string | null, procs?: Procs): Promise<boolean>;
  /** Enter alone, for a message that sat typed and unsent. Absent: no check is made. */
  enterPty?(socketPath: string, token: string, pid: number): Promise<TypeReply>;
  tmuxEnter?(socket: string, pane: string): Promise<void>;
  enter?(route: TypingRoute, tty: string): Promise<boolean>;
  /** Claude Code's stash key (Ctrl+S): puts the prompt's draft aside and brings it back when a message is sent. */
  tmuxStash?(socket: string, pane: string): Promise<void>;
  tmuxClear?(socket: string, pane: string): Promise<void>;
  stash?(route: TypingRoute, tty: string): Promise<boolean>;
  /** Clears the prompt's text (Ctrl+C), for a prompt Claude Code put back after a Stop. */
  clear?(route: TypingRoute, tty: string): Promise<boolean>;
  sleep?(ms: number): Promise<void>;
  /** Whether no key was pressed at this Mac since the session's prompt was last submitted. Absent: false. */
  noKeySincePrompt?(sessionId: string): boolean;
  /** The clock, in ms. Absent: `Date.now`. */
  now?(): number;
  /** The desktop app and editor routes. Absent: the real ones. */
  gui?: GuiOps;
}

/** The desktop app and editor routes of `deliver`; tests swap them. */
export interface GuiOps {
  desktopReady(sessionId: string): Promise<boolean>;
  sendToDesktop(sessionId: string, text: string, transcript: string | null): Promise<DesktopResult>;
  isIdeSession(transcript: string | null): boolean;
  axAllowed(): boolean;
  sendToIde(
    sessionId: string,
    text: string,
    transcript: string | null,
    userActive?: boolean,
  ): Promise<IdeResult>;
}

export const defaultGuiOps: GuiOps = {
  desktopReady,
  sendToDesktop,
  isIdeSession: (t) => process.platform === "darwin" && isIdeSessionSync(t),
  axAllowed,
  sendToIde,
};

export const defaultTypeOps: TypeOps = {
  pty: (socketPath, token, pid, text, opts) => typeIntoPty(socketPath, token, pid, text, opts),
  ptyScreen: (socketPath, token) => ptyScreenOf(socketPath, token),
  tmuxScreen,
  tmux: tmuxType,
  tmuxPaneTty,
  paneScreen,
  paneType: (target, text) => paneType(target, text, splitAttachmentPaths),
  paneEnter,
  paneStash,
  paneClear,
  paneArrow,
  paneInfo,
  routes: (t) => platform.typing.routes(t),
  ttyOf,
  wrapperTtysOf,
  peek: (route, tty) => platform.typing.peek(route, tty),
  type: (route, tty, text) => platform.typing.type(route, tty, text),
  inFront: claudeInFront,
  enterPty: (socketPath, token, pid) => requestPty(socketPath, { token, pid, key: "enter" }),
  tmuxEnter,
  tmuxStash,
  tmuxClear,
  ptyArrow: (socketPath, token, pid, key) => requestPty(socketPath, { token, pid, key }),
  tmuxArrow,
  ptyX: (socketPath, token, pid) => requestPty(socketPath, { token, pid, key: "x" }),
  tmuxX,
  paneX,
  ptyEscape: (socketPath, token, pid) => requestPty(socketPath, { token, pid, key: "escape" }),
  ptyClear: (socketPath, token, pid) => requestPty(socketPath, { token, pid, key: "clear" }),
  ptyStash: (socketPath, token, pid) => requestPty(socketPath, { token, pid, key: "stash" }),
  ptyShiftTab: (socketPath, token, pid) => requestPty(socketPath, { token, pid, key: "shiftTab" }),
  tmuxEscape,
  paneEscape,
  tmuxShiftTab,
  paneShiftTab,
  shiftTab: (route, tty) => platform.typing.key(route, tty, "shiftTab"),
  escape: (route, tty) => platform.typing.key(route, tty, "escape"),
  arrow: (route, tty, key) => platform.typing.key(route, tty, key),
  enter: (route, tty) => platform.typing.key(route, tty, "enter"),
  stash: (route, tty) => platform.typing.key(route, tty, "stash"),
  clear: (route, tty) => platform.typing.key(route, tty, "clear"),
  sleep: (ms) => Bun.sleep(ms),
  noKeySincePrompt: (sessionId) => noKeySincePrompt(sessionId, platform.typing.keyIdleSeconds?.() ?? null),
};

/**
 * Whether a message may go through the inbox socket. Claude Code's daemon holds a message from the socket as one from
 * an unidentified session and never gives it to the model, so a background session is reached only by typing.
 */
export function inboxUsable(s: Pick<SessionRecord, "kind" | "socketPath">): boolean {
  return !!s.socketPath && s.kind !== "background";
}

/**
 * Delivers free text from the phone into a session: its own terminal (at once, whatever is in the prompt), then the
 * desktop app, then the inbox socket. The text is cleaned first; Relay presses Enter itself.
 */
export async function deliver(
  session: SessionRecord,
  raw: string,
  opts: DeliverOptions,
  ops: TypeOps = defaultTypeOps,
): Promise<DeliveryResult> {
  const text = cleanTypedText(raw);
  if (opts.headless?.has(session.id)) {
    if (opts.terminalOnly) throw new DeliveryError("This session runs in Relay, without a terminal.");
    await opts.headless.send(session.id, text, opts.onLost).catch((err) => {
      throw new DeliveryError(err instanceof Error ? err.message : "the session didn't take the message");
    });
    return { via: "headless" };
  }
  let noPanel = false;
  // macOS hides the desktop app's and the editor's windows while the Mac is locked, so they can't be typed into.
  let hidden = false;
  if (opts.preferTyping) {
    await settleAfterEscape(session, ops);
    const typed = await typeIntoTerminal(session, text, opts, ops);
    if (typed) {
      const submitted = await confirmSubmitted(session, text, typed.route, opts, ops, typed.cleared);
      const unsent = submitted === false || (typed.partial && submitted !== true);
      return unsent ? { via: typed.route, submitted: false } : { via: typed.route };
    }
    if (opts.terminalOnly) throw new DeliveryError("Relay can't type into this session's terminal.");
    if (desktopSessionWithoutPermission(session.id)) {
      const asked = askForAccessibility();
      if (asked !== "skipped") log.info("accessibility", { result: asked, for: session.id });
    }
    const gui = ops.gui ?? defaultGuiOps;
    if (await gui.desktopReady(session.id)) {
      if (opts.locked) hidden = true;
      else {
        const result = await gui.sendToDesktop(session.id, text, transcriptPathFor(session));
        log.info("desktop route", { sessionId: session.id, result });
        if (result === "sent") return { via: "desktop" };
        if (result === "unconfirmed") return { via: "desktop", submitted: false };
        hidden = result === "locked";
        // A draft in the composer, no unique sidebar row, or anything unexpected: the inbox, below.
      }
    }
    const transcript = transcriptPathFor(session);
    if (gui.isIdeSession(transcript)) {
      if (!gui.axAllowed()) {
        const asked = askForAccessibility();
        if (asked !== "skipped") log.info("accessibility", { result: asked, for: session.id });
      } else if (opts.locked) hidden = true;
      else {
        const result = await gui.sendToIde(session.id, text, transcript, opts.userTypingNow);
        log.info("ide route", { sessionId: session.id, result });
        if (result === "sent") return { via: "ide" };
        if (result === "unconfirmed") return { via: "ide", submitted: false };
        hidden = hidden || result === "locked";
        noPanel = result === "not-found";
        // Someone's draft, the editor in use, the tab not open, or anything unexpected: the inbox, below.
      }
    }
  }
  if (!session.socketPath || !inboxUsable(session)) {
    if (hidden) throw new DeliveryError("Unlock your Mac to send to the Claude app");
    if (opts.preferTyping && noPanel) throw new OpenEditorPanel();
    if (session.kind === "background")
      throw new DeliveryError(
        "Relay can't type into this background session right now, and Claude Code doesn't deliver messages sent any other way",
      );
    throw new DeliveryError("this session has no inbox socket Relay can reach");
  }
  await postToInbox(session.socketPath, session.socketToken, `${PHONE_PREFIX}\n${text}`);
  return { via: "socket" };
}

/** A message sent right after a Stop waits until the screen stops changing: keys typed into the interrupt get lost. */
async function settleAfterEscape(session: SessionRecord, ops: TypeOps): Promise<void> {
  const at = lastEscape.get(session.id);
  if (at === undefined) return;
  const sleep = ops.sleep ?? Bun.sleep;
  const end = at + ESC_WAIT_MAX_MS;
  const route = routesFor(session, typeWire(ops))[0];
  let before: string | null | undefined;
  for (let polls = 0; polls < ESC_WAIT_MAX_MS / ESC_POLL_MS && Date.now() < end; polls++) {
    const now = route ? ((await route.read().catch(() => null))?.screen ?? null) : null;
    if (now !== null && now === before) return;
    before = now;
    await sleep(Math.min(ESC_POLL_MS, Math.max(0, end - Date.now())));
  }
}

const ESC_POLL_MS = 150;

/** Whether `re` matches the lines under the prompt's bottom rule (the footer), not the conversation above. */
function footerSays(screen: string, re: RegExp): boolean {
  const lines = screen.split("\n").map((l) => styledLine(l).text);
  let rule = -1;
  lines.forEach((l, i) => {
    if (isRule(l)) rule = i;
  });
  return rule >= 0 && re.test(lines.slice(rule + 1).join("\n"));
}

/** How the prompt was cleared for the message: the draft stashed (the prompt was empty), or left in place with the message after it. */
type Cleared = "stash" | "break";

const STUB = /^\[Pasted text #\d+( \+\d+ lines)?\]$/;

/**
 * Whether `draft` (the prompt's text) still holds the whole message that was typed (a long paste shows as a stub).
 * After a stash the prompt is the message alone, so a draft that merely contains it is the person's own; after a
 * break the message is the last line of the prompt.
 */
function holdsMessage(shownDraft: string | null, text: string, cleared?: Cleared): boolean {
  if (!shownDraft) return false;
  const squash = (t: string) => t.replace(/\s+/g, " ").trim();
  const { body, paths } = splitAttachmentPaths(text);
  // A pasted image path shows as "[Image #N]"; compare without the marks.
  const draft = paths.length > 0 ? shownDraft.replace(/\[Image #\d+\]/g, "") : shownDraft;
  const sent = squash(body);
  const shown = squash(draft);
  const stubbed = body.includes("\n") || body.length > STUB_MIN_CHARS;
  if (cleared === "stash") return (sent !== "" && shown === sent) || (stubbed && STUB.test(shown));
  if (cleared === "break") {
    const lines = draft.trimEnd().split("\n");
    const count = body.trim().split("\n").length;
    const tail = squash(lines.slice(-count).join("\n"));
    if (stubbed && STUB.test(shown)) return true;
    return lines.length > count && ((sent !== "" && tail === sent) || (stubbed && STUB.test(tail)));
  }
  if (sent !== "" && shown.includes(sent)) return true;
  // Claude Code shows a long or multi-line paste as a stub; a stub next to other text is the person's own.
  return stubbed && STUB.test(shown);
}

const STUB_MIN_CHARS = 800;

/** Whether the prompt holds exactly this message and nothing else: a copy of it left unsent, not someone's draft. */
function isThisMessage(draft: string, text: string): boolean {
  const squash = (t: string) => t.replace(/\s+/g, " ").trim();
  return squash(text) !== "" && squash(draft) === squash(text);
}

/** The prompt's text after typing; undefined when the route's screen can't be read. */
async function promptAfterTyping(
  session: SessionRecord,
  route: TerminalRoute,
  ops: TypeOps,
): Promise<string | null | undefined> {
  const read = await routesFor(session, typeWire(ops))
    .find((r) => r.kind === route)
    ?.read();
  if (read?.screen == null) return undefined;
  return promptDraft(read.screen);
}

async function pressEnter(session: SessionRecord, route: TerminalRoute, ops: TypeOps): Promise<boolean> {
  try {
    const found = routesFor(session, typeWire(ops)).find((r) => r.kind === route);
    const ready = found ? await found.probe() : null;
    return ready ? await ready.key("enter") : false;
  } catch {
    return false;
  }
}

/** If the prompt hook hasn't arrived, presses Enter once more when the text still sits in the prompt (or can't be read). */
async function confirmSubmitted(
  session: SessionRecord,
  text: string,
  route: TerminalRoute,
  opts: DeliverOptions,
  ops: TypeOps,
  cleared?: Cleared,
): Promise<boolean | null> {
  const { submitted } = opts;
  if (!submitted || !ops.sleep) return null;
  const waitFor = async (): Promise<boolean> => {
    const until = Date.now() + (opts.submitWaitMs ?? SUBMIT_WAIT_MS);
    while (Date.now() < until) {
      if (submitted()) return true;
      await ops.sleep?.(Math.min(100, Math.max(0, until - Date.now())));
    }
    return submitted();
  };
  if (await waitFor()) return true;
  // A command may open a menu or print and settle without a prompt hook; the send watch decides, not a second Enter.
  if (text.startsWith("/")) return null;
  const shown = await promptAfterTyping(session, route, ops);
  // Unreadable, or the text is gone (the hook was late): nothing to press.
  if (shown === undefined || !holdsMessage(shown, text, cleared)) return null;
  log.warn("typed message not submitted, pressing Enter again", { sessionId: session.id, route });
  if (!(await pressEnter(session, route, ops))) return null;
  if (await waitFor()) return true;
  const after = await promptAfterTyping(session, route, ops);
  if (holdsMessage(after ?? null, text, cleared)) {
    log.warn("typed message still unsent", { sessionId: session.id, route });
    return false;
  }
  return null;
}

/**
 * A tab's text has no attributes, so the grey suggestion is told from typing by what the prompt showed when the
 * session went idle, or by no key pressed at this Mac since the prompt was submitted.
 */
function plainOpts(sessionId: string, route: { plainText?: boolean }, ops: TypeOps): PromptOptions {
  if (!route.plainText) return {};
  const seen = suggestionSeenOf(sessionId);
  const known = suggestionKnownOf(sessionId);
  const typed = draftKept.get(sessionId);
  return {
    ...(typed === undefined ? {} : { typed }),
    noKeySincePrompt: ops.noKeySincePrompt?.(sessionId) === true,
    ...(seen === undefined ? {} : { seen }),
    ...(known === undefined ? {} : { known }),
  };
}

/** What a `/model` left on the screen: nothing to answer, the cache question answered, or some other question. */
export type ModelSwitchAnswer = "none" | "confirmed" | "other";

const MODEL_QUESTION = /^\s*Switch model\?\s*$/m;
const MODEL_QUESTION_YES = /^\s*(?:❯\s*)?1\.\s+Yes, switch to (.+?)\s*$/m;
const MODEL_DONE = /^\s*⎿\s+(?:Set|Kept) model/m;
/** Any list Claude Code asks to be answered with Enter: a picker, a trust or permission question. */
const ASKING = /Enter to (?:confirm|save|select)|Esc to cancel/;

/** Whether the question's model (`Sonnet 5.5`) is the one asked for (`sonnet`, `claude-sonnet-5-5`, `sonnet[1m]`). */
function sameModel(asked: string, shown: string): boolean {
  const wanted = asked.trim().toLowerCase();
  if (wanted === "default") return /\(default\)\s*$/i.test(shown);
  const family = shown.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  return family !== "" && wanted.includes(family);
}

function countModelResults(screen: string): number {
  return [...screen.matchAll(new RegExp(MODEL_DONE.source, "gm"))].length;
}

/** How many `Set model` / `Kept model` lines the session's screen shows now; read before `/model` is typed. */
export async function modelResultsOnScreen(
  session: SessionRecord,
  ops: TypeOps = defaultTypeOps,
): Promise<number> {
  for (const route of routesFor(session, typeWire(ops))) {
    const screen = (await route.read().catch(() => null))?.screen;
    if (screen != null) return countModelResults(screen);
  }
  return 0;
}

/** Accepts Claude Code's "Switch model?" for the very model asked; any other question is left ("other"). */
export async function confirmModelSwitch(
  session: SessionRecord,
  route: DeliveryRoute,
  model: string,
  ops: TypeOps = defaultTypeOps,
  resultsBefore = 0,
  waitMs = MODEL_QUESTION_WAIT_MS,
): Promise<ModelSwitchAnswer> {
  const sleep = ops.sleep;
  if (!sleep) return "none";
  const found = routesFor(session, typeWire(ops)).find((r) => r.kind === route);
  if (!found) return "none";
  const until = Date.now() + waitMs;
  for (;;) {
    const screen = (await found.read())?.screen;
    if (screen == null) return "none";
    // Only the bottom of the screen: the history may hold an answered question.
    const tail = screen.trimEnd().split("\n").slice(-14).join("\n");
    if (MODEL_QUESTION.test(tail)) {
      const yes = MODEL_QUESTION_YES.exec(tail);
      if (!yes?.[1] || !sameModel(model, yes[1])) return "other";
      const ready = await found.probe();
      if (!ready || !(await ready.key("enter").catch(() => false))) return "other";
      return "confirmed";
    }
    if (ASKING.test(tail)) return "other";
    // Earlier switches stay in the history: only a result that wasn't on the screen before typing counts.
    if (countModelResults(screen) > resultsBefore || Date.now() >= until) return "none";
    await sleep(MODEL_QUESTION_POLL_MS);
  }
}

/** How long `/model` is watched for its question, and how often the screen is read meanwhile. */
const MODEL_QUESTION_WAIT_MS = 3000;
const MODEL_QUESTION_POLL_MS = 250;

/**
 * Types into the session's own terminal at once; null when none is reachable. Every message is typed after Claude
 * Code's stash key (Ctrl+S), which sets a draft aside, brings it back once the message is sent, and does nothing on an
 * empty prompt or a suggestion. Only a held stash on an empty prompt is left alone: the key would bring it back.
 */
async function typeIntoTerminal(
  session: SessionRecord,
  text: string,
  opts: DeliverOptions,
  ops: TypeOps,
): Promise<{ route: TerminalRoute; partial?: true; cleared?: Cleared } | null> {
  for (const route of routesFor(session, typeWire(ops))) {
    const ready = await route.probe();
    if (!ready) continue;
    // The pty probe has no screen of its own: read it for this check.
    const seen =
      ready.screen ??
      (route.kind === "pty" ? ((await route.read().catch(() => null))?.screen ?? null) : null);
    const dialog = seen === null ? null : detectDialog(seen);
    if (dialog) throw new DialogOpen(dialog.title);
    if (seen !== null && seen.trim() !== "" && promptTextRead(seen) === undefined) {
      throw new DialogOpen("Claude Code's prompt isn't showing");
    }
    // The same message sent again while its unsent copy sits there: press Enter for that copy, don't type another.
    const shown = seen !== null && promptHoldsText(seen) ? promptTextRead(seen) : undefined;
    if (shown && isThisMessage(shown, text) && (await ready.key("enter").catch(() => false))) {
      return { route: route.kind };
    }
    const draft = seen === null ? null : promptDraft(seen);
    // Refusing a command is the one delivery check that still tells a grey suggestion from typing on a plain-text tab.
    if (opts.terminalOnly && seen !== null && promptDraft(seen, plainOpts(session.id, route, ops)) !== null)
      throw new DraftInPrompt("there is text in the prompt");
    let body = text;
    let cleared: Cleared | undefined;
    // Claude Code's own put-back prompt is cleared, not stashed: a stash would bring it back after every message.
    const putBackText = putBack.get(session.id);
    const isPutBack = draft !== null && draft.replace(/\s+/g, " ").trim() === putBackText;
    const stashHeld = seen !== null && footerSays(seen, /draft stashed/);
    if (isPutBack && (await emptied(session, route, ready, ops, "clear"))) {
      putBack.delete(session.id);
      draftKept.delete(session.id);
    } else if (stashHeld) {
      // A held stash comes back on another Ctrl+S: leave it, and type after a break if the prompt shows text.
      if (draft && !opts.terminalOnly) {
        body = afterBreak(text);
        cleared = "break";
      }
    } else if (route.kind !== "pty") {
      // A `relay shell` or `relay wrap` host presses the stash key itself, in the same request as the text.
      if (draft) {
        if (await emptied(session, route, ready, ops, "stash")) {
          cleared = "stash";
          // A grey suggestion reads as a draft on a plain-text tab: only text the tab's own checks call a draft is kept.
          const typedDraft = route.plainText
            ? promptDraft(seen ?? "", plainOpts(session.id, route, ops))
            : null;
          if (typedDraft !== null) draftKept.set(session.id, typedDraft.replace(/\s+/g, " ").trim());
        } else {
          body = afterBreak(text);
          cleared = "break";
        }
      } else await ready.key("stash").catch(() => false);
    } else cleared = "stash";
    if (route.plainText) phoneTyped.set(session.id, text.replace(/\s+/g, " ").trim());
    const outcome = await ready.type(body, { stash: !stashHeld });
    if (outcome === "sent") return { route: route.kind, ...(cleared ? { cleared } : {}) };
    if (outcome === "partial") return { route: route.kind, partial: true, ...(cleared ? { cleared } : {}) };
    log.info("typing failed", { sessionId: session.id, route: route.kind });
  }
  return null;
}

/**
 * Presses `key` and waits for the prompt to be empty (a Claude Code without the key, or a lost key, leaves the draft
 * there, and the message would run into it); a route with no screen to read is taken at its word.
 */
async function emptied(
  session: SessionRecord,
  route: ReplyRoute,
  ready: ReplyReady,
  ops: TypeOps,
  key: "stash" | "clear",
): Promise<boolean> {
  if (!(await ready.key(key).catch(() => false))) return false;
  for (let waited = 0; waited < STASH_WAIT_MAX_MS; waited += STASH_POLL_MS) {
    await (ops.sleep ?? Bun.sleep)(STASH_POLL_MS);
    const after = await route.read().catch(() => null);
    if (after?.screen == null) return true;
    // A tab with no attributes can't tell a suggestion Ctrl+S leaves from a draft that stayed: take the key at its word.
    if (key === "stash" && route.plainText) return true;
    if (promptDraft(after.screen, key === "clear" ? plainOpts(session.id, route, ops) : {}) === null)
      return true;
  }
  return false;
}

const STASH_POLL_MS = 50;
const STASH_WAIT_MAX_MS = 300;

/** Per session, the draft a stash put back in a tab that can't tell it from a suggestion: it is typed text. */
const draftKept = new Map<string, string>();

/** A Stop makes Claude Code put the interrupted prompt back in the box: in a plain-text tab it is typed text, not a suggestion. */
export function notePutBack(sessionId: string, prompt: string | null): void {
  const text = (prompt ?? "").replace(PHONE_PREFIX, "").replace(/\s+/g, " ").trim();
  if (!text) return;
  draftKept.set(sessionId, text);
  putBack.set(sessionId, text);
}

/** Per session, the prompt Claude Code put back after a Stop, until it is cleared or the person submits. */
const putBack = new Map<string, string>();

export function clearDraftKept(sessionId: string): void {
  draftKept.delete(sessionId);
  putBack.delete(sessionId);
  phoneTyped.delete(sessionId);
}

/** Per session, the last message the phone typed into a tab; its own submit must not forget the kept draft. */
const phoneTyped = new Map<string, string>();

/** Any submit but the phone's own sends or replaces the person's draft: it is no longer typed text to tell apart. */
export function draftSubmitted(sessionId: string, prompt: string): void {
  const sent = prompt.replace(/\s+/g, " ").trim();
  const own = phoneTyped.get(sessionId) === sent;
  phoneTyped.delete(sessionId);
  if (!own) {
    draftKept.delete(sessionId);
    putBack.delete(sessionId);
  }
}

type KeyName = "enter" | "escape" | "stash" | "clear" | "up" | "down" | "x" | "shiftTab";

/** What a route does with a message: typed whole, typed in part (text went in, then a step failed), or not at all. */
type TypeOutcome = "sent" | "partial" | "failed";

/** A route whose session is reachable and whose Claude Code is in front; only then can it type or press a key. */
interface ReplyReady {
  /** The prompt's screen; null when it can't be read. */
  screen: string | null;
  /** `stash: false` keeps a relay host from pressing its stash key first. */
  type(text: string, opts?: { stash?: boolean }): Promise<TypeOutcome>;
  key(key: KeyName): Promise<boolean>;
}

/** One way into a session's own terminal. */
interface ReplyRoute {
  kind: TerminalRoute;
  /** The screen has no attributes, so a suggestion can't be told from typing without the keyboard's idle time. */
  plainText: boolean;
  /** Ready when the session is reachable here and Claude Code is the program in front; null otherwise. */
  probe(): Promise<ReplyReady | null>;
  /** The screen alone, without the in-front check; null when this route has none to read. */
  read(): Promise<{ screen: string | null } | null>;
}

/** The transports the routes use. TypeOps and KeyOps each fill the ones they have; a missing one fails closed. */
interface Wire {
  ptyType?: TypeOps["pty"];
  ptyKey?(socketPath: string, token: string, pid: number, key: KeyName): Promise<TypeReply>;
  ptyScreen?: TypeOps["ptyScreen"];
  tmuxScreen?: TypeOps["tmuxScreen"];
  tmuxType?(socket: string, pane: string, text: string): Promise<void>;
  tmuxKey?(socket: string, pane: string, key: KeyName): Promise<void>;
  tmuxPaneTty?: TypeOps["tmuxPaneTty"];
  paneScreen?: TypeOps["paneScreen"];
  paneType?: TypeOps["paneType"];
  paneKey?(target: PaneTarget, key: KeyName): Promise<void>;
  paneInfo?: TypeOps["paneInfo"];
  tabRoutes(termProgram: string | null): TypingRoute[];
  tabPeek?: TypeOps["peek"];
  tabType?: TypeOps["type"];
  tabKey?(route: TypingRoute, tty: string, key: KeyName): Promise<boolean>;
  ttyOf: TypeOps["ttyOf"];
  wrapperTtysOf?(pid: number): Promise<WrapperTty[]>;
  inFront(pid: number, tty: string | null): Promise<boolean>;
}

/** One wire per delivery attempt: its checks share one `ps` snapshot and the tty tmux told with the screen. */
function typeWire(ops: TypeOps): Wire {
  let snapshot: Promise<Proc[]> | undefined;
  const procs: Procs = () => (snapshot ??= snapshotProcs());
  const seen: PaneTtys = new Map();
  return {
    ptyType: ops.pty,
    ptyScreen: ops.ptyScreen,
    ptyKey: (socketPath, token, pid, key) =>
      key === "enter" && ops.enterPty
        ? ops.enterPty(socketPath, token, pid)
        : (key === "up" || key === "down") && ops.ptyArrow
          ? ops.ptyArrow(socketPath, token, pid, key)
          : key === "escape" && ops.ptyEscape
            ? ops.ptyEscape(socketPath, token, pid)
            : key === "clear" && ops.ptyClear
              ? ops.ptyClear(socketPath, token, pid)
              : key === "stash" && ops.ptyStash
                ? ops.ptyStash(socketPath, token, pid)
                : key === "x" && ops.ptyX
                  ? ops.ptyX(socketPath, token, pid)
                  : Promise.reject(new DeliveryError("no such key")),
    tmuxScreen: (socket, pane) => ops.tmuxScreen(socket, pane, seen),
    tmuxType: ops.tmux,
    tmuxKey: async (socket, pane, key) => {
      if (key === "escape") {
        if (!ops.tmuxEscape) throw new DeliveryError("no such key");
        await ops.tmuxEscape(socket, pane);
        return;
      }
      if (key === "up" || key === "down") {
        if (!ops.tmuxArrow) throw new DeliveryError("no such key");
        await ops.tmuxArrow(socket, pane, key);
        return;
      }
      const press =
        key === "enter"
          ? ops.tmuxEnter
          : key === "shiftTab"
            ? ops.tmuxShiftTab
            : key === "stash"
              ? ops.tmuxStash
              : key === "clear"
                ? ops.tmuxClear
                : key === "x"
                  ? ops.tmuxX
                  : undefined;
      if (!press) throw new DeliveryError("no such key");
      await press(socket, pane);
    },
    tmuxPaneTty:
      ops.tmuxPaneTty && ((socket, pane) => ops.tmuxPaneTty?.(socket, pane, seen) ?? Promise.resolve(null)),
    paneScreen: ops.paneScreen,
    paneType: ops.paneType,
    paneKey: async (target, key) => {
      if (key === "escape") {
        if (!ops.paneEscape) throw new DeliveryError("no such key");
        await ops.paneEscape(target);
        return;
      }
      if (key === "up" || key === "down") {
        if (!ops.paneArrow) throw new DeliveryError("no such key");
        await ops.paneArrow(target, key);
        return;
      }
      const press =
        key === "enter"
          ? ops.paneEnter
          : key === "shiftTab"
            ? ops.paneShiftTab
            : key === "stash"
              ? ops.paneStash
              : key === "clear"
                ? ops.paneClear
                : key === "x"
                  ? ops.paneX
                  : undefined;
      if (!press) throw new DeliveryError("no such key");
      await press(target);
    },
    paneInfo: ops.paneInfo,
    tabRoutes: ops.routes,
    tabPeek: ops.peek,
    tabType: ops.type,
    tabKey: async (route, tty, key) =>
      key === "enter" && ops.enter
        ? ops.enter(route, tty)
        : key === "stash" && ops.stash
          ? ops.stash(route, tty)
          : key === "clear" && ops.clear
            ? ops.clear(route, tty)
            : key === "escape" && ops.escape
              ? ops.escape(route, tty)
              : key === "shiftTab" && ops.shiftTab
                ? ops.shiftTab(route, tty)
                : (key === "up" || key === "down") && ops.arrow
                  ? ops.arrow(route, tty, key)
                  : false,
    ttyOf: (pid) => ops.ttyOf(pid, procs),
    wrapperTtysOf: ops.wrapperTtysOf && ((pid) => ops.wrapperTtysOf?.(pid, procs) ?? Promise.resolve([])),
    inFront: (pid, tty) => ops.inFront(pid, tty, procs),
  };
}

function keyWire(ops: KeyOps): Wire {
  return {
    ptyScreen: ops.ptyScreen,
    tmuxScreen: ops.tmuxScreen,
    paneScreen: ops.paneScreen,
    ptyKey: (socketPath, token, pid, key) =>
      key === "escape" ? ops.pty(socketPath, token, pid) : Promise.reject(new DeliveryError("no such key")),
    tmuxKey: async (socket, pane, key) => {
      if (key !== "escape") throw new DeliveryError("no such key");
      await ops.tmux(socket, pane);
    },
    tmuxPaneTty: ops.tmuxPaneTty,
    paneKey: async (target, key) => {
      if (key !== "escape" || !ops.pane) throw new DeliveryError("no such key");
      await ops.pane(target);
    },
    paneInfo: ops.paneInfo,
    tabRoutes: ops.routes,
    tabPeek: ops.peek,
    tabKey: async (route, tty, key) => (key === "escape" ? ops.app(route, tty) : false),
    ttyOf: ops.ttyOf,
    wrapperTtysOf: ops.wrapperTtysOf,
    inFront: ops.inFront ?? (async () => false),
  };
}

interface HiddenRoute {
  can(s: SessionRecord): boolean;
  open(sessionId: string): Promise<{ socket: string; token: string } | null>;
  peek(sessionId: string): { socket: string; token: string } | null;
  touchSocket(socket: string): boolean;
}
let hiddenAttach: HiddenRoute | null = null;
/** The daemon says how to open the helper's own `claude attach` for a session Claude Code's daemon holds. */
export function setHiddenAttach(h: HiddenRoute | null): void {
  hiddenAttach = h;
}

// Which routes exist needs no I/O, so the reply and model flags can read it.
function routesFor(session: SessionRecord, wire: Wire): ReplyRoute[] {
  const routes: ReplyRoute[] = [];
  const guarded = async <T>(fn: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await fn();
    } catch {
      return fallback;
    }
  };
  // A session Claude Code's daemon holds that no wrap shows: the helper opens its own `claude attach` when it types.
  const hidden = !session.ptySocket && hiddenAttach?.can(session) ? hiddenAttach : null;
  if (session.ptySocket || hidden) {
    const pid = session.pid ?? 0;
    const target = async (): Promise<{ socket: string; token: string } | null> =>
      session.ptySocket
        ? { socket: session.ptySocket, token: session.ptyToken ?? "" }
        : ((await hidden?.open(session.id).catch(() => null)) ?? null);
    routes.push({
      kind: "pty",
      plainText: false,
      read: async () => {
        const read = wire.ptyScreen;
        // Reading never opens a hidden client: only typing and keys do.
        const t = session.ptySocket ? await target() : (hidden?.peek(session.id) ?? null);
        const screen = read && t?.token ? await guarded(() => read(t.socket, t.token), null) : null;
        return screen === null ? null : { screen };
      },
      // `relay shell` checks for itself that Claude Code is in front of its terminal.
      probe: async () => {
        if (!hidden && (!session.ptyToken || !session.pid)) return null;
        const t = await target();
        if (!t) return null;
        hiddenAttach?.touchSocket(t.socket);
        return {
          screen: null,
          type: async (text, typeOpts) => {
            let reply: TypeReply | null = null;
            try {
              reply = (await wire.ptyType?.(t.socket, t.token, pid, text, typeOpts)) ?? null;
            } catch {
              // the tab is gone; try the next route
            }
            if (reply?.ok) return "sent";
            if (reply && !reply.ok && reply.reason === "typed_not_sent") return "partial";
            return "failed";
          },
          // A `relay shell` from before key requests answers bad_request (no text): the next route.
          key: (key) =>
            guarded(async () => (await wire.ptyKey?.(t.socket, t.token, pid, key))?.ok === true, false),
        };
      },
    });
  }
  if (session.tmuxPane && session.tmuxSocket) {
    const { tmuxSocket: socket, tmuxPane: pane } = session;
    routes.push({
      kind: "tmux",
      plainText: false,
      read: async () => {
        const read = wire.tmuxScreen;
        const screen = read ? await guarded(() => read(socket, pane), null) : null;
        return screen === null ? null : { screen };
      },
      probe: async () => {
        const screen = wire.tmuxScreen ? await wire.tmuxScreen(socket, pane) : null;
        if (wire.tmuxScreen && screen === null) return null;
        if (!(await claudeIsInFrontInPane(session, wire))) return null;
        return {
          screen,
          type: async (text, typeOpts) => {
            try {
              await wire.tmuxType?.(socket, pane, text);
              return wire.tmuxType ? "sent" : "failed";
            } catch (err) {
              return err instanceof PartlyTyped ? "partial" : "failed";
            }
          },
          key: (key) =>
            guarded(async () => {
              if (!wire.tmuxKey) return false;
              await wire.tmuxKey(socket, pane, key);
              return true;
            }, false),
        };
      },
    });
  }
  const target = paneTargetOf(session);
  if (target) {
    routes.push({
      kind: target.kind,
      plainText: false,
      read: async () => {
        const read = wire.paneScreen;
        const screen = read ? await guarded(() => read(target), null) : null;
        return screen === null ? null : { screen };
      },
      probe: async () => {
        const screen = wire.paneScreen ? await wire.paneScreen(target) : null;
        if (wire.paneScreen && screen === null) return null;
        if (!(await claudeIsInPaneTerminal(session, target, wire))) return null;
        return {
          screen,
          type: async (text, typeOpts) => {
            if (!wire.paneType) return "failed";
            try {
              await wire.paneType(target, text);
              return "sent";
            } catch (err) {
              return err instanceof PartlyTyped ? "partial" : "failed";
            }
          },
          key: (key) =>
            guarded(async () => {
              if (!wire.paneKey) return false;
              await wire.paneKey(target, key);
              return true;
            }, false),
        };
      },
    });
  }
  for (const app of wire.tabRoutes(session.terminal)) {
    routes.push({
      kind: app,
      plainText: true,
      read: async () => {
        const peek = wire.tabPeek;
        if (!peek) return null;
        const { ttys } = await candidateTtys(session, wire);
        for (const { tty } of ttys) {
          const tab = await guarded(() => peek(app, tty), null);
          if (!tab) continue;
          foundTty.set(session.id, tty);
          return { screen: tab.screen };
        }
        return null;
      },
      probe: async () => {
        const { ttys, missing } = await candidateTtys(session, wire);
        const failed = [...missing];
        // The next tab, from `from`, that exists and has this session's Claude Code in front: the remembered tab may
        // run another session now, and a suspended Claude Code leaves the tab to vim or the shell.
        const scan = async (from: number): Promise<{ at: number; tty: string; tab: TabView } | null> => {
          for (let at = from; at < ttys.length; at++) {
            const { tty, by } = ttys[at] as (typeof ttys)[number];
            let tab: TabView = { screen: null, front: true };
            if (wire.tabPeek) {
              const peeked = await wire.tabPeek(app, tty);
              if (!peeked) {
                failed.push(`${app} has no tab on ${tty} (from the ${by})`);
                continue;
              }
              tab = peeked;
              foundTty.set(session.id, tty);
            }
            if (await claudeIsInFront(session, tty, wire)) return { at, tty, tab };
          }
          return null;
        };
        const first = await scan(0);
        if (!first) {
          if (wire.tabPeek) {
            foundTty.delete(session.id);
            log.info("no terminal tab for the session", {
              sessionId: session.id,
              pid: session.pid,
              tried: failed,
            });
          }
          return null;
        }
        return {
          screen: first.tab.screen,
          type: async (text) => ((await wire.tabType?.(app, first.tty, text)) === true ? "sent" : "failed"),
          // A key that doesn't land goes to the next tab in front, as the earlier tabs may be stale.
          key: async (key) => {
            for (let found: typeof first | null = first; found; found = await scan(found.at + 1)) {
              if (await guarded(async () => (await wire.tabKey?.(app, found.tty, key)) === true, false))
                return true;
            }
            return false;
          },
        };
      },
    });
  }
  return routes;
}

/**
 * The kinds of terminal route the session has, without probing anything. A session that never named its terminal
 * is still typed into when its tab is found, but `promised` (what the reply flag says) counts tabs only for a named one.
 */
export function terminalRoutesOf(session: SessionRecord, opts: { promised?: boolean } = {}): TerminalRoute[] {
  return routesFor(session, typeWire(defaultTypeOps))
    .filter((r) => !opts.promised || !r.plainText || session.terminal !== null)
    .map((r) => r.kind);
}

/**
 * Whether the session's Claude Code is the program in front of its terminal (TypeOps.inFront). Logs when it isn't:
 * the message then goes on to the next route, the inbox at the latest.
 */
async function claudeIsInFront(
  session: SessionRecord,
  tty: string | null,
  ops: Pick<TypeOps, "inFront">,
  what = "typing",
): Promise<boolean> {
  const front = session.pid ? await ops.inFront(session.pid, tty).catch(() => false) : false;
  if (!front)
    log.info(`not ${what}: Claude Code isn't the program in front of its terminal`, {
      sessionId: session.id,
      pid: session.pid,
      tty,
    });
  return front;
}

/** Whether the session's Claude Code is the foreground program on its stored tmux pane's tty (a resume elsewhere differs). */
async function claudeIsInFrontInPane(
  session: SessionRecord,
  ops: Pick<TypeOps, "tmuxPaneTty" | "ttyOf" | "inFront">,
): Promise<boolean> {
  if (!session.tmuxSocket || !session.tmuxPane || !session.pid) return false;
  if (ops.tmuxPaneTty) {
    const [paneTty, procTty] = await Promise.all([
      ops.tmuxPaneTty(session.tmuxSocket, session.tmuxPane).catch(() => null),
      ops.ttyOf(session.pid).catch(() => null),
    ]);
    if (!sameTty(paneTty, procTty)) {
      log.info("not typing into tmux: Claude Code isn't running in that pane", {
        sessionId: session.id,
        pid: session.pid,
        paneTty,
        procTty,
      });
      return false;
    }
  }
  return ops.inFront(session.pid, null).catch(() => false);
}

/** Whether the session's Claude Code is the foreground program in its WezTerm pane or kitty window. */
async function claudeIsInPaneTerminal(
  session: SessionRecord,
  target: PaneTarget,
  ops: Pick<TypeOps, "paneInfo" | "ttyOf" | "inFront">,
): Promise<boolean> {
  if (!session.pid || !ops.paneInfo) return false;
  const [info, procTty] = await Promise.all([
    ops.paneInfo(target).catch(() => null),
    ops.ttyOf(session.pid).catch(() => null),
  ]);
  const inPane = info
    ? info.tty !== undefined
      ? sameTty(info.tty, procTty)
      : (info.pids ?? []).includes(session.pid)
    : false;
  if (!inPane) {
    log.info(`not typing into ${target.kind}: Claude Code isn't running in that pane`, {
      sessionId: session.id,
      pid: session.pid,
    });
    return false;
  }
  return ops.inFront(session.pid, null).catch(() => false);
}

/** The tty a session's tab was last found by, so the follow-up checks (Enter, the prompt's text) use the same one. */
const foundTty = new Map<string, string>();

/** The ttys a session may be in, in order: its process's, the last one typed into, then its background host's tab. */
export async function candidateTtys(
  session: SessionRecord,
  ops: Pick<TypeOps, "ttyOf" | "wrapperTtysOf">,
): Promise<{ ttys: { tty: string; by: string }[]; missing: string[] }> {
  const ttys: { tty: string; by: string }[] = [];
  const missing: string[] = [];
  const add = (tty: string | null, by: string) => {
    if (tty && !ttys.some((t) => t.tty === tty)) ttys.push({ tty, by });
  };
  const own = await ops.ttyOf(session.pid);
  add(own, "process");
  if (!own)
    missing.push(session.pid ? `process ${session.pid} has no terminal (it ended?)` : "no process known");
  if (session.pid && ops.wrapperTtysOf)
    for (const w of await ops.wrapperTtysOf(session.pid).catch(() => [])) add(w.tty, w.by);
  add(foundTty.get(session.id) ?? null, "earlier tab");
  return { ttys, missing };
}

/** The route a message to this session would be typed through right now, without typing; null when there is none. */
export async function typingRouteFor(
  session: SessionRecord,
  ops: TypeOps = defaultTypeOps,
): Promise<TerminalRoute | null> {
  for (const route of routesFor(session, typeWire(ops)))
    if (await route.probe().catch(() => null)) return route.kind;
  return null;
}

/** How long after the Stop a look can still be taken as what the prompt showed when the session went idle. */
const SEEN_WITHIN_MS = 15_000;

/** Moves the cursor of the dialog on screen to `label` and presses Enter: only after reading it again at each step. */
export async function answerScreenDialog(
  session: SessionRecord,
  dialogId: string,
  label: string,
  ops: TypeOps = defaultTypeOps,
): Promise<boolean> {
  const sleep = ops.sleep ?? Bun.sleep;
  for (const route of routesFor(session, typeWire(ops))) {
    const ready = await route.probe().catch(() => null);
    if (!ready) continue;
    const look = async () => {
      const screen = (await route.read().catch(() => null))?.screen;
      const found = typeof screen === "string" ? detectDialog(screen) : null;
      return found?.id === dialogId ? found : null;
    };
    let dialog = await look();
    if (!dialog) return false;
    const target = dialog.options.indexOf(label);
    if (target < 0) return false;
    let pressed = false;
    for (let step = 0; dialog.cursor !== target; step++) {
      if (step > dialog.options.length) return false;
      const at = dialog.cursor;
      if (!(await ready.key(at < target ? "down" : "up"))) {
        if (pressed) return false;
        break;
      }
      pressed = true;
      // The screen redraws a moment after the key.
      await sleep(DIALOG_SETTLE_MS);
      let next = await look();
      if (next && next.cursor === at) {
        await sleep(DIALOG_SETTLE_MS);
        next = await look();
      }
      if (!next || next.cursor === at) return false;
      dialog = next;
    }
    if (dialog.cursor !== target) continue;
    return ready.key("enter").catch(() => false);
  }
  return false;
}

const DIALOG_SETTLE_MS = 120;

export type CloseDialogResult = "closed" | "conflict" | "unavailable";

/** Presses Esc on the dialog on screen: only after reading it again, and only when it is the same one and can be closed. */
export async function closeScreenDialog(
  session: SessionRecord,
  dialogId: string,
  ops: TypeOps = defaultTypeOps,
): Promise<CloseDialogResult> {
  let readable = false;
  for (const route of routesFor(session, typeWire(ops))) {
    const ready = await route.probe().catch(() => null);
    if (!ready) continue;
    const screen = (await route.read().catch(() => null))?.screen;
    if (typeof screen !== "string") continue;
    readable = true;
    const found = detectDialog(screen);
    if (found?.id !== dialogId) return "conflict";
    if (!found.canClose) return "unavailable";
    return (await ready.key("escape").catch(() => false)) ? "closed" : "unavailable";
  }
  return readable ? "conflict" : "unavailable";
}

export interface BackgroundStopAnswer {
  outcome: "stopped" | "finished" | "unreachable";
  /** One plain sentence for the phone. */
  message: string;
}

const NO_TERMINAL = "Relay can't reach Claude Code's terminal. Stop it at the computer.";
const TASK_WORDS = {
  stopped: "Stopped.",
  finished: "It had already finished.",
  covered: "Claude Code is showing a question. Answer it at the computer, then try again.",
  draft: "There is text in Claude Code's prompt. Send or clear it, then try again.",
  notOpened: "Claude Code's task list didn't open. Stop it at the computer.",
  twins: "Two tasks look the same. Stop this one at the computer.",
  notSure: "Relay can't tell which task that is. Stop it at the computer.",
  notStopped: "Claude Code didn't stop it. Stop it at the computer.",
  listOpen: "Claude Code's agent list is still open. Close it at the computer.",
};
const TASKS_SETTLE_MS = 150;
const TASKS_POLLS = 20;

/**
 * Stops the background shell running `command` through Claude Code's `/tasks` list: opens it, moves the cursor to the
 * one row whose command matches (reading the screen again before every key), presses x, and closes the list. A
 * screen it can't match to exactly one task gets no key.
 */
export async function stopBackgroundShell(
  session: SessionRecord,
  command: string,
  ops: TypeOps = defaultTypeOps,
  otherCommands: string[] = [],
): Promise<BackgroundStopAnswer> {
  const sleep = ops.sleep ?? Bun.sleep;
  const answer = (outcome: BackgroundStopAnswer["outcome"], message: string) => ({ outcome, message });
  for (const route of routesFor(session, typeWire(ops))) {
    const ready = await route.probe().catch(() => null);
    if (!ready) continue;
    const read = async () => {
      const screen = (await route.read().catch(() => null))?.screen;
      return typeof screen === "string" ? screen : null;
    };
    const first = await read();
    if (first === null) continue;
    if (detectDialog(first) || readTasksPanel(first) || promptTextRead(first) === undefined)
      return answer("unreachable", TASK_WORDS.covered);
    if (promptDraft(first, plainOpts(session.id, route, ops))) return answer("unreachable", TASK_WORDS.draft);
    if ((await ready.type("/tasks", { stash: false })) !== "sent")
      return answer("unreachable", TASK_WORDS.notOpened);
    const panelNow = async () => {
      for (let i = 0; i < TASKS_POLLS; i++) {
        await sleep(TASKS_SETTLE_MS);
        const screen = await read();
        const panel = screen === null ? null : readTasksPanel(screen);
        if (panel) return panel;
      }
      return null;
    };
    try {
      const opened = await panelNow();
      if (!opened) return answer("unreachable", TASK_WORDS.notOpened);
      return await stopInPanel(opened, command, ready, read, sleep, otherCommands);
    } finally {
      for (let i = 0; i < 3; i++) {
        const screen = await read();
        if (screen === null || !readTasksPanel(screen)) break;
        await ready.key("escape").catch(() => false);
        await sleep(TASKS_SETTLE_MS);
      }
    }
  }
  return answer("unreachable", NO_TERMINAL);
}

/** The ids Claude Code gives tasks are short letters and digits; anything else is never typed into a prompt. */
const TASK_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The one request the helper types to have Claude stop a task. */
export const stopRequestText = (taskId: string) =>
  `Stop the background task with id ${taskId} using your task-stopping tool. Do nothing else.`;

export type AskStopResult = { sent: true } | { sent: false; message: string };

/**
 * Types one plain request into an idle prompt asking Claude to stop the task with this id by its own tool. Only the
 * id is typed, never a title. No key but the text and its Enter, so nothing can interrupt a turn; a prompt with a
 * question or a draft on screen gets nothing.
 */
export async function askToStopTask(
  session: SessionRecord,
  taskId: string,
  ops: TypeOps = defaultTypeOps,
): Promise<AskStopResult> {
  if (!TASK_ID.test(taskId)) return { sent: false, message: TASK_WORDS.notSure };
  for (const route of routesFor(session, typeWire(ops))) {
    const ready = await route.probe().catch(() => null);
    if (!ready) continue;
    const screen = (await route.read().catch(() => null))?.screen;
    if (typeof screen !== "string") continue;
    if (detectDialog(screen) || readTasksPanel(screen) || promptTextRead(screen) === undefined)
      return { sent: false, message: TASK_WORDS.covered };
    if (promptDraft(screen, plainOpts(session.id, route, ops)))
      return { sent: false, message: TASK_WORDS.draft };
    const text = stopRequestText(taskId);
    if ((await ready.type(text, { stash: false })) !== "sent")
      return { sent: false, message: TASK_WORDS.notStopped };
    return { sent: true };
  }
  return { sent: false, message: NO_TERMINAL };
}

export type AgentKeysResult =
  | { done: "stopped" }
  | { done: "fallback" }
  | { done: "unreachable"; message: string };

/**
 * Stops one background agent through Claude Code's agent list (Down to enter it, x on the row), reading the screen
 * before every key. Anything that doesn't match leaves with Up, never Esc (which could reach the main turn), only
 * while the list is on screen (one Up too many in the prompt recalls history); "fallback" means nothing was changed
 * and the typed request can go ahead.
 */
export async function stopAgentByKeys(
  session: SessionRecord,
  title: string,
  ops: TypeOps = defaultTypeOps,
): Promise<AgentKeysResult> {
  const sleep = ops.sleep ?? Bun.sleep;
  const unreachable = (message: string): AgentKeysResult => ({ done: "unreachable", message });
  for (const route of routesFor(session, typeWire(ops))) {
    const ready = await route.probe().catch(() => null);
    if (!ready) continue;
    const view = async () => {
      const screen = (await route.read().catch(() => null))?.screen;
      return typeof screen === "string" ? screen : null;
    };
    const first = await view();
    if (first === null) continue;
    if (detectDialog(first) || readTasksPanel(first) || promptTextRead(first) === undefined)
      return { done: "fallback" };
    if (promptDraft(first, plainOpts(session.id, route, ops))) return { done: "fallback" };
    const start = readAgentManager(first);
    if (!start || start.mode !== "footer" || rowsTitled(start, title).length !== 1)
      return { done: "fallback" };
    const manager = async () => {
      await sleep(TASKS_SETTLE_MS);
      const screen = await view();
      return screen === null ? null : readAgentManager(screen);
    };
    let result: AgentKeysResult = { done: "fallback" };
    try {
      result = await pressStop(start, title, ready, manager);
    } finally {
      let closed = false;
      // Up from the cursor row reaches the pill, then the prompt: cursor + 2 presses, then one more look.
      let pressed = 0;
      let limit: number | null = null;
      for (;;) {
        const screen = await view();
        const now = screen === null ? null : readAgentManager(screen);
        if (screen === null) break;
        if (!now || now.mode === "footer") {
          closed = true;
          break;
        }
        limit ??= Math.max(now.cursor, 0) + 2;
        if (pressed >= limit) break;
        if (!(await ready.key("up").catch(() => false))) break;
        pressed++;
        await sleep(TASKS_SETTLE_MS);
      }
      if (!closed && result.done !== "unreachable") result = unreachable(TASK_WORDS.listOpen);
    }
    return result;
  }
  return { done: "fallback" };
}

async function pressStop(
  start: AgentManager,
  title: string,
  ready: ReplyReady,
  manager: () => Promise<AgentManager | null>,
): Promise<AgentKeysResult> {
  let at: AgentManager | null = start;
  for (let step = 0; step < start.rows.length + 3; step++) {
    if (!(await ready.key("down").catch(() => false))) return { done: "fallback" };
    at = await manager();
    if (!at || at.mode === "footer") return { done: "fallback" };
    if (at.mode === "pill") continue;
    const found = rowsTitled(at, title);
    if (found.length !== 1 || at.cursor > (found[0] as number)) return { done: "fallback" };
    if (at.cursor === found[0]) break;
  }
  const found = at ? rowsTitled(at, title) : [];
  if (!at || at.mode !== "list" || found.length !== 1 || at.cursor !== found[0] || at.action !== "stop")
    return { done: "fallback" };
  if (!(await ready.key("x").catch(() => false))) return { done: "fallback" };
  // From here a key was sent: only the screen decides, never the typed request.
  for (let i = 0; i < TASKS_POLLS; i++) {
    const after = await manager();
    if (after && rowsTitled(after, title).length === 0) return { done: "stopped" };
  }
  return { done: "unreachable", message: TASK_WORDS.notStopped };
}

async function stopInPanel(
  opened: TasksPanel,
  command: string,
  ready: ReplyReady,
  read: () => Promise<string | null>,
  sleep: (ms: number) => Promise<void>,
  otherCommands: string[],
): Promise<BackgroundStopAnswer> {
  const answer = (outcome: BackgroundStopAnswer["outcome"], message: string) => ({ outcome, message });
  const look = async () => {
    const screen = await read();
    return screen === null ? null : readTasksPanel(screen);
  };
  const matches = (panel: TasksPanel & { kind: "list" }) =>
    panel.rows.flatMap((r, i) => (sameCommand(r.label, command) ? [i] : []));
  let panel: TasksPanel | null = opened;
  if (panel.kind === "list") {
    // The cursor walks to the row; each step re-reads, so a list that changes meanwhile never gets the wrong key.
    for (let step = 0; ; step++) {
      if (!panel || panel.kind !== "list") return answer("unreachable", TASK_WORDS.notSure);
      const found = matches(panel);
      if (found.length === 0) return answer("finished", TASK_WORDS.finished);
      if (found.length > 1) return answer("unreachable", TASK_WORDS.twins);
      const target = found[0] as number;
      // A cut row may be another task the helper lists, even one that finished and left the screen.
      const label = (panel.rows[target] as { label: string }).label;
      if (label.endsWith("…") && otherCommands.some((o) => sameCommand(label, o)))
        return answer("unreachable", TASK_WORDS.twins);
      if (panel.cursor === target) break;
      if (step > panel.rows.length + 1) return answer("unreachable", TASK_WORDS.notSure);
      const before = panel.cursor;
      if (!(await ready.key(panel.cursor < 0 || panel.cursor > target ? "up" : "down").catch(() => false)))
        return answer("unreachable", TASK_WORDS.notStopped);
      await sleep(TASKS_SETTLE_MS);
      panel = await look();
      if (panel?.kind === "list" && panel.cursor === before) {
        await sleep(TASKS_SETTLE_MS);
        panel = await look();
      }
    }
  } else if (!panel.command || !sameCommand(panel.command, command)) {
    return answer("unreachable", TASK_WORDS.notSure);
  }
  if (!(await ready.key("x").catch(() => false))) return answer("unreachable", TASK_WORDS.notStopped);
  for (let i = 0; i < TASKS_POLLS; i++) {
    await sleep(TASKS_SETTLE_MS);
    const after = await look();
    if (after === null) {
      if ((await read()) === null) continue;
      return answer("stopped", TASK_WORDS.stopped);
    }
    if (
      after.kind === "list"
        ? matches(after).length === 0
        : !after.command || !sameCommand(after.command, command)
    )
      return answer("stopped", TASK_WORDS.stopped);
  }
  return answer("unreachable", TASK_WORDS.notStopped);
}

/** Shift+Tab in the session's own terminal tab or pane (not a Relay pty); "front" when no route found Claude Code in front, "none" when there is no route or a key didn't land. */
export async function pressShiftTab(
  session: SessionRecord,
  ops: TypeOps = defaultTypeOps,
): Promise<"pressed" | "front" | "none"> {
  let found = false;
  let reached = false;
  for (const route of routesFor(session, typeWire(ops))) {
    if (route.kind === "pty") continue;
    found = true;
    const ready = await route.probe().catch(() => null);
    if (!ready) continue;
    reached = true;
    if (await ready.key("shiftTab")) return "pressed";
  }
  return found && !reached ? "front" : "none";
}

/** The session's terminal screen, escape codes included; null or undefined when no route can read it. Quiet. */
export async function readScreen(
  session: SessionRecord,
  ops: TypeOps = defaultTypeOps,
): Promise<string | null | undefined> {
  try {
    for (const route of routesFor(session, typeWire(ops))) {
      const read = await route.read();
      if (!read) continue;
      return read.screen;
    }
  } catch {
    // the screen can't be read right now
  }
  return undefined;
}

/** Claude Code's suggested next message on screen: null when none, undefined when the screen can't be read. Quiet. */
export async function readSuggestion(
  session: SessionRecord,
  ops: TypeOps = defaultTypeOps,
): Promise<string | null | undefined> {
  try {
    for (const route of routesFor(session, typeWire(ops))) {
      const read = await route.read();
      if (!read) continue;
      if (read.screen === null) return undefined;
      if (route.plainText) {
        const text = promptTextRead(read.screen);
        // Only a look soon after the Stop, in a turn whose prompt never held text, can be the suggestion; typing
        // within those few seconds can't be told from it.
        const stoppedAt = untypedStopAt(session.id);
        if (
          text !== undefined &&
          stoppedAt !== undefined &&
          (ops.now ?? Date.now)() - stoppedAt <= SEEN_WITHIN_MS
        )
          noteSuggestionSeen(session.id, text, (ops.now ?? Date.now)());
      }
      const suggestion = promptSuggestionRead(read.screen, plainOpts(session.id, route, ops));
      if (suggestion) noteSuggestionKnown(session.id, suggestion);
      return suggestion;
    }
  } catch {
    // the screen can't be read right now
  }
  return undefined;
}

/** Whether the session's prompt line holds text right now (a tab only); undefined when it can't be read. Quiet. */
export async function readPromptHoldsText(
  session: SessionRecord,
  ops: TypeOps = defaultTypeOps,
  known?: string,
): Promise<boolean | undefined> {
  try {
    for (const route of routesFor(session, typeWire(ops))) {
      if (!route.plainText) return undefined;
      const read = await route.read();
      if (!read) continue;
      return read.screen === null ? undefined : promptHoldsText(read.screen, known);
    }
  } catch {
    // the screen can't be read right now
  }
  return undefined;
}

/** What Claude reads when the phone's Stop goes through the inbox (session.interrupt). */
export const STOP_TEXT = "Stop what you're doing now and wait for my next message.";
export const STOP_MESSAGE = `${PHONE_PREFIX}\n${STOP_TEXT}`;

export type EscapeRoute = TerminalRoute;

/** The transports `pressEscape` uses; tests swap them. */
export interface KeyOps {
  pty(socketPath: string, token: string, pid: number): Promise<TypeReply>;
  tmux(socket: string, pane: string): Promise<void>;
  /** Screen reads, to see whether Esc put the stopped prompt back. */
  tmuxScreen?(socket: string, pane: string): Promise<string | null>;
  ptyScreen?(socketPath: string, token: string): Promise<string | null>;
  paneScreen?(target: PaneTarget): Promise<string | null>;
  /** A WezTerm pane or kitty window. */
  pane?(target: PaneTarget): Promise<void>;
  paneInfo?(target: PaneTarget): Promise<PaneInfo | null>;
  /** As in TypeOps: when present, Esc goes to the pane only if Claude Code is in front there. */
  tmuxPaneTty?(socket: string, pane: string): Promise<string | null>;
  inFront(pid: number, tty: string | null): Promise<boolean>;
  routes(termProgram: string | null): TypingRoute[];
  app(route: TypingRoute, tty: string): Promise<boolean>;
  ttyOf(pid: number | null): Promise<string | null>;
  wrapperTtysOf?(pid: number): Promise<WrapperTty[]>;
  /** Looks at a tab, to see whether Esc put the stopped prompt back. */
  peek?(route: TypingRoute, tty: string): Promise<TabView | null>;
}

export const defaultKeyOps: KeyOps = {
  pty: (socketPath, token, pid) => requestPty(socketPath, { token, pid, key: "escape" }),
  tmux: tmuxEscape,
  tmuxScreen: (socket, pane) => tmuxScreen(socket, pane),
  ptyScreen: (socketPath, token) => ptyScreenOf(socketPath, token),
  paneScreen,
  pane: paneEscape,
  paneInfo,
  tmuxPaneTty,
  inFront: claudeInFront,
  routes: (t) => platform.typing.routes(t),
  app: (route, tty) => platform.typing.key(route, tty, "escape"),
  ttyOf,
  wrapperTtysOf: (pid) => wrapperTtysOf(pid),
  peek: (route, tty) => platform.typing.peek(route, tty),
};

/**
 * Whether the tab that took the session's last Esc shows `prompt` back in its box: Claude Code does that when the
 * Esc comes right after sending, and writes no interrupt marker.
 */
export async function promptPutBack(
  session: SessionRecord,
  prompt: string | null,
  ops: KeyOps = defaultKeyOps,
  via?: EscapeRoute,
): Promise<boolean> {
  const text = (prompt ?? "").replace(PHONE_PREFIX, "").replace(/\s+/g, " ").trim();
  if (!text) return false;
  if (via === "pty" || via === "tmux" || via === "wezterm" || via === "kitty") {
    for (const route of routesFor(session, keyWire(ops))) {
      if (route.kind !== via) continue;
      const screen = (await route.read().catch(() => null))?.screen;
      return screen != null && promptTextRead(screen) === text;
    }
    return false;
  }
  const tty = foundTty.get(session.id);
  if (!tty || !ops.peek) return false;
  for (const app of ops.routes(session.terminal)) {
    const tab = await ops.peek(app, tty).catch(() => null);
    if (!tab?.screen) continue;
    return promptTextRead(tab.screen) === text;
  }
  return false;
}

/** Presses Esc in the session's terminal; ignores `preferTyping` and the activity rules. Returns the route, or null. */
export async function pressEscape(
  session: SessionRecord,
  ops: KeyOps = defaultKeyOps,
): Promise<EscapeRoute | null> {
  for (const route of routesFor(session, keyWire(ops))) {
    const ready = await route.probe().catch(() => null);
    if (ready && (await ready.key("escape"))) return pressed(session, route.kind);
  }
  return null;
}

/** Notes the Esc, so a message sent right after it waits for the screen to settle. */
function pressed(session: SessionRecord, route: EscapeRoute): EscapeRoute {
  lastEscape.set(session.id, Date.now());
  return route;
}

/** Asks `relay shell` to type `text` at once, after its stash key unless `stash` is false. */
export function typeIntoPty(
  socketPath: string,
  token: string,
  pid: number,
  text: string,
  opts: { timeoutMs?: number; stash?: boolean } = {},
): Promise<TypeReply> {
  return requestPty(
    socketPath,
    { token, text, pid, force: true, ...(opts.stash === false ? { stash: false } : {}) },
    opts.timeoutMs,
  );
}

/** The screen text of a Relay host or `relay wrap`; null when the socket doesn't answer the screen request. */
export async function ptyScreenOf(
  socketPath: string,
  token: string,
  timeoutMs = 3000,
): Promise<string | null> {
  try {
    const reply = await requestSocket<{ ok?: boolean; screen?: unknown }>(
      socketPath,
      { op: "screen", token },
      timeoutMs,
    );
    return reply.ok === true && typeof reply.screen === "string" ? reply.screen : null;
  } catch {
    return null;
  }
}

function requestPty(socketPath: string, req: TypeRequest, timeoutMs = 20_000): Promise<TypeReply> {
  return requestSocket<TypeReply>(socketPath, req, timeoutMs);
}

function requestSocket<T>(socketPath: string, req: object, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const sock = connect(socketPath);
    let buf = "";
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new DeliveryError("timed out typing into the terminal"));
    }, timeoutMs);
    sock.once("error", (err) => {
      clearTimeout(timer);
      reject(new DeliveryError(`terminal unreachable: ${err.message}`));
    });
    sock.on("data", (d) => {
      buf += d.toString("utf8");
    });
    sock.once("close", () => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(buf.trim()) as T);
      } catch {
        reject(new DeliveryError("no answer from the terminal"));
      }
    });
    sock.once("connect", () => {
      sock.write(`${JSON.stringify(req)}\n`);
    });
  });
}

/** The controlling terminal of the Claude Code process, e.g. /dev/ttys003. */
export async function ttyOf(pid: number | null, procs?: Procs): Promise<string | null> {
  if (!pid) return null;
  if (procs) return fullTty((await procs()).find((p) => p.pid === pid)?.tty ?? "");
  const proc = Bun.spawn(["ps", "-o", "tty=", "-p", String(pid)], {
    stdout: "pipe",
    stderr: "ignore",
    env: { PATH: CHILD_PATH },
  });
  const out = (await new Response(proc.stdout).text()).trim();
  await proc.exited;
  return fullTty(out);
}

export type WrapperTty = { tty: string; by: string };

/** The terminals of the wrappers `pid` runs under, nearest first (see `wrapperTtys`). */
export async function wrapperTtysOf(pid: number, procs?: Procs): Promise<WrapperTty[]> {
  return wrapperTtys(procs ? await procs() : await snapshotProcs(), pid);
}

/** A terminal name as `ps` prints it (`ttys003` on macOS, `pts/0` or `tty1` on Linux), or null for none (`??`, `?`). */
const PS_TTY = /^(ttys\d+|pts\/\d+|tty\d+)$/;

/** The device path of a `ps` terminal name (`ttys003` is `/dev/ttys003`), or null when it names no terminal. */
export function fullTty(psName: string): string | null {
  return PS_TTY.test(psName) ? `/dev/${psName}` : null;
}

/** Whether two terminal names are the same one: tmux's `pane_tty` is `/dev/pts/0`, `ps` prints `pts/0`. */
export function sameTty(a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  return a.replace(/^\/dev\//, "") === b.replace(/^\/dev\//, "");
}

/** Wire format: an optional auth line, then one JSON line per message. Claude Code drops idle connections after 30 s. */
export function postToInbox(
  socketPath: string,
  token: string | null,
  text: string,
  timeoutMs = 5000,
  /** "now" makes Claude Code act on it at once, aborting the turn it is working on (session.interrupt). */
  priority?: "now",
): Promise<void> {
  return new Promise((resolve, reject) => {
    const sock = connect(socketPath);
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new DeliveryError("timed out writing to the session inbox"));
    }, timeoutMs);
    sock.once("error", (err) => {
      clearTimeout(timer);
      reject(new DeliveryError(`session inbox unreachable: ${err.message}`));
    });
    sock.once("connect", () => {
      const lines = [];
      if (token) lines.push(JSON.stringify({ type: "auth", token }));
      lines.push(
        JSON.stringify({
          type: "user",
          ...(priority ? { priority } : {}),
          message: { role: "user", content: text },
        }),
      );
      sock.end(`${lines.join("\n")}\n`, () => {
        clearTimeout(timer);
        resolve();
      });
    });
  });
}

/** The pane's visible text with its escape codes (`capture-pane -p -e`: the dim attribute marks a suggestion), or null when tmux can't read it. */
async function tmuxScreen(socket: string, pane: string, seen?: PaneTtys): Promise<string | null> {
  // With `seen`, the same tmux call prints the pane's tty on a first line (tmux turns control characters into "_" without a UTF-8 locale).
  const args = ["tmux", "-S", socket];
  if (seen) args.push("display-message", "-p", "-t", pane, "#{pane_tty}", ";");
  args.push("capture-pane", "-p", "-e", "-t", pane);
  const proc = Bun.spawn(args, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    env: { PATH: CHILD_PATH },
  });
  const out = await new Response(proc.stdout).text();
  if ((await proc.exited) !== 0) return null;
  if (!seen) return out;
  const nl = out.indexOf("\n");
  seen.set(`${socket}\0${pane}`, out.slice(0, nl < 0 ? out.length : nl).trim() || null);
  return nl < 0 ? "" : out.slice(nl + 1);
}

/** The tty of a pane's terminal (`#{pane_tty}`), or null when tmux can't tell. */
async function tmuxPaneTty(socket: string, pane: string, seen?: PaneTtys): Promise<string | null> {
  const known = seen?.get(`${socket}\0${pane}`);
  if (known !== undefined) return known;
  const proc = Bun.spawn(["tmux", "-S", socket, "display-message", "-p", "-t", pane, "#{pane_tty}"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    env: { PATH: CHILD_PATH },
  });
  const out = (await new Response(proc.stdout).text()).trim();
  return (await proc.exited) === 0 && out ? out : null;
}

/** Splits a message ending in attachment paths into text and paths; Claude makes "[Image #N]" only from a lone path paste. */
export function splitAttachmentPaths(text: string): { body: string; paths: string[] } {
  const lines = text.split("\n");
  const paths: string[] = [];
  while (lines.length > 0) {
    const line = lines[lines.length - 1] ?? "";
    if (!/^"?\/[^\n]*\/attachments\/[^/\n]+\/[^/\n]+"?$/.test(line)) break;
    paths.unshift(line);
    lines.pop();
  }
  return { body: lines.join("\n"), paths };
}

export type TmuxStep = { args: string[]; stdin?: string; waitMs?: number };

/** The tmux commands that type a message: text, then each attachment path pasted on its own, then Enter. */
export function tmuxTypeSteps(socket: string, pane: string, text: string): TmuxStep[] {
  const base = ["tmux", "-S", socket];
  const { body, paths } = splitAttachmentPaths(cleanTypedText(text));
  const paste = (t: string): TmuxStep[] => [
    { args: [...base, "load-buffer", "-b", "relay", "-"], stdin: t },
    { args: [...base, "paste-buffer", "-p", "-d", "-b", "relay", "-t", pane] },
  ];
  const steps: TmuxStep[] = [];
  if (body) {
    // A newline or a tab goes in as a paste: typed, it would be Enter or Tab.
    if (/[\n\t]/.test(body)) steps.push(...paste(body));
    else {
      // tmux reads an argument that ends in ";" as a command separator and drops it, so trailing semicolons go
      // in as hex keys (0x3b) instead.
      const text = body.replace(/;+$/, "");
      const semis = body.length - text.length;
      if (text) steps.push({ args: [...base, "send-keys", "-t", pane, "-l", "--", text] });
      if (semis > 0)
        steps.push({ args: [...base, "send-keys", "-t", pane, "-H", ...Array<string>(semis).fill("3b")] });
    }
  }
  // Each path is a paste of its own, so Claude Code makes it "[Image #N]" for an image.
  for (const path of paths) {
    if (steps.length > 0) steps.push({ args: [...base, "send-keys", "-t", pane, "-l", "--", " "] });
    steps.push(...paste(path));
  }
  // Let Claude Code turn the pasted path into its image before Enter (an Enter right after it is lost).
  steps.push({
    args: [...base, "send-keys", "-t", pane, "Enter"],
    ...(paths.length > 0 ? { waitMs: 300 } : {}),
  });
  return steps;
}

async function tmuxPaneInMode(socket: string, pane: string): Promise<boolean> {
  const proc = Bun.spawn(["tmux", "-S", socket, "display-message", "-p", "-t", pane, "#{pane_in_mode}"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    env: { PATH: CHILD_PATH },
  });
  const out = (await new Response(proc.stdout).text()).trim();
  if ((await proc.exited) !== 0) throw new DeliveryError("tmux display-message failed");
  return out === "1";
}

/** Keys sent to a pane in a mode (copy mode after a scroll) go to the mode, not the program: leave it first. */
async function tmuxLeaveMode(socket: string, pane: string): Promise<void> {
  if (!(await tmuxPaneInMode(socket, pane))) return;
  const proc = Bun.spawn(["tmux", "-S", socket, "send-keys", "-t", pane, "-X", "cancel"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    env: { PATH: CHILD_PATH },
  });
  await proc.exited;
  // A mode that -X cancel doesn't end (the tree chooser, the clock) can't be typed into.
  if (await tmuxPaneInMode(socket, pane)) throw new DeliveryError("tmux pane is in a mode");
}

export async function tmuxType(socket: string, pane: string, text: string): Promise<void> {
  await tmuxLeaveMode(socket, pane);
  let typed = false;
  for (const step of tmuxTypeSteps(socket, pane, text)) {
    if (step.waitMs) await Bun.sleep(step.waitMs);
    const proc = Bun.spawn(step.args, {
      stdin: step.stdin === undefined ? "ignore" : new Blob([step.stdin]),
      stdout: "ignore",
      stderr: "ignore",
      env: { PATH: CHILD_PATH },
    });
    const code = await proc.exited;
    const msg = `tmux ${step.args[3]} failed (${code})`;
    if (code !== 0) throw typed ? new PartlyTyped(msg) : new DeliveryError(msg);
    if (step.args[3] === "send-keys" || step.args[3] === "paste-buffer") typed = true;
  }
}

async function tmuxEnter(socket: string, pane: string): Promise<void> {
  await tmuxLeaveMode(socket, pane);
  const proc = Bun.spawn(["tmux", "-S", socket, "send-keys", "-t", pane, "Enter"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    env: { PATH: CHILD_PATH },
  });
  const code = await proc.exited;
  if (code !== 0) throw new DeliveryError(`tmux send-keys failed (${code})`);
}

async function tmuxX(socket: string, pane: string): Promise<void> {
  await tmuxLeaveMode(socket, pane);
  const proc = Bun.spawn(["tmux", "-S", socket, "send-keys", "-t", pane, "-l", "x"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    env: { PATH: CHILD_PATH },
  });
  const code = await proc.exited;
  if (code !== 0) throw new DeliveryError(`tmux send-keys failed (${code})`);
}

async function tmuxArrow(socket: string, pane: string, key: "up" | "down"): Promise<void> {
  await tmuxLeaveMode(socket, pane);
  const proc = Bun.spawn(["tmux", "-S", socket, "send-keys", "-t", pane, key === "up" ? "Up" : "Down"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    env: { PATH: CHILD_PATH },
  });
  const code = await proc.exited;
  if (code !== 0) throw new DeliveryError(`tmux send-keys failed (${code})`);
}

async function tmuxClear(socket: string, pane: string): Promise<void> {
  await tmuxLeaveMode(socket, pane);
  const proc = Bun.spawn(["tmux", "-S", socket, "send-keys", "-t", pane, "C-c"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    env: { PATH: CHILD_PATH },
  });
  const code = await proc.exited;
  if (code !== 0) throw new DeliveryError(`tmux send-keys failed (${code})`);
}

async function tmuxStash(socket: string, pane: string): Promise<void> {
  await tmuxLeaveMode(socket, pane);
  const proc = Bun.spawn(["tmux", "-S", socket, "send-keys", "-t", pane, "C-s"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    env: { PATH: CHILD_PATH },
  });
  const code = await proc.exited;
  if (code !== 0) throw new DeliveryError(`tmux send-keys failed (${code})`);
}

/** Esc in a tmux pane: the key alone, no Enter. */
export function tmuxEscapeArgs(socket: string, pane: string): string[] {
  return ["tmux", "-S", socket, "send-keys", "-t", pane, "Escape"];
}

async function tmuxShiftTab(socket: string, pane: string): Promise<void> {
  await tmuxLeaveMode(socket, pane);
  const proc = Bun.spawn(["tmux", "-S", socket, "send-keys", "-t", pane, "BTab"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    env: { PATH: CHILD_PATH },
  });
  const code = await proc.exited;
  if (code !== 0) throw new DeliveryError(`tmux send-keys failed (${code})`);
}

async function tmuxEscape(socket: string, pane: string): Promise<void> {
  await tmuxLeaveMode(socket, pane);
  const proc = Bun.spawn(tmuxEscapeArgs(socket, pane), {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    env: { PATH: CHILD_PATH },
  });
  const code = await proc.exited;
  if (code !== 0) throw new DeliveryError(`tmux send-keys failed (${code})`);
}
