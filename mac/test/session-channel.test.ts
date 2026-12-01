import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promptDraft } from "../src/daemon/promptLine.ts";
import { KEY_BYTES } from "../src/shell/ptyKeys.ts";
import { OwnedChannel } from "../src/shell/sessionChannel.ts";

// Every pty Relay owns (`relay wrap`, `relay host`, `relay shell`) takes its keys from one byte table.

const CLI = join(import.meta.dir, "../src/cli.ts");
const STUB = join(import.meta.dir, "support/wrap-claude.ts");
const RULE = "─".repeat(100);
const dirs: string[] = [];
const procs: { kill(sig?: number | NodeJS.Signals): void }[] = [];

afterEach(() => {
  for (const p of procs.splice(0)) {
    try {
      p.kill("SIGKILL");
    } catch {
      // already ended
    }
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const EXPECTED = {
  shiftTab: "\x1b[Z",
  stash: "\x13",
  clear: "\x03",
  x: "x",
} as const;

describe("the byte table", () => {
  test("holds the keys the helper presses", () => {
    for (const [key, bytes] of Object.entries(EXPECTED))
      expect(KEY_BYTES[key as keyof typeof KEY_BYTES]).toBe(bytes);
  });

  test("has no Ctrl+Z and no bare Left: both leave a `claude attach` client", () => {
    const all = Object.values(KEY_BYTES);
    expect(all).not.toContain("\x1a");
    expect(all).not.toContain("\x1b[D");
    expect(all).not.toContain("\x1bOD");
  });
});

/** One owned pty with a stand-in for Claude Code in it, started the way the kind is started for real. */
function rig(kind: "wrap" | "host" | "shell", opts: { jobInFront?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "relay-chan-"));
  dirs.push(dir);
  const bin = join(dir, "claude");
  const logPath = join(dir, "stub.log");
  writeFileSync(
    bin,
    opts.jobInFront
      ? `#!/bin/sh\nset -m\necho "START PTY $RELAY_PTY TOKEN $RELAY_PTY_TOKEN" >> "${logPath}"\necho "PID $$" >> "${logPath}"\necho READY >> "${logPath}"\nsleep 60\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${STUB}" "$@"\n`,
  );
  chmodSync(bin, 0o755);
  const home = join(dir, "home");
  const log = () => (existsSync(logPath) ? readFileSync(logPath, "utf8") : "");
  const keys = () =>
    log()
      .split("\n")
      .filter((l) => l.startsWith("KEYS "))
      .map((l) => JSON.parse(l.slice(5)) as string)
      .join("");
  const waitFor = async (check: () => boolean, ms = 60_000) => {
    for (const end = Date.now() + ms; Date.now() < end && !check(); ) await Bun.sleep(20);
    return check();
  };
  const env = { ...process.env, RELAY_HOME: home, STUB_LOG: logPath, RELAY_PTY: "", TERM: "xterm-256color" };
  const cmd =
    kind === "wrap"
      ? [process.execPath, CLI, "wrap", "--claude", bin, "--"]
      : kind === "host"
        ? [
            process.execPath,
            CLI,
            "host",
            "--dir",
            join(dir, "pty"),
            "--id",
            "0a1b2c3d",
            "--cwd",
            dir,
            "--",
            bin,
          ]
        : [process.execPath, CLI, "shell"];
  const shellBin = join(dir, "shell");
  if (kind === "shell") {
    writeFileSync(shellBin, `#!/bin/sh\nexec "${process.execPath}" "${STUB}" "$@"\n`);
    chmodSync(shellBin, 0o755);
  }
  const proc = Bun.spawn(cmd, {
    env: { ...env, ...(kind === "shell" ? { SHELL: shellBin } : {}) },
    ...(kind === "host" ? {} : { terminal: { cols: 100, rows: 30, data() {} } }),
    stdout: kind === "host" ? "ignore" : undefined,
    stderr: kind === "host" ? "ignore" : undefined,
  } as Parameters<typeof Bun.spawn>[1]);
  procs.push(proc);
  const route = () => {
    const text = log();
    const m = text.includes("READY") ? /PTY (\S+) TOKEN (\S+)/.exec(text) : null;
    return m ? { socket: m[1] as string, token: m[2] as string } : null;
  };
  const stubPid = () => Number(/^PID (\d+)$/m.exec(log())?.[1] ?? 0);
  const ask = (req: Record<string, unknown>): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const r = route();
      if (!r) return reject(new Error("no route"));
      const sock = connect(r.socket);
      let buf = "";
      sock.on("connect", () => sock.write(`${JSON.stringify({ token: r.token, pid: stubPid(), ...req })}\n`));
      sock.on("data", (d) => {
        buf += d.toString();
      });
      sock.on("close", () => resolve(JSON.parse(buf)));
      sock.on("error", reject);
    });
  return { keys, waitFor, route, ask };
}

describe.each(["wrap", "host", "shell"] as const)("a key to a %s pty", (kind) => {
  test.each(Object.entries(EXPECTED))("%s arrives as one byte sequence", async (key, bytes) => {
    const t = rig(kind);
    expect(await t.waitFor(() => t.route() !== null)).toBe(true);
    expect(await t.ask({ key })).toEqual({ ok: true });
    expect(await t.waitFor(() => t.keys() === bytes)).toBe(true);
  });

  test("a program that is not in front gets nothing", async () => {
    const t = rig(kind);
    expect(await t.waitFor(() => t.route() !== null)).toBe(true);
    // A pid outside the pty's foreground group: only a shell's pty tells the request's pid apart.
    const reply = await t.ask({ key: "x", pid: process.pid });
    if (kind === "shell") expect(reply).toEqual({ ok: false, reason: "not_foreground" });
    else expect(reply).toEqual({ ok: true });
  });
});

describe.each(["wrap", "host"] as const)("a key to a %s pty while a job runs in front", (kind) => {
  test("is refused: the agent is no longer the foreground program", async () => {
    const t = rig(kind, { jobInFront: true });
    expect(await t.waitFor(() => t.route() !== null)).toBe(true);
    await Bun.sleep(300);
    expect(await t.ask({ key: "x" })).toEqual({ ok: false, reason: "not_foreground" });
  });
});

describe("the screen", () => {
  const channel = (rows = 10) => new OwnedChannel({ kind: "agent", token: "t", cols: 120, rows });

  test("a character split between two reads stays whole", async () => {
    const c = channel();
    const bytes = new TextEncoder().encode(`${RULE}\r\n`);
    c.output(bytes.slice(0, 152));
    c.output(bytes.slice(152));
    expect(await c.screen()).toBe(RULE);
  });

  test("follows a redraw that erases the lines above", async () => {
    const c = channel();
    c.output(new TextEncoder().encode("thinking\r\n"));
    c.output(new TextEncoder().encode(`${RULE}\r\n❯ old\r\n${RULE}\r\n`));
    c.output(new TextEncoder().encode("\x1b[2K\x1b[1A\x1b[2K\x1b[1A\x1b[2K\x1b[1A\x1b[2K\x1b[G"));
    c.output(new TextEncoder().encode(`${RULE}\r\n❯ new\r\n${RULE}\r\n`));
    expect(await c.screen()).toBe(`thinking\n${RULE}\n❯ new\n${RULE}`);
  });

  test("keeps dim text dim, so a suggestion in the prompt reads as empty", async () => {
    const c = channel();
    c.output(
      new TextEncoder().encode(`${RULE}\r\n❯ \x1b[2mTry "fix typecheck errors"\x1b[22m\r\n${RULE}\r\n`),
    );
    const screen = await c.screen();
    expect(screen).toContain("\x1b[0m\x1b[2mTry");
    expect(promptDraft(screen)).toBeNull();
  });

  test("keeps a reversed cursor and colors, and drops what a later write erased", async () => {
    const c = channel();
    c.output(new TextEncoder().encode("a\x1b[7m \x1b[0m \x1b[31mred\x1b[0m\r\nloading...\rdone\x1b[K"));
    expect(await c.screen()).toBe("a\x1b[0m\x1b[7m \x1b[0m \x1b[0m\x1b[38;5;1mred\x1b[0m\ndone");
  });

  test("only the rows in view are shown", async () => {
    const c = channel(2);
    c.output(new TextEncoder().encode("a\r\nb\r\nc"));
    expect(await c.screen()).toBe("b\nc");
  });

  test("a rule that carries the session's name is still a rule", async () => {
    const c = channel();
    c.output(
      new TextEncoder().encode(`${"─".repeat(90)} incoming bug triage ─\r\n❯ fix the login\r\n${RULE}\r\n`),
    );
    expect(promptDraft(await c.screen())).toBe("fix the login");
  });
});
