import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RelayConfig } from "../src/config.ts";
import { Broker } from "../src/daemon/broker.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { type HookEnvelope, HookHandler } from "../src/daemon/hooks.ts";
import { clearDraftKept, deliver, type KeyOps, type TypeOps } from "../src/daemon/inject.ts";
import { type HookEnv, Registry, type SessionRecord } from "../src/daemon/registry.ts";
import { TurnStopper } from "../src/daemon/stop.ts";
import { answerRequest } from "../src/shell/ptyShell.ts";
import { agentsReport } from "./support/daemon.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  clearDraftKept("s1");
});
const RULE = "─".repeat(100);
const screenOf = (p: string) => ["⏺ …", RULE, `❯ ${p}`, RULE, "  ⏵⏵ bypass"].join("\n");
const PROMPT = "Check the database and fix entries";
const PTY: HookEnv = { pty: "/tmp/pty.sock", ptyToken: "tok", claudePid: 4242 };
for (const [name, message, ignoresCtrlC] of [
  ["the next phone message is sent alone", "Now it works.", false],
  ["the same message sent again is not doubled", PROMPT, false],
  ["a Ctrl+C that does nothing falls back to the stash key", "Now it works.", true],
] as const)
  test(`pty: after Stop puts the prompt back, ${name}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-putback-"));
    dirs.push(dir);
    const transcript = join(dir, "t.jsonl");
    writeFileSync(transcript, "");
    const db = openDb(":memory:");
    const events = new EventLog(db);
    const registry = new Registry(db, events);
    const broker = new Broker(db, events, () => {});
    const config = { previewChars: 600 } as RelayConfig;
    let prompt = "";
    const submitted: string[] = [];
    const write = (d: string) => {
      if (d === "\x1b") {
        prompt = PROMPT;
        setTimeout(() => agentsReport(registry, "s1", "idle"), 30);
        return;
      } // Esc right after send: Claude Code puts the prompt back
      if (d === "\x13" || (d === "\x03" && !ignoresCtrlC)) {
        prompt = "";
        return;
      } // stash / clear
      if (d === "\r") {
        submitted.push(prompt);
        prompt = "";
        return;
      }
      prompt += d.replaceAll("\x1b[200~", "").replaceAll("\x1b[201~", "");
    };
    const host = (req: object) =>
      answerRequest(JSON.stringify(req), {
        token: "tok",
        shellPid: 1,
        isForeground: async () => true,
        pasteOn: () => true,
        write,
        quiet: async () => {},
        now: () => Date.now(),
      });
    const keys: KeyOps = {
      pty: async (_s, token, pid) => host({ token, pid, key: "escape" }),
      tmux: async () => {},
      ptyScreen: async () => screenOf(prompt),
      routes: () => [],
      ttyOf: async () => "/dev/ttys010",
      inFront: async () => true,
      app: async () => false,
    };
    const stopper = new TurnStopper({
      db,
      events,
      registry,
      broker,
      config,
      keys,
      timing: { markerMs: 100, inboxMs: 50, pollMs: 10, repeatMs: 2000 },
      transcriptPath: () => transcript,
    });
    const presence = { noteLocalActivity: () => {}, get: () => ({ present: false }) } as never;
    const hooks = new HookHandler({ db, events, registry, broker, presence, config, stopper });
    const hook = (event: string, f: Record<string, unknown> = {}) =>
      hooks.handle(
        { payload: { hook_event_name: event, session_id: "s1", cwd: dir, ...f }, env: PTY } as HookEnvelope,
        new AbortController().signal,
      );
    await hook("SessionStart");
    await hook("UserPromptSubmit", { prompt: PROMPT });
    writeFileSync(
      transcript,
      `${JSON.stringify({ type: "user", timestamp: new Date().toISOString(), message: { content: PROMPT } })}\n`,
    );
    expect((await stopper.interrupt("s1", "d")).via).toBe("pty");
    expect(prompt).toBe(PROMPT);
    const ops: TypeOps = {
      pty: async (_s, token, pid, text, o) => host({ token, pid, text, force: true, ...o }),
      ptyScreen: async () => screenOf(prompt),
      enterPty: async (_s, token, pid) => host({ token, pid, key: "enter" }),
      ptyClear: async (_s, token, pid) => host({ token, pid, key: "clear" }),
      ptyStash: async (_s, token, pid) => host({ token, pid, key: "stash" }),
      tmuxScreen: async () => null,
      tmux: async () => {},
      routes: () => [],
      ttyOf: async () => "/dev/ttys010",
      peek: async () => null,
      type: async () => false,
      inFront: async () => true,
      sleep: async () => {},
    };
    await deliver(
      registry.get("s1") as SessionRecord,
      message,
      { userTypingNow: false, preferTyping: true },
      ops,
    );
    expect(submitted).toEqual([message]);
  });
