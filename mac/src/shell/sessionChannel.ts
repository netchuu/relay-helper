/** One way into a session whose pty Relay holds: `relay wrap`, `relay host` and `relay shell` all use it. */
import { Terminal } from "@xterm/headless";
import { isForeground, KEY_BYTES, type KeyName } from "./ptyKeys.ts";
import { answerRequest, DraftTracker, PasteModeTracker, type TypeReply } from "./ptyShell.ts";

export interface SessionChannel {
  write(data: string | Uint8Array): void;
  /** Presses one key of the byte table, alone. */
  key(name: KeyName): void;
  /** What the screen shows, one line per row, with the text attributes as SGR codes (as `capture-pane -e` gives). */
  screen(): Promise<string>;
  /** False once the program in the pty has ended. */
  readonly alive: boolean;
  /** Whether the program is the foreground group of the pty. */
  inFront(pid?: number): Promise<boolean>;
}

/** The pty's process and its terminal, as Bun hands them out. */
export interface PtyChild {
  proc: { pid: number; exitCode: number | null };
  term: { write(data: string | Uint8Array): void; resize(cols: number, rows: number): void };
}

/** Only the last bytes of output are kept unread: parsing waits for a screen request, so a long redraw costs nothing. */
const UNREAD_MAX = 2_000_000;

export interface OwnedOptions {
  /** `agent`: the pty runs Claude Code itself. `shell`: it runs a shell, and Claude Code (the request's pid) runs under it. */
  kind: "agent" | "shell";
  token: string;
  cols: number;
  rows: number;
}

export class OwnedChannel implements SessionChannel {
  readonly paste = new PasteModeTracker();
  readonly draft = new DraftTracker();
  private child: PtyChild | null = null;
  private readonly screenTerm: Terminal;
  private unread: Uint8Array[] = [];
  private unreadBytes = 0;

  constructor(private readonly opts: OwnedOptions) {
    this.screenTerm = new Terminal({
      cols: opts.cols,
      rows: opts.rows,
      scrollback: 500,
      allowProposedApi: true,
    });
  }

  bind(child: PtyChild): void {
    this.child = child;
  }

  get alive(): boolean {
    return this.child !== null && this.child.proc.exitCode === null;
  }

  /** What the pty wrote. */
  output(data: Uint8Array): void {
    this.paste.feed(data);
    this.unread.push(data.slice());
    this.unreadBytes += data.length;
    while (this.unreadBytes > UNREAD_MAX && this.unread.length > 1)
      this.unreadBytes -= (this.unread.shift() as Uint8Array).length;
  }

  /** What the person typed; `typed` is the part that counts toward a draft when it differs (terminal replies removed). */
  input(data: Uint8Array | string, typed: Uint8Array | string = data): void {
    if (typed.length > 0) this.draft.feed(typed);
    this.child?.term.write(data);
  }

  write(data: string | Uint8Array): void {
    this.draft.feed(data);
    this.child?.term.write(data);
  }

  key(name: KeyName): void {
    this.write(KEY_BYTES[name]);
  }

  resize(cols: number, rows: number): void {
    this.screenTerm.resize(cols, rows);
    this.child?.term.resize(cols, rows);
  }

  async inFront(pid?: number): Promise<boolean> {
    const child = this.child;
    if (!child || child.proc.exitCode !== null) return false;
    return isForeground(
      this.opts.kind === "shell" && pid !== undefined ? pid : child.proc.pid,
      child.proc.pid,
    );
  }

  async screen(): Promise<string> {
    const chunks = this.unread;
    this.unread = [];
    this.unreadBytes = 0;
    for (const chunk of chunks) this.screenTerm.write(chunk);
    await new Promise<void>((done) => this.screenTerm.write("", done));
    return renderScreen(this.screenTerm);
  }

  /** Answers one typing request line from the pty's socket. */
  handle(line: string): Promise<TypeReply> {
    const child = this.child;
    return answerRequest(line, {
      token: this.opts.token,
      shellPid: child?.proc.pid ?? 0,
      isForeground: (pid) => this.inFront(pid),
      hasDraft: () => this.draft.pending,
      sentEnter: () => this.draft.feed("\r"),
      stashed: () => this.draft.stash(),
      pasteOn: () => this.paste.on,
      write: (d) => this.write(d),
      sleep: (ms) => Bun.sleep(ms),
      now: () => Date.now(),
    });
  }
}

/** The visible rows, each with its attributes as SGR codes, and no blank rows at the end. */
export function renderScreen(term: Terminal): string {
  const buf = term.buffer.active;
  const lines: string[] = [];
  const scratch = buf.getNullCell();
  for (let y = 0; y < term.rows; y++) {
    const line = buf.getLine(buf.baseY + y);
    const cells: { chars: string; style: string; width: number }[] = [];
    for (let x = 0; line && x < line.length; x++) {
      const c = line.getCell(x, scratch);
      if (!c) break;
      cells.push({ chars: c.getChars(), style: sgrOf(c), width: c.getWidth() });
    }
    while (cells.length > 0) {
      const last = cells[cells.length - 1] as { chars: string; style: string };
      if (last.style !== "" || (last.chars !== "" && last.chars !== " ")) break;
      cells.pop();
    }
    let out = "";
    let current = "";
    for (const c of cells) {
      if (c.width === 0) continue;
      if (c.style !== current) {
        out += `\x1b[0m${c.style}`;
        current = c.style;
      }
      out += c.chars === "" ? " " : c.chars;
    }
    lines.push(current ? `${out}\x1b[0m` : out);
  }
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.join("\n");
}

type Cell = ReturnType<Terminal["buffer"]["active"]["getNullCell"]>;

function sgrOf(c: Cell): string {
  const codes: string[] = [];
  if (c.isBold()) codes.push("1");
  if (c.isDim()) codes.push("2");
  if (c.isItalic()) codes.push("3");
  if (c.isUnderline()) codes.push("4");
  if (c.isBlink()) codes.push("5");
  if (c.isInverse()) codes.push("7");
  if (c.isInvisible()) codes.push("8");
  if (c.isStrikethrough()) codes.push("9");
  if (!c.isFgDefault()) {
    const n = c.getFgColor();
    codes.push(c.isFgRGB() ? `38;2;${(n >> 16) & 255};${(n >> 8) & 255};${n & 255}` : `38;5;${n}`);
  }
  if (!c.isBgDefault()) {
    const n = c.getBgColor();
    codes.push(c.isBgRGB() ? `48;2;${(n >> 16) & 255};${(n >> 8) & 255};${n & 255}` : `48;5;${n}`);
  }
  return codes.length > 0 ? `\x1b[${codes.join(";")}m` : "";
}
