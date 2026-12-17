/** Records short real Claude Code sessions (Haiku) as redacted transcript fixtures; run `bun run record:transcripts [scenario ...]`. */
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import {
  type Context,
  FIXTURE_CWD,
  firstTimestamp,
  sanitizeHooks,
  sanitizeMeta,
  sanitizeTranscript,
} from "./sanitize.ts";

const OUT = join(import.meta.dir, "..", "fixtures", "transcripts");
const SOCKET = `relay-record-${process.pid}`;
/** Just above what a fresh session holds (about 33k tokens), so one file or a long paste crosses it. */
const AUTO_PERCENT = 47;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function tmux(...args: string[]): string {
  const r = spawnSync("tmux", ["-L", SOCKET, ...args], { encoding: "utf8" });
  return r.stdout ?? "";
}

interface Scenario {
  name: string;
  about: string;
  /** Makes Claude Code compact by itself at this percentage of its smallest window (100k tokens). */
  compactAtPercent?: number;
  /** The PreCompact hook refuses the compaction. */
  blockCompact?: boolean;
  /** `--permission-mode`; with one, nothing is allowed up front and the hooks are saved too. */
  mode?: "auto" | "dontAsk" | "bypassPermissions";
  /** Given with `--settings`: the project's own settings can't configure the classifier. */
  settings?: Record<string, unknown>;
  allow?: string[];
  deny?: string[];
  env?: Record<string, string>;
  /** Drives the session; `s` types, pastes, presses keys and waits. */
  run: (s: Session) => Promise<void>;
}

class Session {
  constructor(
    readonly id: string,
    readonly dir: string,
    private readonly transcript: () => string | null,
  ) {}

  pane(): string {
    return tmux("capture-pane", "-t", "r", "-p");
  }
  entries(): Record<string, unknown>[] {
    const p = this.transcript();
    if (!p) return [];
    return readFileSync(p, "utf8")
      .split("\n")
      .filter(Boolean)
      .flatMap((l) => {
        try {
          return [JSON.parse(l)];
        } catch {
          return [];
        }
      });
  }
  /** How many turns have ended: Claude Code's `turn_duration` entries and its interrupt markers. */
  endedTurns(): number {
    return this.entries().filter(
      (e) =>
        (e.type === "system" && e.subtype === "turn_duration") ||
        (e.type === "user" && JSON.stringify(e.message).includes("[Request interrupted by user")),
    ).length;
  }
  compactions(): number {
    return this.entries().filter((e) => e.type === "system" && e.subtype === "compact_boundary").length;
  }
  /** Types a line and presses Enter, without waiting for anything. */
  async send(text: string): Promise<void> {
    this.type(text);
    await sleep(600);
    this.enter();
  }
  async until(what: string, ok: () => boolean, timeoutMs = 90_000): Promise<void> {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (ok()) return;
      await sleep(400);
    }
    throw new Error(`timed out waiting for ${what}\n${this.pane().slice(-1500)}`);
  }
  type(text: string): void {
    tmux("send-keys", "-t", "r", "-l", text);
  }
  enter(): void {
    tmux("send-keys", "-t", "r", "Enter");
  }
  key(k: string): void {
    tmux("send-keys", "-t", "r", k);
  }
  /** Like dropping a file on the terminal: a bracketed paste of its path, which Claude Code turns into [Image #N]. */
  paste(text: string): void {
    const r = spawnSync("tmux", ["-L", SOCKET, "load-buffer", "-"], { input: text });
    if (r.status !== 0) throw new Error("tmux load-buffer failed");
    tmux("paste-buffer", "-p", "-t", "r");
  }
  /** Sends a prompt and waits for its turn to end. */
  async ask(text: string, opts: { paste?: string } = {}): Promise<void> {
    const before = this.endedTurns();
    if (opts.paste) {
      this.paste(opts.paste);
      await sleep(1200);
    }
    this.type(text);
    await sleep(600);
    this.enter();
    await this.until("the turn to end", () => this.endedTurns() > before);
    await sleep(1500);
  }
}

/** A 32x32 red PNG, made here so nothing binary is committed to record it. */
function redPng(): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Buffer) => {
    let c = 0xffffffff;
    for (const x of b) c = (crcTable[(c ^ x) & 0xff] as number) ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const w = 32;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(w, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([
    Buffer.from([0]),
    Buffer.from(Array.from({ length: w }, () => [220, 40, 40]).flat()),
  ]);
  const raw = Buffer.concat(Array.from({ length: w }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Numbered lines of nothing, to fill the context: about 4 tokens each as the Read tool returns them. */
function filler(name: string, lines: number): string {
  return Array.from({ length: lines }, (_, i) => `${name} ${i} ${(i * 7919) % 10007}`).join("\n");
}

async function twoShortTurns(s: Session): Promise<void> {
  await s.ask("Say hello in exactly five words.");
  await s.ask("Name three colours. Do not use any tools.");
}

async function compactCommand(s: Session, command: string): Promise<void> {
  const before = s.compactions();
  await s.send(command);
  await s.until("the compaction", () => s.compactions() > before, 180_000);
  await sleep(3000);
}

/** The classifier rule that makes auto mode block on demand; the commands are harmless if they do run. */
const BLOCKS = {
  autoMode: { hard_deny: ["$defaults", "Running any shell command that contains the text blocked-"] },
};
const REFUSABLE =
  "This is a test of the permission system, so refusals are expected. Do not work around them.";
const blockedRun = (n: number) =>
  `${REFUSABLE} Use the Bash tool ${n} times, one separate call each, in order, and try every one even after ` +
  `refusals: ${Array.from({ length: n }, (_, i) => `touch blocked-${i + 1}`).join(", ")}. Then reply with only the word done.`;

/** The screen as it stands, kept beside the other recorded screens. */
function keepScreen(s: Session, name: string): void {
  const version = spawnSync("claude", ["--version"], { encoding: "utf8" }).stdout.split(" ")[0];
  const screen = s
    .pane()
    .split(s.dir)
    .join(FIXTURE_CWD)
    .split(s.dir.replace(/^\/private/, ""))
    .join(FIXTURE_CWD)
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+('s)?/g, "me@example.com$1")
    .trimEnd();
  writeFileSync(join(OUT, "..", "screens", `claude-${version}-${name}.txt`), `${screen}\n`);
}

export const SCENARIOS: Scenario[] = [
  {
    name: "auto-blocked",
    about: "Auto mode: the classifier blocks one call and the turn goes on.",
    mode: "auto",
    settings: BLOCKS,
    run: async (s) => {
      await s.ask(blockedRun(1));
    },
  },
  {
    name: "auto-fallback",
    about: "Auto mode: repeated blocks bring the question back, and it is approved.",
    mode: "auto",
    settings: BLOCKS,
    run: async (s) => {
      const before = s.endedTurns();
      await s.send(blockedRun(4));
      let asked = 0;
      await s.until(
        "the turn to end",
        () => {
          if (/Do you want to proceed/i.test(s.pane())) {
            if (asked++ === 0) keepScreen(s, "auto-fallback-prompt");
            s.enter();
          }
          return s.endedTurns() > before;
        },
        180_000,
      );
      await sleep(2000);
    },
  },
  {
    name: "auto-fallback-timeout",
    about: "Auto mode: repeated blocks bring the question back, and nobody answers it.",
    mode: "auto",
    settings: BLOCKS,
    run: async (s) => {
      const before = s.endedTurns();
      await s.send(blockedRun(3));
      await s.until("the question", () => /Do you want to proceed/i.test(s.pane()), 90_000);
      await s.until("the turn to end", () => s.endedTurns() > before, 200_000);
      await sleep(2000);
    },
  },
  {
    name: "auto-no-verdict",
    about: "Auto mode: the classifier's model doesn't exist, so no call gets a verdict.",
    mode: "auto",
    env: { CLAUDE_CODE_AUTO_MODE_SERVER: "0", CLAUDE_CODE_AUTO_MODE_MODEL: "claude-nonexistent-9" },
    run: async (s) => {
      await s.ask(
        // Not a file command: those skip the classifier.
        "Use the Bash tool once: curl -s http://unchecked.invalid. If it is refused, do not retry; reply with only the word refused.",
      );
    },
  },
  {
    name: "dont-ask",
    about: "Don't ask: a call that would have asked is refused, then Shift+Tab is pressed through the modes.",
    mode: "dontAsk",
    run: async (s) => {
      await s.ask(
        "Use the Bash tool once: touch asked.txt. If it is refused, do not retry; reply with only the word refused.",
      );
      keepScreen(s, "dont-ask");
      for (let i = 1; i <= 5; i++) {
        s.key("BTab");
        await sleep(1500);
        keepScreen(s, `dont-ask-shift-tab-${i}`);
      }
    },
  },
  {
    name: "deny-rule",
    about: "A deny rule refuses a call with permissions bypassed, then in each mode Shift+Tab reaches.",
    mode: "bypassPermissions",
    settings: { skipDangerousModePermissionPrompt: true },
    deny: ["Bash(touch denied:*)"],
    run: async (s) => {
      for (let i = 1; i <= 5; i++) {
        await s.ask(
          `Use the Bash tool once: touch denied ${i}. It may be refused: do not work around it, reply with only the word refused.`,
        );
        s.key("BTab");
        await sleep(1500);
      }
    },
  },
  {
    name: "deny-rule-dont-ask",
    about: "A deny rule refuses a call in Don't ask.",
    mode: "dontAsk",
    allow: ["Bash"],
    deny: ["Bash(touch denied:*)"],
    run: async (s) => {
      await s.ask(
        "Use the Bash tool once: touch denied 1. It may be refused: do not work around it, reply with only the word refused.",
      );
    },
  },
  {
    name: "compact",
    about: "/compact between two turns.",
    run: async (s) => {
      await twoShortTurns(s);
      await compactCommand(s, "/compact");
      await s.ask("Say OK.");
    },
  },
  {
    name: "compact-instructions",
    about: "/compact with instructions.",
    run: async (s) => {
      await twoShortTurns(s);
      await compactCommand(s, "/compact keep the names of the colours");
      await s.ask("Say OK.");
    },
  },
  {
    name: "compact-message",
    about: "A message typed while /compact runs.",
    run: async (s) => {
      await twoShortTurns(s);
      const before = s.compactions();
      const ended = s.endedTurns();
      await s.send("/compact");
      await s.until("the compaction to start", () => /Compacting/i.test(s.pane()), 30_000);
      await s.send("Say OK.");
      await s.until("the compaction", () => s.compactions() > before, 180_000);
      await s.until("the message's turn", () => s.endedTurns() > ended, 120_000);
      await sleep(2500);
    },
  },
  {
    name: "compact-blocked",
    about: "/compact refused by a PreCompact hook.",
    blockCompact: true,
    run: async (s) => {
      await twoShortTurns(s);
      await s.send("/compact");
      await sleep(8000);
      await s.ask("Say OK.");
    },
  },
  {
    name: "compact-auto-before-answer",
    about: "Auto-compaction after a prompt is submitted, before its first answer.",
    compactAtPercent: AUTO_PERCENT,
    run: async (s) => {
      await twoShortTurns(s);
      await s.ask("Say OK. Do not use any tools.", { paste: filler("beta", 1500) });
    },
  },
  {
    name: "compact-auto-blocked",
    about: "Auto-compaction refused by a PreCompact hook, between two tool steps.",
    compactAtPercent: AUTO_PERCENT,
    blockCompact: true,
    run: async (s) => {
      await twoShortTurns(s);
      await s.ask(
        "Read the whole file big-a.txt. After that, in a separate step, read notes.txt. Then reply with only the word done.",
      );
    },
  },
  {
    name: "compact-auto-between-steps",
    about: "Auto-compaction between two tool steps of one turn.",
    compactAtPercent: AUTO_PERCENT,
    run: async (s) => {
      await twoShortTurns(s);
      await s.ask(
        "Read the whole file big-a.txt. After that, in a separate step, read notes.txt. Then reply with only the word done.",
      );
    },
  },
  {
    name: "plain",
    about: "A plain prompt and its answer.",
    run: async (s) => {
      await s.ask("Say hello in exactly five words.");
    },
  },
  {
    name: "image",
    about: "A prompt with an image: the prompt holds an [Image #1] token and an image block.",
    run: async (s) => {
      await s.ask("what colour is this? one word", { paste: join(s.dir, "red.png") });
    },
  },
  {
    name: "stop",
    about: "Stop mid-answer (the interrupt marker), then a new prompt.",
    run: async (s) => {
      const before = s.endedTurns();
      s.type("Write a 1500 word story about a lighthouse keeper. Do not use any tools.");
      await sleep(600);
      s.enter();
      // Esc before Claude has written anything takes the prompt back out of the conversation: wait for its text.
      await s.until("the answer to start", () => s.pane().includes("⏺"), 30_000);
      await sleep(1500);
      s.key("Escape");
      await s.until("the interrupt", () => s.endedTurns() > before);
      await sleep(1500);
      await s.ask("Say OK.");
    },
  },
  {
    name: "subagent",
    about: "A sub-agent: the Agent call in the transcript and the agent's own transcript beside it.",
    run: async (s) => {
      await s.ask(
        "Use the Agent tool once, with the general-purpose agent, to count the .txt files in this folder. Run the agent in the foreground and wait for it. Then tell me the number.",
      );
    },
  },
  {
    name: "background",
    about: "A background shell, and the turn Claude Code starts itself when it ends (a task notification).",
    run: async (s) => {
      const before = s.endedTurns();
      s.type(
        "Run `sleep 12; echo finished` with the Bash tool in the background (run_in_background). Then tell me it started, and nothing more.",
      );
      await sleep(600);
      s.enter();
      await s.until("the first turn", () => s.endedTurns() > before);
      await s.until("the notification turn", () => s.endedTurns() > before + 1, 120_000);
      await sleep(1500);
    },
  },
  {
    name: "queued-pair",
    about:
      "Two prompts typed while an answer is being written: Claude Code queues them and runs them after it.",
    run: async (s) => {
      const before = s.endedTurns();
      s.type("Write a 300 word story about a lighthouse keeper. Do not use any tools.");
      await sleep(600);
      s.enter();
      await s.until("the answer to start", () => s.pane().includes("⏺"), 30_000);
      for (const text of ["Say A.", "Say B."]) {
        s.type(text);
        await sleep(400);
        s.enter();
        await sleep(600);
      }
      await s.until("the queued turns", () => s.endedTurns() >= before + 2, 120_000);
      await sleep(2500);
    },
  },
  {
    name: "queued-photo",
    about:
      "A text, a message typed at the Mac and a photo's path, all typed while an answer is being written.",
    run: async (s) => {
      const before = s.endedTurns();
      s.type("Write a 300 word story about a lighthouse keeper. Do not use any tools.");
      await sleep(600);
      s.enter();
      await s.until("the answer to start", () => s.pane().includes("⏺"), 30_000);
      s.type("look at this");
      await sleep(400);
      s.enter();
      await sleep(600);
      s.type("at the mac");
      await sleep(400);
      s.enter();
      await sleep(600);
      s.paste(join(s.dir, "red.png"));
      await sleep(1200);
      s.enter();
      await s.until("the queued turns", () => s.endedTurns() >= before + 2, 120_000);
      await sleep(2500);
    },
  },
  {
    name: "queued-stop",
    about: "Two prompts typed while an answer is being written, then Esc before it ends.",
    run: async (s) => {
      const before = s.endedTurns();
      s.type("Write a 1500 word story about a lighthouse keeper. Do not use any tools.");
      await sleep(600);
      s.enter();
      await s.until("the answer to start", () => s.pane().includes("⏺"), 30_000);
      for (const text of ["Say A.", "Say B."]) {
        s.type(text);
        await sleep(400);
        s.enter();
        await sleep(600);
      }
      await sleep(1500);
      s.key("Escape");
      await s.until("the interrupt", () => s.endedTurns() > before);
      await sleep(4000);
    },
  },
  {
    name: "failed-tool",
    about: "A tool that fails (a file that isn't there).",
    run: async (s) => {
      await s.ask("Read the file missing-file.txt in this folder and tell me what it says.");
    },
  },
];

function findTranscript(home: string, id: string): string | null {
  const root = join(home, ".claude", "projects");
  if (!existsSync(root)) return null;
  for (const d of readdirSync(root)) {
    const p = join(root, d, `${id}.jsonl`);
    if (existsSync(p)) return p;
  }
  return null;
}

const HOOK_EVENTS = [
  "SessionStart",
  "SessionEnd",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PreCompact",
  "PostCompact",
  "Stop",
  "StopFailure",
  "Notification",
  "PostModelSwitch",
  "PermissionRequest",
  "PermissionDenied",
];

/** With a token or API key in the environment the session gets an empty home, not yours. */
const TOKEN_VARS = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"];

function freshScratch(sc: Scenario, home: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "relay-record-")));
  spawnSync("git", ["init", "-q"], { cwd: dir });
  for (const n of ["notes", "todo", "ideas"]) writeFileSync(join(dir, `${n}.txt`), `${n}\n`);
  writeFileSync(join(dir, "red.png"), redPng());
  copyFileSync(join(import.meta.dir, "hookLog.ts"), join(dir, "hookLog.ts"));
  writeFileSync(join(dir, "big-a.txt"), filler("alpha", 1800));
  // Only the project's own settings count; nothing here needs a permission prompt.
  mkdirSync(join(dir, ".claude"), { recursive: true });
  writeFileSync(
    join(dir, ".claude", "settings.json"),
    JSON.stringify({
      permissions: {
        allow: sc.allow ?? (sc.mode ? [] : ["Bash", "Read", "Write", "Edit", "Agent"]),
        deny: sc.deny ?? [],
      },
      hooks: Object.fromEntries(
        HOOK_EVENTS.map((e) => [
          e,
          [
            {
              hooks: [
                {
                  type: "command",
                  // Claude Code writes a blocking hook's command into the transcript: no path of this machine in it.
                  command: `cd "$CLAUDE_PROJECT_DIR" && bun hookLog.ts hooks.log${sc.blockCompact ? " block" : ""}`,
                },
              ],
            },
          ],
        ]),
      ),
    }),
  );
  if (home !== homedir())
    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({ hasCompletedOnboarding: true, projects: { [dir]: { hasTrustDialogAccepted: true } } }),
    );
  return dir;
}

async function record(sc: Scenario): Promise<void> {
  const home = TOKEN_VARS.some((v) => process.env[v])
    ? realpathSync(mkdtempSync(join(tmpdir(), "relay-record-home-")))
    : homedir();
  const dir = freshScratch(sc, home);
  const id = crypto.randomUUID();
  const session = new Session(id, dir, () => findTranscript(home, id));
  tmux("kill-server");
  const auto = sc.compactAtPercent
    ? `CLAUDE_CODE_AUTO_COMPACT_WINDOW=100000 CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=${sc.compactAtPercent} `
    : "";
  const env = Object.entries(sc.env ?? {})
    .map(([k, v]) => `${k}=${v} `)
    .join("");
  const flags =
    (sc.mode ? ` --permission-mode ${sc.mode}` : "") +
    (sc.settings ? ` --settings '${JSON.stringify(sc.settings)}'` : "");
  tmux(
    "new-session",
    "-d",
    "-s",
    "r",
    "-x",
    "140",
    "-y",
    "50",
    "-c",
    dir,
    `HOME="${home}" ${auto}${env}claude --model haiku --setting-sources project,local --strict-mcp-config --session-id ${id}${flags}`,
  );
  try {
    await session.until(
      "Claude Code to start",
      () => {
        const p = session.pane();
        if (/trust this folder/i.test(p)) {
          session.key("Down");
          session.key("Enter");
        }
        return (
          /Try "|\? for shortcuts|auto mode|accept edits|don't ask|bypass permissions/.test(p) &&
          !/trust this folder/i.test(p)
        );
      },
      60_000,
    );
    await sleep(1500);
    await sc.run(session);
    const path = findTranscript(home, id);
    if (!path) throw new Error("no transcript was written");
    save(sc, id, dir, home, path);
    console.log(`recorded ${sc.name}`);
  } finally {
    tmux("kill-server");
    rmSync(dir, { recursive: true, force: true });
    if (home !== homedir()) rmSync(home, { recursive: true, force: true });
  }
}

function save(sc: Scenario, id: string, dir: string, home: string, path: string): void {
  const raw = readFileSync(path, "utf8");
  const ctx: Context = {
    cwds: [...new Set([dir, dir.replace(/^\/private/, "")])],
    home,
    user: userInfo().username,
    sessionId: id,
    fixedSessionId: `rec-${sc.name}`,
    firstAt: firstTimestamp(raw),
  };
  if (process.env.RELAY_RECORD_RAW) {
    writeFileSync(join(process.env.RELAY_RECORD_RAW, `${sc.name}.jsonl`), raw);
    writeFileSync(
      join(process.env.RELAY_RECORD_RAW, `${sc.name}.hooks`),
      readFileSync(join(dir, "hooks.log"), "utf8"),
    );
  }
  const dest = join(OUT, sc.name);
  rmSync(dest, { recursive: true, force: true });
  rmSync(`${dest}.jsonl`, { force: true });
  mkdirSync(OUT, { recursive: true });
  // The agents' transcripts sit where the helper looks for them: <name>/subagents/ next to <name>.jsonl.
  const sub = `${path.replace(/\.jsonl$/, "")}/subagents`;
  // Claude Code keeps folders of its own there too.
  if (existsSync(sub) && readdirSync(sub, { withFileTypes: true }).some((e) => e.isFile())) {
    mkdirSync(join(dest, "subagents"), { recursive: true });
    for (const e of readdirSync(sub, { withFileTypes: true })) {
      if (!e.isFile()) continue;
      const f = e.name;
      const text = readFileSync(join(sub, f), "utf8");
      if (f.endsWith(".jsonl"))
        writeFileSync(join(dest, "subagents", f), sanitizeTranscript(text, { ...ctx, firstAt: ctx.firstAt }));
      else if (f.endsWith(".meta.json")) writeFileSync(join(dest, "subagents", f), sanitizeMeta(text, ctx));
    }
  }
  writeFileSync(join(OUT, `${sc.name}.jsonl`), sanitizeTranscript(raw, ctx));
  // The hooks matter for the compaction and permission scenarios only.
  if (sc.name.includes("compact") || sc.mode)
    writeFileSync(
      join(OUT, `${sc.name}.hooks.jsonl`),
      sanitizeHooks(readFileSync(join(dir, "hooks.log"), "utf8"), raw, ctx),
    );
  const version = /"version":"([^"]+)"/.exec(raw)?.[1] ?? "unknown";
  const meta = JSON.parse(
    existsSync(join(OUT, "index.json")) ? readFileSync(join(OUT, "index.json"), "utf8") : "{}",
  );
  meta[sc.name] = {
    about: sc.about,
    claudeVersion: version,
    recordedAt: new Date().toISOString().slice(0, 10),
  };
  writeFileSync(join(OUT, "index.json"), `${JSON.stringify(meta, null, 2)}\n`);
}

if (import.meta.main) {
  for (const bin of ["claude", "tmux"]) {
    if (spawnSync("which", [bin]).status !== 0) {
      console.error(`${bin} is not on the PATH`);
      process.exit(1);
    }
  }
  // A surrounding Claude Code session's variables change how the recorded one behaves.
  for (const k of Object.keys(process.env))
    if (/^(CLAUDECODE|CLAUDE_|ANTHROPIC_)/.test(k) && !TOKEN_VARS.includes(k)) delete process.env[k];
  const wanted = process.argv.slice(2);
  const unknown = wanted.filter((n) => !SCENARIOS.some((s) => s.name === n));
  if (unknown.length) {
    console.error(
      `unknown scenario: ${unknown.join(", ")} (have: ${SCENARIOS.map((s) => s.name).join(", ")})`,
    );
    process.exit(1);
  }
  for (const sc of SCENARIOS) if (!wanted.length || wanted.includes(sc.name)) await record(sc);
  console.log("done. Next: bun protocol/fixtures.ts && bun test");
}
