import { redact } from "../../src/daemon/redact.ts";

/** Makes a recorded transcript committable: known entry types and fields only, strings redacted, paths and user name replaced. */

export const FIXTURE_CWD = "/Users/me/Projects/scratch";
export const FIXTURE_HOME = "/Users/me";
const FIXTURE_OUTSIDE = "/Users/me/Projects/outside";
export const FIXTURE_START = Date.parse("2026-11-09T10:00:00.000Z");

export interface Context {
  /** The scratch folder as recorded (all spellings: with and without /private). */
  cwds: string[];
  home: string;
  user: string;
  /** A second scratch folder, outside the session's own. */
  outside?: string[];
  /** The recorded session's id, and the fixed one it becomes. */
  sessionId: string;
  fixedSessionId: string;
  /** The first timestamp of the recording: it becomes FIXTURE_START. */
  firstAt: number;
}

const KEEP_TOP = [
  "parentUuid",
  "isSidechain",
  "type",
  "subtype",
  "uuid",
  "timestamp",
  "isMeta",
  "cwd",
  "agentId",
  "durationMs",
  "messageCount",
  "version",
  "gitBranch",
  "imagePasteIds",
  "isApiErrorMessage",
  "isCompactSummary",
  "logicalParentUuid",
  "compactMetadata",
  "promptId",
  "promptSource",
  "turnOrigin",
  "turnPosition",
  "content",
  "interruptedMessageId",
  "preventedContinuation",
  "error",
];
const KEEP_MESSAGE = ["role", "content", "model", "id", "stop_reason"];
const TYPES = new Set(["user", "assistant", "system"]);
const SYSTEM_SUBTYPES = new Set(["turn_duration", "stop_hook_summary", "compact_boundary", "local_command"]);
/** The files read to fill a context are long and say nothing. */
const LONG = 16_000;

function scrubString(s: string, c: Context): string {
  let out = s;
  // Claude Code's own temp folder is named after the user id and the folder, in dashes ("-private-var-…").
  out = out.replace(/\/(?:private\/)?tmp\/claude-\d+/g, "/tmp/claude");
  for (const cwd of c.cwds) {
    out = out.split(cwd).join(FIXTURE_CWD);
    out = out.split(cwd.replace(/[/.]/g, "-")).join(FIXTURE_CWD.replace(/[/.]/g, "-"));
  }
  for (const dir of c.outside ?? []) out = out.split(dir).join(FIXTURE_OUTSIDE);
  // Only the exact folder: "/Users/jane" must not cut "/Users/janet" in the middle.
  if (c.home)
    out = out.replace(
      new RegExp(`${c.home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w.-])`, "g"),
      FIXTURE_HOME,
    );
  if (c.user.length > 2) out = out.replace(new RegExp(`\\b${c.user}\\b`, "g"), "me");
  out = out.split(c.sessionId).join(c.fixedSessionId);
  // An email address, whatever it is.
  out = out.replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "me@example.com");
  // The end stays: a paste's closing tag is there.
  return redact(out.length > LONG ? `${out.slice(0, LONG - 500)} …\n${out.slice(-300)}` : out);
}

function scrub(value: unknown, c: Context): unknown {
  if (typeof value === "string") return scrubString(value, c);
  if (Array.isArray(value)) return value.map((v) => scrub(v, c));
  if (value && typeof value === "object")
    // A thinking block's signature is opaque and long: the helper never reads it.
    return Object.fromEntries(
      Object.entries(value)
        .filter(([k]) => k !== "signature")
        .map(([k, v]) => [k, scrub(v, c)]),
    );
  return value;
}

/** One transcript line; null when the helper doesn't read that kind of entry (or the line isn't JSON). */
export function sanitizeEntry(line: string, c: Context): string | null {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (raw === null) return null;
  const type = raw.type;
  // Of the attachments only a message queued during a turn is read.
  const queued = type === "attachment" ? (raw.attachment as { type?: string; prompt?: unknown }) : null;
  if (queued && queued.type !== "queued_command") return null;
  if (typeof type !== "string" || (!queued && !TYPES.has(type))) return null;
  // System entries: only the turn bookkeeping the helper looks at.
  if (type === "system" && !SYSTEM_SUBTYPES.has(String(raw.subtype))) return null;
  const out: Record<string, unknown> = {};
  for (const k of KEEP_TOP) if (k in raw) out[k] = raw[k];
  if (raw.message && typeof raw.message === "object") {
    const m = raw.message as Record<string, unknown>;
    const msg: Record<string, unknown> = {};
    for (const k of KEEP_MESSAGE) if (k in m) msg[k] = m[k];
    out.message = msg;
  }
  if (queued) out.attachment = { type: queued.type, prompt: queued.prompt };
  out.sessionId = c.fixedSessionId;
  if (typeof out.timestamp === "string") {
    const t = Date.parse(out.timestamp);
    if (!Number.isNaN(t)) out.timestamp = new Date(FIXTURE_START + (t - c.firstAt)).toISOString();
  }
  return JSON.stringify(scrub(out, c));
}

export function sanitizeTranscript(text: string, c: Context): string {
  const lines = text
    .split("\n")
    .filter(Boolean)
    .map((l) => sanitizeEntry(l, c))
    .filter((l): l is string => l !== null);
  return `${lines.join("\n")}\n`;
}

const HOOK_FIELDS = [
  "hook_event_name",
  "source",
  "trigger",
  "custom_instructions",
  "compact_summary",
  "prompt",
  "prompt_id",
  "tool_name",
  "tool_use_id",
  "last_assistant_message",
  "notification_type",
  "reason",
  "tool_input",
  "permission_mode",
  "permission_suggestions",
  "error",
];

/** The hooks of a recording, each with the number of kept transcript lines that existed when it fired. */
export function sanitizeHooks(log: string, transcript: string, c: Context): string {
  const kept = transcript
    .split("\n")
    .filter(Boolean)
    .map((l) => sanitizeEntry(l, c) !== null);
  const lines = log
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const e = JSON.parse(l) as { at: number; lines: number; payload: Record<string, unknown> };
      const payload = Object.fromEntries(
        HOOK_FIELDS.filter((k) => k in e.payload).map((k) => [k, e.payload[k]]),
      );
      return JSON.stringify({
        at: new Date(FIXTURE_START + (e.at - c.firstAt)).toISOString(),
        lines: kept.slice(0, e.lines).filter(Boolean).length,
        payload: scrub(payload, c),
      });
    });
  return `${lines.join("\n")}\n`;
}

const MODE_HOOK_FIELDS = [
  ...HOOK_FIELDS,
  "session_id",
  "cwd",
  "permission_mode",
  "tool_input",
  "permission_suggestions",
  "tool_response",
  "message",
  "error",
  "is_interrupt",
  "agent_id",
];

/** A mode recording: hooks, the helper's replies, what the phone did, and both screens at each look. */
export function sanitizeModes(log: string, transcript: string, c: Context): string {
  const kept = transcript
    .split("\n")
    .filter(Boolean)
    .map((l) => sanitizeEntry(l, c) !== null);
  const ids = new Map<string, number>();
  const lines = log
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const e = JSON.parse(l) as Record<string, unknown> & { at: number; kind: string };
      const out: Record<string, unknown> = {
        ...e,
        at: new Date(FIXTURE_START + (e.at - c.firstAt)).toISOString(),
      };
      if (typeof e.id === "string") {
        if (!ids.has(e.id)) ids.set(e.id, ids.size + 1);
        out.id = ids.get(e.id);
      }
      if (typeof e.lines === "number") out.lines = kept.slice(0, e.lines).filter(Boolean).length;
      if (e.kind === "hook") {
        const payload = e.payload as Record<string, unknown>;
        out.payload = Object.fromEntries(
          MODE_HOOK_FIELDS.filter((k) => k in payload).map((k) => [k, payload[k]]),
        );
      }
      // The banner above the conversation names the account.
      if (typeof e.screen === "string")
        out.screen = e.screen
          .split("\n")
          .filter((line) => !/Claude Code v|Claude (Max|Pro|Team|API)|Organization|@/.test(line))
          .map((line) => line.trimEnd())
          .join("\n")
          .trim();
      return JSON.stringify(scrub(out, c));
    });
  return `${lines.join("\n")}\n`;
}

/** An agent's `agent-<id>.meta.json`. */
export function sanitizeMeta(text: string, c: Context): string {
  return `${JSON.stringify(scrub(JSON.parse(text), c), null, 2)}\n`;
}

/** The earliest timestamp in a transcript (ms), or now. */
export function firstTimestamp(text: string): number {
  let first = Number.POSITIVE_INFINITY;
  for (const line of text.split("\n")) {
    const m = /"timestamp":"([^"]+)"/.exec(line);
    const t = m ? Date.parse(m[1] as string) : Number.NaN;
    if (!Number.isNaN(t) && t < first) first = t;
  }
  return Number.isFinite(first) ? first : Date.now();
}
