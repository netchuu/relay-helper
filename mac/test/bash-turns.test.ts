import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type RelayEvent, Turn } from "../../protocol/index.ts";
import type { RelayConfig } from "../src/config.ts";
import { Broker } from "../src/daemon/broker.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { HookHandler } from "../src/daemon/hooks.ts";
import type { PresenceMonitor } from "../src/daemon/presence.ts";
import { Registry } from "../src/daemon/registry.ts";
import { createRpc, type RpcDeps } from "../src/daemon/rpc.ts";
import { resetLiveSteps, StepTracker } from "../src/daemon/steps.ts";
import { parseBashInput, parseBashPrinted } from "../src/daemon/timeline.ts";

// A `!` command (Claude Code's bash mode) is a turn of its own: running from its input entry, done with its output.

const recorded = readFileSync(join(import.meta.dir, "fixtures/transcripts/bash-mode.jsonl"), "utf8")
  .split("\n")
  .filter(Boolean);
const dirs: string[] = [];
afterEach(() => {
  resetLiveSteps();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  resetLiveSteps();
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  const broker = new Broker(db, events);
  const steps = new StepTracker(events, { throttleMs: 0, thinkingDelayMs: 30 });
  const presence = {
    noteLocalActivity() {},
    get: () => ({ mode: "auto", away: false }),
  } as unknown as PresenceMonitor;
  const config = { previewChars: 600 } as RelayConfig;
  const hooks = new HookHandler({ db, events, registry, broker, presence, config, steps });
  hooks.commandGraceMs = 0;
  const rpc = createRpc({ db, events, registry, broker, presence, config } as unknown as RpcDeps);
  const seen: RelayEvent[] = [];
  events.subscribe((e) => seen.push(e));
  const dir = mkdtempSync(join(tmpdir(), "relay-bash-turns-"));
  dirs.push(dir);
  const transcript = join(dir, "session.jsonl");
  writeFileSync(transcript, "");
  const hook = (event: string, fields: Record<string, unknown> = {}) =>
    hooks.handle(
      {
        payload: {
          hook_event_name: event,
          session_id: "s1",
          cwd: "/tmp/bash-turns",
          transcript_path: transcript,
          ...fields,
        },
        env: {},
      },
      new AbortController().signal,
    );
  const entry = (content: string) => {
    appendFileSync(
      transcript,
      `${JSON.stringify({ type: "user", uuid: `u${Math.random()}`, message: { role: "user", content } })}\n`,
    );
  };
  return {
    hook,
    hooks,
    registry,
    entry,
    line: (i: number) => appendFileSync(transcript, `${recorded[i]}\n`),
    started: () => seen.flatMap((e) => (e.type === "turn.started" ? [e] : [])),
    done: () => seen.flatMap((e) => (e.type === "turn.done" ? [e.turn] : [])),
    turns: async () => {
      const res = await rpc("session.turns" as never, { sessionId: "s1", limit: 10 } as never, "device:x");
      if (!("result" in res)) throw new Error(JSON.stringify(res));
      return res.result as Turn[];
    },
  };
}

describe("reading a bash-mode transcript", () => {
  test("the input entry gives the command without its leading space", () => {
    expect(parseBashInput("<bash-input> echo hi</bash-input>")).toBe("echo hi");
    expect(parseBashInput("<bash-stdout>x</bash-stdout>")).toBeNull();
    expect(parseBashInput("echo hi")).toBeNull();
  });

  test("stdout and stderr are read apart, an empty stdout stays empty", () => {
    expect(
      parseBashPrinted(
        "<bash-stdout></bash-stdout><bash-stderr>git: 'pu' is not a git command.\n</bash-stderr>",
      ),
    ).toEqual({ stdout: "", stderr: "git: 'pu' is not a git command.\n" });
    expect(parseBashPrinted("<bash-stdout>hi</bash-stdout><bash-stderr></bash-stderr>")).toEqual({
      stdout: "hi",
      stderr: "",
    });
  });

  test("HTML entities are decoded, once", () => {
    expect(
      parseBashPrinted("<bash-stdout>main -&gt; main &amp;&amp; a &lt; b &amp;lt;</bash-stdout>"),
    ).toEqual({
      stdout: "main -> main && a < b &lt;",
      stderr: "",
    });
  });
});

describe("bash turns", () => {
  test("the chat shows working while a command runs", async () => {
    const t = setup();
    await t.hook("SessionStart");
    t.line(2);
    await t.hook("Notification");
    expect(t.registry.get("s1")?.status).toBe("working");
  });

  test("the turn is running at the input entry and done at the output, for the phone's send", async () => {
    const t = setup();
    await t.hook("SessionStart");
    t.hooks.sent.noteText("s1", "! cd ~/Projects/my-app && git push", { sendId: "send-1" });
    t.line(2);
    await t.hook("Notification");
    expect(t.started()).toMatchObject([{ prompt: "! cd ~/Projects/my-app && git push", sendId: "send-1" }]);
    expect(t.done()).toHaveLength(0);
    expect(t.registry.get("s1")?.status).toBe("working");

    t.line(3);
    await t.hook("Notification");
    const [turn] = t.done();
    expect(turn).toMatchObject({
      failed: false,
      bash: { stdout: expect.stringContaining("744ba8e  main -> main"), stderr: "" },
    });
    expect(turn?.summary).toContain("main -> main");
    expect(t.registry.get("s1")?.status).toBe("idle");
  });

  test("stderr with an empty stdout is a failed command, kept apart", async () => {
    const t = setup();
    await t.hook("SessionStart");
    t.hooks.sent.noteText("s1", "!cd ~/Projects/my-app && git pu", { sendId: "send-2" });
    t.line(0);
    t.line(1);
    await t.hook("Notification");
    expect(t.started()).toMatchObject([{ sendId: "send-2" }]);
    const [turn] = t.done();
    expect(turn).toMatchObject({ failed: true, bash: { stdout: "" } });
    expect(turn?.bash?.stderr).toStartWith("git: 'pu' is not a git command.");
    expect(turn?.command).toBeUndefined();
  });

  test("a command with both parts is done even when stderr has text", async () => {
    const t = setup();
    await t.hook("SessionStart");
    t.entry("<bash-input> make</bash-input>");
    t.entry("<bash-stdout>built</bash-stdout><bash-stderr>warning: x</bash-stderr>");
    await t.hook("Notification");
    expect(t.done()[0]).toMatchObject({ failed: false, bash: { stdout: "built", stderr: "warning: x" } });
  });

  test("a long output keeps its end and says lines were cut", async () => {
    const t = setup();
    await t.hook("SessionStart");
    t.entry("<bash-input> seq 100</bash-input>");
    t.entry(
      `<bash-stdout>${Array.from({ length: 100 }, (_, i) => i + 1).join("\n")}</bash-stdout><bash-stderr></bash-stderr>`,
    );
    await t.hook("Notification");
    const bash = t.done()[0]?.bash;
    expect(bash?.cut).toBe(true);
    expect(bash?.stdout.split("\n").at(-1)).toBe("100");
    expect(Turn.safeParse(t.done()[0]).success).toBe(true);
  });

  test("a cut says which part it was", async () => {
    const t = setup();
    await t.hook("SessionStart");
    t.entry("<bash-input> make</bash-input>");
    const lines = Array.from({ length: 200 }, (_, i) => `e${i}`).join("\n");
    t.entry(`<bash-stdout>ok</bash-stdout><bash-stderr>${lines}</bash-stderr>`);
    await t.hook("Notification");
    expect(t.done()[0]?.bash).toMatchObject({ stdout: "ok", cut: true, stderrCut: true });
    expect(t.done()[0]?.bash?.stdoutCut).toBeUndefined();
    expect((await t.turns())[0]?.bash).toMatchObject({ cut: true, stderrCut: true });
    expect((await t.turns())[0]?.bash?.stdoutCut).toBeUndefined();
  });

  test("a command started at the computer is a turn too, and a later model prompt closes a stuck one", async () => {
    const t = setup();
    await t.hook("SessionStart");
    t.entry("<bash-input> sleep 100</bash-input>");
    await t.hook("Notification");
    expect(t.started()).toMatchObject([{ prompt: "! sleep 100" }]);
    expect(t.done()).toHaveLength(0);
    await t.hook("UserPromptSubmit", { prompt: "hello" });
    expect(t.done()).toMatchObject([{ prompt: "! sleep 100", bash: { stdout: "", stderr: "" } }]);
    expect(t.started()).toHaveLength(2);
  });

  test("the finished turn comes back with the history, and is never pushed", async () => {
    const t = setup();
    await t.hook("SessionStart");
    t.line(2);
    t.line(3);
    await t.hook("Notification");
    const [turn] = await t.turns();
    expect(turn?.bash?.stdout).toContain("main -> main");
    const { alertFor } = await import("../src/daemon/notifier.ts");
    expect(alertFor({ seq: 1, ts: 1, type: "turn.done", turn: t.done()[0] as Turn }, () => "x")).toBeNull();
  });

  test("a ! entry is not a prompt of its own for the transcript readers", async () => {
    const { isSystemMessage } = await import("../src/daemon/transcript.ts");
    expect(isSystemMessage("<bash-input> ls</bash-input>")).toBe(true);
    expect(isSystemMessage("<bash-stdout>x</bash-stdout><bash-stderr></bash-stderr>")).toBe(true);
  });
});

describe("bash fixtures", () => {
  const f = JSON.parse(
    readFileSync(join(import.meta.dir, "../../protocol/fixtures/bash-turns.json"), "utf8"),
  );

  test("the turns parse and a phone that doesn't know bash sees an ordinary turn", () => {
    expect(Turn.parse(f.failed)).toMatchObject({ failed: true, bash: { stdout: "" } });
    expect(Turn.parse(f.done).bash?.stdout).toContain("main -> main");
    expect(Turn.parse(f.withoutBash).bash).toBeUndefined();
  });
});
