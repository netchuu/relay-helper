/** What a typing request to a pty Relay owns says, and how it is answered. */
import { isForeground, KEY_BYTES, type KeyName, STASH } from "./ptyKeys.ts";
import { cleanTypedText } from "./typedText.ts";

export { isForeground, KEY_BYTES };

export interface TypeRequest {
  token: string;
  /** Text to type, then Enter. Absent in a key request. */
  text?: string;
  /** A key to press instead of typing. Carries no `text`, so an older `relay shell` answers `bad_request`. */
  key?: KeyName;
  /** The agent process the reply is for; Relay only types while it is in the foreground of this tab. */
  pid: number;
  /** False when the prompt holds nothing to put aside but a stash is held (Ctrl+S would bring it back); older hosts ignore it. */
  stash?: boolean;
  /** Sent by every helper that types at once; one that omits it is from before and gets the same treatment. */
  force?: boolean;
}

export type TypeReply =
  | { ok: true }
  | { ok: false; reason: "auth" | "not_foreground" | "typing" | "draft" | "bad_request" | "typed_not_sent" };

/** The shell to run: $SHELL, else the platform default. */
export function userShell(env: Record<string, string | undefined> = process.env): string {
  return env.SHELL?.startsWith("/") ? env.SHELL : process.platform === "darwin" ? "/bin/zsh" : "/bin/sh";
}

/** Bytes to write: the cleaned text (one bracketed paste when on, so newlines don't submit), then Enter. */
export function typedBytes(text: string, bracketedPaste: boolean): { body: string; enter: string } {
  const clean = cleanTypedText(text);
  if (bracketedPaste) return { body: `\x1b[200~${clean}\x1b[201~`, enter: "\r" };
  // Without bracketed paste a newline would submit, so keep it on one line.
  return { body: clean.replace(/\n+/g, " "), enter: "\r" };
}

export interface RequestContext {
  token: string;
  shellPid: number;
  isForeground(pid: number, shellPid: number): Promise<boolean>;
  pasteOn(): boolean;
  write(data: string): void;
  /** Resolves once the pty has written nothing for a moment, or after `maxMs`. */
  quiet(maxMs: number): Promise<void>;
  now(): number;
}

/** Answers one request on the tab's socket: type text (then Enter), or press a key. */
export async function answerRequest(line: string, ctx: RequestContext): Promise<TypeReply> {
  let req: TypeRequest;
  try {
    req = JSON.parse(line);
  } catch {
    return { ok: false, reason: "bad_request" };
  }
  if (!req || typeof req !== "object") return { ok: false, reason: "bad_request" };
  if (req.token !== ctx.token) return { ok: false, reason: "auth" };
  if (!Number.isInteger(req.pid)) return { ok: false, reason: "bad_request" };
  const key = req.key !== undefined && req.text === undefined ? KEY_BYTES[req.key] : undefined;
  if (key === undefined && typeof req.text !== "string") return { ok: false, reason: "bad_request" };
  // Never type into a bare shell prompt or another program: only into the agent, in front.
  if (!(await ctx.isForeground(req.pid, ctx.shellPid))) return { ok: false, reason: "not_foreground" };
  if (key !== undefined) {
    // A stop you asked for: no waiting for a quiet moment, and Esc doesn't mix into what you type.
    ctx.write(key);
    return { ok: true };
  }
  // The phone's message goes in now. Ctrl+S puts a draft aside and Claude Code brings it back after the send; on an
  // empty prompt or a suggestion it does nothing.
  if (req.stash !== false) {
    ctx.write(STASH);
    await ctx.quiet(300);
  }
  const text = req.text as string;
  const { body, enter } = typedBytes(text, ctx.pasteOn());
  ctx.write(body);
  await ctx.quiet(300);
  // Enter is what runs a command: check once more that the agent is still in front. The text is already typed.
  if (!(await ctx.isForeground(req.pid, ctx.shellPid))) return { ok: false, reason: "typed_not_sent" };
  ctx.write(enter);
  return { ok: true };
}

/** Tracks whether the program in the tab has bracketed paste on, from its output (sequences may split). */
export class PasteModeTracker {
  on = false;
  private tail = "";

  feed(chunk: Uint8Array | string): void {
    const text = this.tail + (typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("latin1"));
    const on = text.lastIndexOf("\x1b[?2004h");
    const off = text.lastIndexOf("\x1b[?2004l");
    if (on !== -1 || off !== -1) this.on = on > off;
    this.tail = text.slice(-7);
  }
}

/** Collects one request line from socket chunks, decoding as a stream (a chunk can split a character). */
export class RequestReader {
  static readonly MAX_CHARS = 1_000_000;
  private readonly decoder = new TextDecoder("utf-8");
  private buf = "";

  /** Feeds a chunk. Returns the request line once its newline arrived, "overflow" when it grows too big, else null. */
  push(chunk: Uint8Array): string | "overflow" | null {
    this.buf += this.decoder.decode(chunk, { stream: true });
    const nl = this.buf.indexOf("\n");
    if (nl === -1) return this.buf.length > RequestReader.MAX_CHARS ? "overflow" : null;
    const line = this.buf.slice(0, nl);
    this.buf = "";
    return line;
  }
}
