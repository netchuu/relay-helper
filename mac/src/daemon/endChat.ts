import type { EndResult } from "../../../protocol/index.ts";
import { CHILD_PATH } from "../config.ts";
import { errMessage, log } from "../log.ts";
import { signalSaved } from "../platform/processIdentity.ts";
import { listAgents } from "./ledger.ts";
import { type SessionRecord, sessionAlive } from "./registry.ts";

/** A chat that wouldn't end; `message` is what the phone shows. */
export class EndError extends Error {}

/** How long each step waits for the process to go; together they stay under the phone's 10 s request limit. */
export interface EndWaits {
  exitMs: number;
  signalMs: number;
  pollMs: number;
}

export const END_WAITS: EndWaits = { exitMs: 3000, signalMs: 2500, pollMs: 100 };

export interface EndOps {
  /** Types `/exit` into the session's terminal; false when nothing can be typed there. */
  typeExit(session: SessionRecord): Promise<boolean>;
  alive(session: SessionRecord): boolean;
  /** Asks the session's own process to quit (SIGTERM); false when it can't be told it is the right one. */
  terminate(session: SessionRecord): boolean;
  /** Stops a background session through Claude Code (`claude stop`). */
  stopBackground(sessionId: string): Promise<void>;
  sleep(ms: number): Promise<void>;
}

async function waitGone(session: SessionRecord, ops: EndOps, ms: number, pollMs: number): Promise<boolean> {
  for (let waited = 0; waited < ms; waited += pollMs) {
    if (!ops.alive(session)) return true;
    await ops.sleep(pollMs);
  }
  return !ops.alive(session);
}

/** Ends a chat the way a person at the Mac would; the caller marks it ended when this returns. */
export async function endChat(
  session: SessionRecord,
  ops: EndOps,
  waits: EndWaits = END_WAITS,
): Promise<EndResult["via"]> {
  if (session.kind === "background") {
    await ops.stopBackground(session.id);
    return "stop";
  }
  if (session.pid === null) {
    // Nothing known to quit: only typing can still reach it.
    return (await ops.typeExit(session)) ? "exit" : "ended";
  }
  if (!ops.alive(session)) return "ended";
  const typed = await ops.typeExit(session);
  if (typed && (await waitGone(session, ops, waits.exitMs, waits.pollMs))) return "exit";
  if (ops.terminate(session) && (await waitGone(session, ops, waits.signalMs, waits.pollMs))) return "signal";
  throw new EndError("Claude didn't close. Close it at your computer.");
}

/** `claude stop <id>` for a background session; its short id comes from `claude agents --json --all`. */
export async function stopBackgroundSession(claudeBin: string, sessionId: string): Promise<void> {
  let id: string | undefined;
  try {
    const rows = JSON.parse(await listAgents(claudeBin)) as { sessionId?: string; id?: string }[];
    id = rows.find((r) => r.sessionId === sessionId)?.id;
    // Not listed any more: nothing is left to stop.
    if (!id) return;
  } catch (err) {
    log.warn("claude agents failed", { sessionId, err: errMessage(err) });
    throw new EndError("Relay couldn't reach Claude Code. Try again, or stop it at your computer.");
  }
  const proc = Bun.spawn([claudeBin, "stop", id], {
    stdout: "ignore",
    stderr: "pipe",
    env: { ...process.env, PATH: CHILD_PATH, RELAY_INTERNAL: "1" },
  });
  const timer = setTimeout(() => proc.kill(), 8000);
  try {
    const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    // A job whose process already exited can answer with an error; it is gone either way.
    if (code !== 0) log.warn("claude stop failed", { sessionId, code, err: err.trim().slice(0, 200) });
  } finally {
    clearTimeout(timer);
  }
}

export const defaultEndOps = (
  claudeBin: string | null | undefined,
  typeExit: EndOps["typeExit"],
): EndOps => ({
  typeExit,
  alive: sessionAlive,
  terminate: (s) =>
    s.pid !== null && signalSaved(s.pid, { start: s.pidStart, savedAt: s.updatedAt }, "SIGTERM"),
  stopBackground: async (sessionId) => {
    if (!claudeBin) throw new EndError("Relay can't find Claude Code on your computer.");
    await stopBackgroundSession(claudeBin, sessionId);
  },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
});
