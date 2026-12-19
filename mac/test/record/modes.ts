/**
 * Records permission modes on real Claude Code (Haiku) in tmux, with a scratch helper playing the phone:
 * `CLAUDE_CODE_OAUTH_TOKEN=… bun mac/test/record/modes.ts [scenario ...]`.
 */
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { SCENARIOS } from "./modeScenarios.ts";
import { type Context, firstTimestamp, sanitizeModes, sanitizeTranscript } from "./sanitize.ts";

const OUT = join(import.meta.dir, "..", "fixtures", "modes");
const CLI = join(import.meta.dir, "..", "..", "src", "cli.ts");
const SOCKET = `relay-modes-${process.pid}`;
/**
 * What every process here starts with. Passed explicitly: Bun hands a child the environment it started with, and the
 * terminal and Relay variables of the surrounding session would route the scratch helper's keys into that session.
 * An installed Relay on PATH would wrap the recorded `claude`.
 */
const CLEAN: Record<string, string> = Object.fromEntries(
  Object.entries(process.env as Record<string, string>).filter(
    ([k]) =>
      /OAUTH_TOKEN|API_KEY/.test(k) ||
      !/^(CLAUDE|ANTHROPIC_|TMUX|RELAY_|TERM_PROGRAM|WEZTERM|KITTY|ITERM|ZELLIJ|STY|ZED)/.test(k),
  ),
);
CLEAN.PATH = (CLEAN.PATH ?? "")
  .split(":")
  .filter((d) => !d.includes("/.relay/"))
  .join(":");
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const tmux = (...args: string[]) =>
  spawnSync("tmux", ["-L", SOCKET, ...args], { env: CLEAN, encoding: "utf8" }).stdout ?? "";

export class Session {
  private daemon: ReturnType<typeof Bun.spawn> | null = null;
  constructor(
    readonly id: string,
    readonly dir: string,
    readonly outside: string,
    readonly home: string,
    readonly log: string,
  ) {}

  env(): Record<string, string> {
    return {
      ...CLEAN,
      HOME: this.home,
      RELAY_HOME: join(this.home, ".relay"),
    };
  }

  write(entry: object): void {
    appendFileSync(this.log, `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
  }

  cli(...args: string[]): string {
    const r = spawnSync("bun", [CLI, ...args], { env: this.env(), encoding: "utf8" });
    if (r.status !== 0) throw new Error(`relay ${args[0]}: ${r.stderr}${r.stdout}`);
    return r.stdout;
  }

  async startHelper(): Promise<void> {
    this.daemon = Bun.spawn(["bun", CLI, "daemon"], {
      env: this.env(),
      stdout: Bun.file(join(this.home, "daemon.log")),
      stderr: Bun.file(join(this.home, "daemon.err")),
    });
    await this.until("the helper", async () => (await this.rpc("prompts.open")).result !== undefined, 20_000);
  }

  async stopHelper(): Promise<void> {
    this.daemon?.kill();
    await this.daemon?.exited;
    this.daemon = null;
  }

  async rpc(method: string, params: object = {}): Promise<{ result?: any; error?: any }> {
    try {
      const res = await fetch("http://relay/admin/rpc", {
        method: "POST",
        unix: join(this.home, ".relay", "hook.sock"),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ method, params }),
      });
      return (await res.json()) as { result?: any; error?: any };
    } catch {
      return {};
    }
  }

  /** What the phone shows now, and what the terminal shows, under one name. */
  async look(label: string): Promise<void> {
    const sessions = (await this.rpc("sessions.list")).result as any[] | undefined;
    const prompts = (await this.rpc("prompts.open")).result as any[] | undefined;
    const me = sessions?.find((s) => s.id === this.id);
    const agents = spawnSync("claude", ["agents", "--json"], { env: this.env(), encoding: "utf8" }).stdout;
    let listed: string | null = null;
    try {
      listed = (JSON.parse(agents) as any[]).find((a) => a.sessionId === this.id)?.status ?? null;
    } catch {}
    this.write({
      kind: "look",
      label,
      status: me?.status ?? null,
      permissionMode: me?.permissionMode ?? null,
      prompts: (prompts ?? []).map((p) => p.payload?.toolName ?? p.payload?.kind),
      agents: listed,
      screen: this.pane(),
    });
  }

  pane(): string {
    return tmux("capture-pane", "-t", "r", "-p");
  }
  key(...keys: string[]): void {
    this.write({ kind: "computer", keys });
    for (const k of keys) tmux("send-keys", "-t", "r", k);
  }
  async send(text: string): Promise<void> {
    tmux("send-keys", "-t", "r", "-l", text);
    await sleep(700);
    tmux("send-keys", "-t", "r", "Enter");
  }

  async until(what: string, ok: () => boolean | Promise<boolean>, timeoutMs = 90_000): Promise<void> {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (await ok()) return;
      await sleep(400);
    }
    throw new Error(`timed out waiting for ${what}\n${this.pane().slice(-2000)}`);
  }

  entries(): Record<string, any>[] {
    return readFileSync(this.log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  }
  hooks(event: string): Record<string, any>[] {
    return this.entries().filter((e) => e.kind === "hook" && e.payload.hook_event_name === event);
  }
  async hook(event: string, count: number, timeoutMs?: number): Promise<void> {
    await this.until(`${event} #${count}`, () => this.hooks(event).length >= count, timeoutMs);
    await sleep(1500);
  }

  async open(count = 1): Promise<any[]> {
    let prompts: any[] = [];
    await this.until(`${count} open prompt(s)`, async () => {
      prompts = (await this.rpc("prompts.open")).result ?? [];
      return prompts.length >= count;
    });
    await sleep(1500);
    return prompts.sort((a, b) => a.createdAt - b.createdAt);
  }

  async phone(method: string, params: Record<string, unknown>, label?: string): Promise<void> {
    const prompts = ((await this.rpc("prompts.open")).result ?? []) as any[];
    const prompt = prompts.find((p) => p.id === params.promptId);
    // The prompt's id is made anew on a replay: it is found again by the tool call it asks about.
    this.write({
      kind: "phone",
      method,
      params,
      ...(prompt ? { toolInput: prompt.payload } : {}),
      ...(label ? { label } : {}),
    });
    const reply = await this.rpc(method, params);
    this.write({ kind: "phoneReply", method, result: reply.result ?? null, error: reply.error ?? null });
  }
}

function findTranscript(home: string, id: string): string | null {
  const root = join(home, ".claude", "projects");
  if (!existsSync(root)) return null;
  for (const d of readdirSync(root)) {
    const p = join(root, d, `${id}.jsonl`);
    if (existsSync(p)) return p;
  }
  return null;
}

/** Each installed hook goes through `modesHook.ts`, which logs it and passes the helper's reply on. */
function wrapHooks(home: string, log: string): void {
  const file = join(home, ".claude", "settings.json");
  const settings = JSON.parse(readFileSync(file, "utf8"));
  const wrapper = join(import.meta.dir, "modesHook.ts");
  for (const groups of Object.values(settings.hooks) as any[])
    for (const group of groups)
      for (const h of group.hooks) {
        h.command = `bun "${wrapper}" "${log}" ${h.command}`;
        // Run in order: the recording is read as a sequence.
        delete h.async;
      }
  delete settings.statusLine;
  writeFileSync(file, JSON.stringify(settings, null, 2));
}

async function record(sc: (typeof SCENARIOS)[number]): Promise<void> {
  const home = realpathSync(mkdtempSync("/tmp/relay-modes-home-"));
  const dir = realpathSync(mkdtempSync("/tmp/relay-modes-"));
  const outside = realpathSync(mkdtempSync("/tmp/relay-modes-outside-"));
  spawnSync("git", ["init", "-q"], { cwd: dir });
  writeFileSync(join(dir, "notes.txt"), "notes\n");
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(
    join(home, ".claude.json"),
    JSON.stringify({
      hasCompletedOnboarding: true,
      bypassPermissionsModeAccepted: true,
      projects: { [dir]: { hasTrustDialogAccepted: true } },
    }),
  );
  writeFileSync(
    join(home, ".claude", "settings.json"),
    JSON.stringify({ skipDangerousModePermissionPrompt: true, ...sc.userSettings }),
  );
  const id = crypto.randomUUID();
  const log = join(home, "timeline.jsonl");
  writeFileSync(log, "");
  const s = new Session(id, dir, outside, home, log);
  tmux("kill-server");
  try {
    s.cli("install", "--no-service");
    wrapHooks(home, log);
    await s.startHelper();
    const flags = sc.flags ?? "--permission-mode default";
    tmux(
      "new-session",
      "-d",
      "-s",
      "r",
      "-x",
      "120",
      "-y",
      "45",
      "-c",
      dir,
      `HOME="${home}" RELAY_HOME="${home}/.relay" claude --model haiku ${flags} --strict-mcp-config --session-id ${id}`,
    );
    await s.until("Claude Code to start", () => /Try "|\? for shortcuts|shift\+tab/.test(s.pane()), 60_000);
    await sleep(2000);
    await sc.run(s);
    await s.look("end");
    const path = findTranscript(home, id);
    if (!path) throw new Error("no transcript was written");
    const raw = readFileSync(path, "utf8");
    const ctx: Context = {
      cwds: [...new Set([dir, dir.replace(/^\/private/, "")])],
      outside: [...new Set([outside, outside.replace(/^\/private/, "")])],
      home,
      user: userInfo().username,
      sessionId: id,
      fixedSessionId: `rec-${sc.name}`,
      firstAt: firstTimestamp(raw),
    };
    mkdirSync(OUT, { recursive: true });
    writeFileSync(join(OUT, `${sc.name}.jsonl`), sanitizeTranscript(raw, ctx));
    writeFileSync(join(OUT, `${sc.name}.timeline.jsonl`), sanitizeModes(readFileSync(log, "utf8"), raw, ctx));
    const index = join(OUT, "index.json");
    const meta = existsSync(index) ? JSON.parse(readFileSync(index, "utf8")) : {};
    meta[sc.name] = {
      about: sc.about,
      claudeVersion: /"version":"([^"]+)"/.exec(raw)?.[1] ?? "unknown",
      recordedAt: new Date().toISOString().slice(0, 10),
      // What a replay needs to see the same session: the helper reads both to offer a plan's approvals.
      flags: sc.flags ?? "--permission-mode default",
      userSettings: sc.userSettings ?? {},
    };
    writeFileSync(index, `${JSON.stringify(meta, null, 2)}\n`);
    console.log(`recorded ${sc.name}`);
  } finally {
    if (process.env.RELAY_RECORD_RAW && existsSync(log))
      writeFileSync(join(process.env.RELAY_RECORD_RAW, `${sc.name}.raw`), readFileSync(log));
    tmux("kill-server");
    await s.stopHelper();
    for (const d of [dir, outside, home]) rmSync(d, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  if (!process.env.CLAUDE_CODE_OAUTH_TOKEN && !process.env.ANTHROPIC_API_KEY)
    throw new Error("set CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY");
  const wanted = process.argv.slice(2);
  for (const sc of SCENARIOS) if (!wanted.length || wanted.includes(sc.name)) await record(sc);
}
