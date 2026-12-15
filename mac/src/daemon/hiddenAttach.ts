import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { CHILD_PATH } from "../config.ts";
import { relayHome } from "../home.ts";
import { log } from "../log.ts";
import { type Proc, snapshotProcs } from "../platform/foreground.ts";
import { answerHostRequest } from "../shell/ptyHost.ts";
import { RequestReader } from "../shell/ptyShell.ts";
import { OwnedChannel } from "../shell/sessionChannel.ts";
import { detectDialog } from "./dialogs.ts";
import { agentRowEnded, listAgents } from "./ledger.ts";
import { promptTextRead } from "./promptLine.ts";
import { attachTarget, type PtyBindings, resolveAttach } from "./ptyBindings.ts";
import type { Registry, SessionRecord } from "./registry.ts";

const DEFAULT_SIZE = { cols: 120, rows: 40 };
const IDLE_MS = 60_000;
const FOLLOW_MS = 1_000;
const READY_MAX_MS = 10_000;
const CLAUDE_COMMAND = /^(\S*\/)?claude(\s|$)/;
const PS_TTY = /^(ttys\d+|pts\/\d+|tty\d+)$/;

interface Row {
  id?: string;
  name?: string;
  sessionId: string;
  cwd?: string;
  kind?: string;
  pid?: number;
  state?: string;
}

interface Size {
  cols: number;
  rows: number;
}

/** The size of a terminal device, from `stty size` (the same on macOS and Linux); null when it can't be read. */
export async function sttySize(tty: string): Promise<Size | null> {
  try {
    const proc = Bun.spawn(["stty", "size"], {
      stdin: Bun.file(tty),
      stdout: "pipe",
      stderr: "ignore",
      env: { PATH: CHILD_PATH },
    });
    const text = await new Response(proc.stdout).text();
    await proc.exited;
    const m = /^(\d+)\s+(\d+)\s*$/.exec(text.trim());
    const [rows, cols] = [Number(m?.[1]), Number(m?.[2])];
    return m && rows >= 5 && cols >= 20 ? { cols, rows } : null;
  } catch {
    return null;
  }
}

/**
 * The size a hidden client must have: Claude Code's daemon gives every client the smallest width, and a hidden client
 * larger than the visible one in either dimension garbles the visible screen. Null when no one is attached.
 */
export function sizeToMatch(sizes: Size[]): Size | null {
  if (sizes.length === 0) return null;
  return {
    cols: Math.min(...sizes.map((s) => s.cols)),
    rows: Math.min(...sizes.map((s) => s.rows)),
  };
}

interface View {
  socket: string;
  token: string;
  proc: { pid: number; exitCode: number | null; kill(sig?: number | NodeJS.Signals): void };
  channel: OwnedChannel;
  server: Server;
  size: Size;
  /** The agent rows at open, which name the session for finding its viewers. */
  rows: Row[];
  stopIdle: () => void;
  follow: ReturnType<typeof setInterval>;
  closing: boolean;
}

export interface HiddenAttachOptions {
  registry: Registry;
  ptys: PtyBindings;
  claudeBin: () => string | null | undefined;
  /** The output of `claude agents --json --all`, taken fresh at each open. */
  list?: () => Promise<string>;
  procs?: () => Promise<Proc[]>;
  sizeOf?: (tty: string) => Promise<Size | null>;
  dir?: string;
  idleMs?: number;
  /** Runs `fn` after `ms` and returns what cancels it; a test drives it by hand. */
  schedule?: (fn: () => void, ms: number) => () => void;
  followMs?: number;
  /** How long a new client may take to show its prompt before the message is typed anyway. */
  readyMaxMs?: number;
}

function unrefTimer(fn: () => void, ms: number): () => void {
  const t = setTimeout(fn, ms);
  t.unref();
  return () => clearTimeout(t);
}

/**
 * A `claude attach <id>` the helper runs in a pty of its own for a session Claude Code's daemon holds, so a message can
 * be typed even when no terminal shows it. Opened when a message is sent, closed when idle.
 */
export class HiddenAttach {
  private readonly views = new Map<string, View>();
  private readonly opening = new Map<string, Promise<{ socket: string; token: string } | null>>();

  constructor(private readonly o: HiddenAttachOptions) {}

  /** Whether a message to the session could go through a hidden client (no I/O; `open` checks for real). */
  can(s: SessionRecord): boolean {
    return (
      s.kind === "background" &&
      s.status !== "ended" &&
      !s.idleStopped &&
      !!s.pid &&
      !s.ptySocket &&
      !!this.o.claudeBin()
    );
  }

  /** The terminal to type into, opened if need be; null when the session has no live process to attach to. */
  open(sessionId: string): Promise<{ socket: string; token: string } | null> {
    const view = this.views.get(sessionId);
    if (view && !view.closing && view.proc.exitCode === null) {
      this.touch(view);
      return Promise.resolve({ socket: view.socket, token: view.token });
    }
    let run = this.opening.get(sessionId);
    if (!run) {
      run = this.start(sessionId)
        .catch((err) => {
          log.warn("hidden attach failed", { sessionId, err: String(err) });
          return null;
        })
        .finally(() => this.opening.delete(sessionId));
      this.opening.set(sessionId, run);
    }
    return run;
  }

  /** The terminal of a client that is already open, without opening one or counting as use. */
  peek(sessionId: string): { socket: string; token: string } | null {
    const view = this.views.get(sessionId);
    return view && !view.closing && view.proc.exitCode === null
      ? { socket: view.socket, token: view.token }
      : null;
  }

  /** Removes the sockets of hidden clients a helper that went down left behind, and the routes that named them. */
  sweep(): void {
    const dir = this.o.dir ?? join(relayHome(), "pty");
    try {
      for (const name of readdirSync(dir))
        if (/^a-[0-9a-f]{8}\.sock$/.test(name)) {
          rmSync(join(dir, name), { force: true });
          this.o.registry.clearPty(join(dir, name));
        }
    } catch {
      // no folder yet
    }
  }

  /** Counts a message to one of this client's sockets as use; false for any other socket. */
  touchSocket(socket: string): boolean {
    for (const view of this.views.values())
      if (view.socket === socket && !view.closing && view.proc.exitCode === null) {
        this.touch(view);
        return true;
      }
    return false;
  }

  has(sessionId: string): boolean {
    return this.views.has(sessionId);
  }

  close(sessionId: string): void {
    const view = this.views.get(sessionId);
    if (view) this.end(sessionId, view);
  }

  closeAll(): void {
    for (const id of [...this.views.keys()]) this.close(id);
  }

  private touch(view: View): void {
    view.stopIdle();
    view.stopIdle = (this.o.schedule ?? unrefTimer)(() => this.closeView(view), this.o.idleMs ?? IDLE_MS);
  }

  private closeView(view: View): void {
    for (const [id, v] of this.views) if (v === view) this.end(id, v);
  }

  private end(sessionId: string, view: View): void {
    if (view.closing) return;
    view.closing = true;
    view.stopIdle();
    clearInterval(view.follow);
    this.views.delete(sessionId);
    this.o.ptys.unregister(view.socket);
    view.server.close();
    rmSync(view.socket, { force: true });
    // Ctrl+Z is the key that detaches, but a hangup ends the client the same way and can't be mistaken for typing.
    if (view.proc.exitCode === null) view.proc.kill("SIGHUP");
  }

  private async start(sessionId: string): Promise<{ socket: string; token: string } | null> {
    const claude = this.o.claudeBin();
    if (!claude) return null;
    // A row taken now: attach wakes a stopped session, and an older snapshot can still show it running.
    const rows = (JSON.parse(await (this.o.list ?? (() => listAgents(claude)))()) as Row[]).filter(
      (r) => typeof r?.sessionId === "string",
    );
    const row = rows.find((r) => r.sessionId === sessionId);
    if (!row || row.kind !== "background" || !row.pid || agentRowEnded(row)) return null;

    const size = await this.viewerSize(sessionId, rows, 0);
    const start = size ?? DEFAULT_SIZE;
    const dir = this.o.dir ?? join(relayHome(), "pty");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const socket = join(dir, `a-${randomBytes(4).toString("hex")}.sock`);
    const token = randomBytes(16).toString("hex");
    const channel = new OwnedChannel({ kind: "agent", token, ...start });
    const env: Record<string, string | undefined> = {
      ...process.env,
      PATH: CHILD_PATH,
      TERM: process.env.TERM || "xterm-256color",
    };
    delete env.RELAY_INTERNAL;
    delete env.RELAY_PTY;
    delete env.RELAY_PTY_TOKEN;
    // `claude attach` knows a daemon session by its short id; the session's full id is "No session matching".
    const target = row.id ?? sessionId;
    const proc = Bun.spawn([claude, "attach", target], {
      cwd: row.cwd || undefined,
      env,
      terminal: {
        ...start,
        data(_t: unknown, data: Uint8Array) {
          channel.output(data);
        },
      },
    } as Parameters<typeof Bun.spawn>[1]);
    const term = (
      proc as unknown as {
        terminal: { write(d: string | Uint8Array): void; resize(c: number, r: number): void; close(): void };
      }
    ).terminal;
    channel.bind({ proc, term });

    const server = createServer((sock: Socket) => {
      const reader = new RequestReader();
      sock.on("error", () => {});
      sock.on("data", async (chunk: Buffer) => {
        const line = reader.push(chunk);
        if (line === null) return;
        if (line === "overflow") return void sock.end();
        const reply = await answerHostRequest(line, {
          token,
          screen: () => channel.screen(),
          release: () => {},
          resize: () => {},
          type: (req) => channel.handle(req),
        });
        sock.end(`${JSON.stringify(reply)}\n`);
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socket, resolve);
    }).catch((err) => {
      proc.kill("SIGHUP");
      throw err;
    });
    chmodSync(socket, 0o600);

    const view: View = {
      socket,
      token,
      proc,
      channel,
      server,
      size: start,
      rows,
      stopIdle: () => {},
      follow: setInterval(() => void this.follow(sessionId, view), this.o.followMs ?? FOLLOW_MS),
      closing: false,
    };
    view.follow.unref();
    this.views.set(sessionId, view);
    void proc.exited.then(() => {
      if (!view.closing) {
        // The session ended while attached, or the client left on its own.
        if (this.views.get(sessionId) === view) this.end(sessionId, view);
      }
      term.close();
    });
    this.o.ptys.register({
      socket,
      token,
      pid: proc.pid,
      argv: [claude, "attach", target],
      target: sessionId,
    });
    // Start-up hooks keep drawing before the prompt: a message typed earlier finds a screen with no prompt.
    for (
      const began = Date.now();
      Date.now() - began < (this.o.readyMaxMs ?? READY_MAX_MS) && proc.exitCode === null;
      await Bun.sleep(25)
    ) {
      const screen = await channel.screen();
      if (promptTextRead(screen) !== undefined || detectDialog(screen)) break;
    }
    this.touch(view);
    return view.closing ? null : { socket, token };
  }

  /** The visible clients' size: processes running `claude attach` for this session, read from their terminals. */
  private async viewerSize(sessionId: string, rows: Row[], ownPid: number): Promise<Size | null> {
    const procs = await (this.o.procs ?? snapshotProcs)().catch(() => []);
    const sizeOf = this.o.sizeOf ?? ((tty: string) => sttySize(tty));
    const sizes: Size[] = [];
    for (const p of procs) {
      if (p.pid === ownPid || !PS_TTY.test(p.tty) || !CLAUDE_COMMAND.test(p.command)) continue;
      const arg = attachTarget(p.command.split(/\s+/));
      if (!arg || resolveAttach(arg, rows) !== sessionId) continue;
      const size = await sizeOf(`/dev/${p.tty}`);
      if (size) sizes.push(size);
    }
    return sizeToMatch(sizes);
  }

  /** Follows the visible terminal's size while the hidden client is open. */
  private async follow(sessionId: string, view: View): Promise<void> {
    if (view.closing) return;
    try {
      const next = await this.viewerSize(sessionId, view.rows, view.proc.pid);
      if (next && !view.closing && (next.cols !== view.size.cols || next.rows !== view.size.rows)) {
        view.size = next;
        view.channel.resize(next.cols, next.rows);
      }
    } catch {
      // the next look tries again
    }
  }
}
