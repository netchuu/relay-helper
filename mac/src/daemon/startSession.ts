import { statSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import type { SessionDirectory } from "../../../protocol/index.ts";
import { errMessage, log } from "../log.ts";
import { chatFile } from "./chats.ts";
import type { DB } from "./db.ts";
import { detectDialog } from "./dialogs.ts";
import { promptTextRead } from "./promptLine.ts";
import type { Registry } from "./registry.ts";
import type { SentMessages } from "./sentMessages.ts";
import type { TerminalLauncher } from "./terminalHost.ts";
import { head } from "./text.ts";

/** How long a session started in a terminal may take to show its prompt. */
export const READY_TIMEOUT_MS = 30_000;
const READY_POLL_MS = 200;
/** How long a start may wait at a dialog nobody answers before Claude Code is stopped. */
export const PARKED_MAX_MS = 24 * 60 * 60_000;
const PARKED_POLL_MS = 2_000;
const UNTRUSTED_LINE = /isn't trusted/;

/**
 * Starting a Claude Code session from the phone: `sessions.directories` lists the folders past sessions ran in,
 * `session.start` runs Claude Code in one of them, in a terminal of Relay's own, with a first message or empty.
 */

export class StartError extends Error {
  constructor(
    readonly code: "bad_request" | "not_found" | "unavailable",
    message: string,
  ) {
    super(message);
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Past sessions' folders (ended ones too), one entry per folder, most recently used first. With `existing` (the
 * default) folders that are gone from the disk are left out.
 */
export function sessionDirectories(
  db: DB,
  { existing = true, exists = isDirectory }: { existing?: boolean; exists?: (path: string) => boolean } = {},
): SessionDirectory[] {
  const rows = db
    .query("SELECT cwd, project, updated_at FROM sessions ORDER BY updated_at DESC, started_at DESC")
    .all() as { cwd: string; project: string; updated_at: number }[];
  const seen = new Set<string>();
  const out: SessionDirectory[] = [];
  for (const r of rows) {
    if (!r.cwd || seen.has(r.cwd)) continue;
    seen.add(r.cwd);
    if (existing && !exists(r.cwd)) continue;
    out.push({ path: r.cwd, project: r.project, lastUsedAt: r.updated_at });
  }
  return out;
}

/** Claude Code's own words for why it refused, one short line (nothing of the message). */
function firstLine(text: string): string {
  // The screen carries colour codes; the phone shows plain text.
  const line =
    stripVTControlCharacters(text)
      .split("\n")
      .find((l) => l.trim()) ?? "";
  return head(line.trim(), 200);
}

/** The command for a session in a terminal: its id is chosen here, so no lookup is needed afterwards. */
export function terminalCommand(claudeBin: string, sessionId: string, text?: string): string[] {
  return text === undefined
    ? [claudeBin, "--session-id", sessionId]
    : [claudeBin, "--session-id", sessionId, "--", text];
}

/** The command for continuing a past chat in a terminal: Claude Code keeps its id and its transcript. */
export function resumeCommand(claudeBin: string, chatId: string): string[] {
  return [claudeBin, "--resume", chatId];
}

/**
 * Starts the session in a terminal of Relay's own, which the helper can type into, so the phone's messages arrive as typed input. Returns
 * once the prompt is showing, so the first message from the phone never meets a session that isn't ready.
 */
async function startInTerminal(
  opts: Omit<StartOptions, "db">,
  terminal: TerminalLauncher,
  claudeBin: string,
  cwd: string,
): Promise<{ sessionId: string; name: string | null }> {
  const sessionId = opts.resumeId ?? crypto.randomUUID();
  const launch = opts.text === undefined ? null : (opts.sent?.noteLaunch(cwd, opts.text) ?? null);
  let pane: Awaited<ReturnType<TerminalLauncher["launch"]>>;
  try {
    pane = await terminal.launch(
      opts.resumeId
        ? resumeCommand(claudeBin, opts.resumeId)
        : terminalCommand(claudeBin, sessionId, opts.text),
      cwd,
      sessionId.slice(0, 8),
    );
  } catch (err) {
    launch?.abort();
    log.warn("session.start: launch failed", { err: errMessage(err) });
    throw new StartError("unavailable", "Claude Code couldn't be started.");
  }
  const deadline = Date.now() + (opts.readyTimeoutMs ?? READY_TIMEOUT_MS);
  let parked = false;
  for (;;) {
    const seen = await terminal.look(pane).catch(() => null);
    if (seen && !seen.exited && promptTextRead(seen.screen) !== undefined) break;
    if (seen && !seen.exited && detectDialog(seen.screen)) {
      parked = true;
      break;
    }
    if (!seen || seen.exited) {
      launch?.abort();
      const why = seen ? firstLine(seen.screen) : "";
      log.warn("session.start: claude exited", { why });
      await terminal.close(pane).catch(() => {});
      throw new StartError(
        "unavailable",
        why ? `Claude Code couldn't start: ${why}` : "Claude Code couldn't be started.",
      );
    }
    if (Date.now() >= deadline) {
      // With a first message Claude Code has it already, so the session stays; without one nothing is lost.
      if (opts.text === undefined) {
        await terminal.close(pane).catch(() => {});
        throw new StartError("unavailable", "Claude Code didn't get ready in time.");
      }
      break;
    }
    await Bun.sleep(opts.pollMs ?? READY_POLL_MS);
  }
  // A parked start keeps its host: the exit screen is how a refused folder is told apart from a crash.
  if (!parked) await terminal.release(pane).catch(() => {});
  launch?.done(sessionId);
  const { created } = opts.registry.touch(sessionId, {
    cwd,
    kind: "interactive",
    // The phone opens the chat at once and reads its history before Claude Code's first hook names the file.
    ...(opts.resumeId ? { transcript: chatFile(cwd, opts.resumeId) ?? undefined } : {}),
    env: { pty: pane.socket, ptyToken: pane.token, hostId: pane.id, claudePid: pane.pid },
  });
  if (parked) {
    opts.registry.park(sessionId);
    opts.registry.setStatus(sessionId, "waiting");
  }
  // A chat that was ended comes back as idle: the phones need the new state.
  if (created || opts.resumeId) opts.registry.publish(sessionId);
  if (opts.name) opts.registry.rename(sessionId, opts.name);
  if (parked)
    void watchParked(opts, terminal, pane, sessionId).catch((err) =>
      log.warn("session.start: parked watch failed", { err: errMessage(err) }),
    );
  return { sessionId, name: opts.name ?? null };
}

/** Follows a start waiting at a dialog until it is answered, refused, closed, or too old. */
async function watchParked(
  opts: Omit<StartOptions, "db">,
  terminal: TerminalLauncher,
  pane: Awaited<ReturnType<TerminalLauncher["launch"]>>,
  sessionId: string,
): Promise<void> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? Bun.sleep;
  const until = now() + (opts.parkedMaxMs ?? PARKED_MAX_MS);
  const { registry } = opts;
  try {
    for (;;) {
      if (registry.get(sessionId)?.status === "ended") {
        await terminal.close(pane).catch(() => {});
        return;
      }
      const seen = await terminal.look(pane).catch(() => null);
      if (!seen) {
        registry.end(sessionId, "other");
        return;
      }
      if (seen.exited) {
        await terminal.close(pane).catch(() => {});
        if (UNTRUSTED_LINE.test(seen.screen)) {
          const line = seen.screen.split("\n").find((l) => UNTRUSTED_LINE.test(l));
          registry.end(sessionId, "untrusted", head(stripVTControlCharacters(line ?? "").trim(), 200));
        } else registry.end(sessionId, "other");
        return;
      }
      if (promptTextRead(seen.screen) !== undefined) {
        await terminal.release(pane).catch(() => {});
        // An empty chat has no turn to move it on from the waiting it was parked with.
        const status = registry.get(sessionId)?.status;
        if (opts.text === undefined && (status === "waiting" || status === "working"))
          registry.setStatus(sessionId, "idle");
        return;
      }
      if (now() >= until) {
        await terminal.close(pane).catch(() => {});
        registry.end(sessionId, "stopped");
        return;
      }
      await sleep(opts.parkedPollMs ?? PARKED_POLL_MS);
    }
  } finally {
    registry.unpark(sessionId);
  }
}

interface StartOptions {
  db: DB;
  registry: Registry;
  claudeBin: string | null | undefined;
  directory: string;
  /** Left out: the session starts empty. */
  text?: string;
  /** The phone's name for the session. */
  name?: string | null;
  /** Continues this past chat (its id) instead of starting a new one; only with `terminal`. */
  resumeId?: string;
  /** Starts the session in a terminal the helper types into */
  terminal?: TerminalLauncher | null;
  readyTimeoutMs?: number;
  pollMs?: number;
  /** Clock, sleep and limits of the wait at a dialog, for tests. */
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
  parkedMaxMs?: number;
  parkedPollMs?: number;
  /** The ledger the first message is noted in, so its first hook is known as the phone's. */
  sent?: SentMessages;
  /** The helper itself chose the folder (not a phone), so it needn't be one of a past chat's. */
  ownFolder?: boolean;
}

export async function startSession(opts: StartOptions): Promise<{ sessionId: string; name: string | null }> {
  if (opts.text !== undefined && !opts.text.trim())
    throw new StartError("bad_request", "Write a first message to start a session.");
  if (!opts.claudeBin) throw new StartError("unavailable", "Claude Code wasn't found on this computer.");
  // Only a folder the helper would list itself, never an arbitrary path.
  const known = opts.ownFolder
    ? { path: opts.directory }
    : sessionDirectories(opts.db, { existing: false }).find((d) => d.path === opts.directory);
  if (!known) throw new StartError("not_found", "That folder isn't one of your past chats' folders.");
  if (!isDirectory(known.path))
    throw new StartError("not_found", "That folder no longer exists on this computer.");
  if (!opts.terminal) throw new StartError("unavailable", "Claude Code couldn't be started.");

  return await startInTerminal(opts, opts.terminal, opts.claudeBin, known.path);
}

const opening = new Map<string, Promise<{ sessionId: string; alreadyOpen?: true }>>();

/** A start of this chat that is still on its way. */
export function openingChat(chatId: string): Promise<unknown> | undefined {
  return opening.get(chatId);
}

/**
 * `session.openChat`: continues a past chat of the folder `sessionId` runs in, in a terminal the helper types into.
 * A chat that is open already is returned as it is; two calls for one chat share one start.
 */
export function openChat(opts: {
  registry: Registry;
  claudeBin: string | null | undefined;
  terminal: TerminalLauncher | null | undefined;
  sessionId: string;
  chatId: string;
  /** The caller has found the chat's file already (it may live outside the folder `chatFile` looks in). */
  chatExists?: boolean;
  readyTimeoutMs?: number;
  pollMs?: number;
}): Promise<{ sessionId: string; alreadyOpen?: true }> {
  const { registry, chatId } = opts;
  const from = registry.get(opts.sessionId);
  if (!from) return Promise.reject(new StartError("not_found", "That chat isn't open any more."));
  if (!opts.chatExists && !chatFile(from.cwd, chatId))
    return Promise.reject(new StartError("not_found", "That chat isn't in this folder any more."));
  const open = registry.get(chatId);
  if (open && open.status !== "ended" && !open.idleStopped)
    return Promise.resolve({ sessionId: chatId, alreadyOpen: true });
  const running = opening.get(chatId);
  if (running) return running;
  if (!opts.claudeBin || !opts.terminal)
    return Promise.reject(new StartError("unavailable", "Claude Code wasn't found on this computer."));
  if (!isDirectory(from.cwd))
    return Promise.reject(new StartError("not_found", "That folder no longer exists on this computer."));
  const start = startInTerminal(
    {
      registry,
      claudeBin: opts.claudeBin,
      directory: from.cwd,
      resumeId: chatId,
      readyTimeoutMs: opts.readyTimeoutMs,
      pollMs: opts.pollMs,
    },
    opts.terminal,
    opts.claudeBin,
    from.cwd,
  ).then(({ sessionId }) => ({ sessionId }));
  opening.set(chatId, start);
  const done = () => opening.delete(chatId);
  start.then(done, done);
  return start;
}
