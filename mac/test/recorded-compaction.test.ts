// Compactions as real Claude Code wrote them (fixtures/transcripts/compact*), played through ledger, hooks and stopper.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Turn } from "../../protocol/index.ts";
import { COMPACTED } from "../src/daemon/hooks.ts";
import { transcriptTurns } from "../src/daemon/transcript.ts";
import { resetUsage } from "../src/daemon/usage.ts";
import { helper, play, type RecordedHook, recordedHooks, startClock } from "./support/compaction.ts";

const COMPACTING = "Compacting the conversation";
const HELLO = "Say hello in exactly five words.";
const COLOURS = "Name three colours. Do not use any tools.";
const READ = /^Read the whole file big-a\.txt/;
const PASTED_QUESTION = "Say OK. Do not use any tools.";

const dirs: string[] = [];
beforeEach(() => startClock(Date.parse("2026-11-09T09:59:00Z")));
afterEach(() => {
  setSystemTime();
  resetUsage();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Seen {
  event: string;
  trigger?: string;
  status?: string;
  open: string[];
  /** The last live step the phone was sent. */
  step?: string;
}

/** Plays a recording with a look at `claude agents` after every hook, and notes what the phone would show then. */
async function run(t: ReturnType<typeof helper>, name: string): Promise<Seen[]> {
  const seen: Seen[] = [];
  await play(t, name, (h: RecordedHook["payload"]) => {
    const manual = t.open().some((p) => p.startsWith("/compact"));
    const idle =
      h.hook_event_name === "Stop" ||
      h.source === "startup" ||
      (h.source === "compact" && (manual || t.open().length === 0));
    t.sweep(idle ? "idle" : "busy");
    const step = t.seen.flatMap((e) => (e.type === "turn.step" ? [e.step?.label] : [])).at(-1);
    seen.push({
      event: h.hook_event_name,
      trigger: h.trigger ?? h.source,
      status: t.status(),
      open: t.open(),
      step,
    });
  });
  t.sweep("idle");
  return seen;
}

const summaries = (turns: Turn[]) => turns.map((turn) => [turn.prompt, turn.summary]);
const at = (seen: Seen[], event: string, trigger: string) =>
  seen.filter((s) => s.event === event && s.trigger === trigger);

function expectFinished(t: ReturnType<typeof helper>) {
  expect(t.status()).toBe("idle");
  expect(t.open()).toEqual([]);
  expect(t.done().filter((turn) => turn.putBack || turn.failed || turn.stopped)).toEqual([]);
}

describe("compacting by itself", () => {
  test("before the first answer: the prompt's turn keeps running and gets the answer", async () => {
    const t = helper(dirs);
    const seen = await run(t, "compact-auto-before-answer");
    for (const s of [...at(seen, "PreCompact", "auto"), ...at(seen, "SessionStart", "compact")]) {
      expect(s.status).toBe("working");
      expect(s.open).toHaveLength(1);
      expect(s.open[0]).toContain(PASTED_QUESTION);
    }
    expect(at(seen, "PreCompact", "auto")[0]?.step).toBe(COMPACTING);
    expectFinished(t);
    expect(t.done()).toHaveLength(3);
    // The paste as the phone shows it, without Claude Code's wrapper.
    expect(t.done()[2]?.prompt).toStartWith("beta 0 0\n");
    expect(t.done()[2]?.prompt).toEndWith(PASTED_QUESTION);
    expect(t.done()[2]?.summary).toStartWith("OK");
    expect((await t.history()).map((turn) => turn.prompt)).toContain(COLOURS);
  });

  test("between two tool steps: one turn holds both steps and the answer", async () => {
    const t = helper(dirs);
    const seen = await run(t, "compact-auto-between-steps");
    const during = [...at(seen, "PreCompact", "auto"), ...at(seen, "SessionStart", "compact")];
    expect(during).toHaveLength(4);
    for (const s of during) {
      expect(s.status).toBe("working");
      expect(s.open).toEqual([expect.stringMatching(READ)]);
    }
    expect(at(seen, "PreCompact", "auto")[0]?.step).toBe(COMPACTING);
    expectFinished(t);
    expect(t.done()).toHaveLength(3);
    expect(t.done()[2]?.summary).toBe("done");
    expect(t.done()[2]?.steps?.map((s) => s.tool)).toEqual(["Read", "Read"]);
  });

  test("while no turn runs: none starts and the chat stays idle", async () => {
    const t = helper(dirs);
    await t.hook("SessionStart", { source: "startup" });
    // Claude Code only does this by itself after an hour idle: these are the hooks of a recorded automatic one.
    for (const { payload } of recordedHooks("compact-auto-between-steps")) {
      const { hook_event_name: event, ...fields } = payload;
      if (event !== "PreCompact" && !(event === "SessionStart" && payload.source === "compact")) continue;
      await t.hook(event, fields);
      expect(t.status()).toBe("idle");
    }
    t.sweep("idle");
    expect(t.status()).toBe("idle");
    expect(t.seen.filter((e) => e.type === "turn.started" || e.type === "turn.done")).toEqual([]);
  });

  test("refused by a PreCompact hook: the turn goes on to its answer", async () => {
    const t = helper(dirs);
    const seen = await run(t, "compact-auto-blocked");
    expect(at(seen, "SessionStart", "compact")).toEqual([]);
    for (const s of at(seen, "PreCompact", "auto")) {
      expect(s.status).toBe("working");
      expect(s.open).toEqual([expect.stringMatching(READ)]);
    }
    expectFinished(t);
    expect(t.done()).toHaveLength(3);
    expect(t.done()[2]?.summary).toBe("done");
    expect(t.done()[2]?.steps?.map((s) => s.tool)).toEqual(["Read", "Read"]);
  });
});

describe("/compact", () => {
  for (const [name, command] of [
    ["compact", "/compact"],
    ["compact-instructions", "/compact keep the names of the colours"],
  ] as const) {
    test(`${command} is a turn of its own, then the chat goes on`, async () => {
      const t = helper(dirs);
      const seen = await run(t, name);
      expect(at(seen, "PreCompact", "manual")[0]).toMatchObject({ status: "working", open: [command] });
      expect(at(seen, "SessionStart", "compact")[0]).toMatchObject({ status: "idle", open: [] });
      expectFinished(t);
      expect(summaries(t.done()).map(([p]) => p)).toEqual([HELLO, COLOURS, command, "Say OK."]);
      expect(t.done()[2]?.summary).toBe(COMPACTED);
      expect(t.done()[3]?.summary).toStartWith("OK");
      expect(summaries(await t.history())).toEqual(summaries(t.done()).reverse());
    });
  }

  test("a message sent from the phone meanwhile is the next turn, not part of the compaction", async () => {
    const t = helper(dirs);
    let sent = false;
    await play(t, "compact-message", (h) => {
      if (h.hook_event_name !== "PreCompact") return;
      // What `session.send` notes for a message it types.
      void t.hooks.sent.track("s1", "phone-1", Promise.resolve({ via: "tmux" }));
      t.hooks.sent.noteText("s1", "Say OK.", { sendId: "phone-1" });
      sent = true;
    });
    t.sweep("idle");
    expect(sent).toBe(true);
    expectFinished(t);
    const [, , compaction, message] = t.done();
    expect(compaction).toMatchObject({ prompt: "/compact", summary: COMPACTED });
    expect(compaction?.sendIds).toBeUndefined();
    expect(message).toMatchObject({ prompt: "Say OK.", sendIds: ["phone-1"] });
  });

  test("refused by a PreCompact hook: its turn ends at once", async () => {
    const t = helper(dirs);
    let checked = false;
    await play(t, "compact-blocked", (h, _, catchUp) => {
      if (h.hook_event_name !== "PreCompact") return;
      catchUp();
      // The sweep can come before the look for what was printed: it must not take the turn for one put back.
      t.sweep("idle");
      t.sweep("idle");
      expect(t.open()).toEqual(["/compact"]);
      for (const id of t.hooks.pendingSlashSessions()) t.hooks.scanCommands(id);
      checked = true;
      expect(t.open()).toEqual([]);
      expect(t.status()).toBe("idle");
      expect(t.done().at(-1)).toMatchObject({ prompt: "/compact", failed: true });
      expect(t.done().at(-1)?.summary).toStartWith("Compaction blocked by PreCompact hook");
    });
    expect(checked).toBe(true);
  });

  test("refused by a PreCompact hook: the next prompt runs as usual", async () => {
    const t = helper(dirs);
    await run(t, "compact-blocked");
    expect(t.status()).toBe("idle");
    expect(t.open()).toEqual([]);
    expect(t.done().find((turn) => turn.prompt === "Say OK.")?.summary).toStartWith("OK");
  });
});

describe("history after a compaction", () => {
  const names = [
    "compact",
    "compact-instructions",
    "compact-message",
    "compact-auto-before-answer",
    "compact-auto-between-steps",
  ];
  for (const name of names) {
    test(`${name}: the turns before it are read from the transcript`, () => {
      const file = join(import.meta.dir, "fixtures", "transcripts", `${name}.jsonl`);
      expect(readFileSync(file, "utf8")).toContain('"compact_boundary"');
      const turns = transcriptTurns("s1", file, { limit: 20, previewChars: 600, working: false });
      expect(turns.map((turn) => turn.prompt).slice(-2)).toEqual([COLOURS, HELLO]);
    });
  }

  /** The recording with more than the tail's 6 MB written between the compaction and the turn after it. */
  function outgrown(t: ReturnType<typeof helper>): void {
    const lines = readFileSync(t.transcript, "utf8").trimEnd().split("\n");
    const next = lines.findIndex((l) => l.includes('"content":"Say OK."'));
    expect(next).toBeGreaterThan(0);
    // An agent's lines: they take room and belong to no answer.
    const filler = JSON.stringify({
      type: "assistant",
      isSidechain: true,
      uuid: "filler",
      timestamp: JSON.parse(lines[next - 1] as string).timestamp,
      message: { role: "assistant", content: [{ type: "text", text: "x".repeat(64 * 1024) }] },
    });
    lines.splice(next, 0, ...Array<string>(120).fill(filler));
    writeFileSync(t.transcript, `${lines.join("\n")}\n`);
    expect(statSync(t.transcript).size).toBeGreaterThan(7 * 1024 * 1024);
  }

  test("turns Relay recorded stay when the transcript outgrows the tail the helper reads", async () => {
    const t = helper(dirs);
    await run(t, "compact");
    const before = summaries(await t.history());
    expect(before).toHaveLength(4);
    outgrown(t);
    expect(summaries(await t.history())).toEqual(before);
  });

  test("turns read from the transcript alone stay when it outgrows the tail", async () => {
    const t = helper(dirs);
    await t.hook("SessionStart", { source: "startup" });
    writeFileSync(
      t.transcript,
      readFileSync(join(import.meta.dir, "fixtures", "transcripts", "compact.jsonl")),
    );
    const whole = summaries(await t.history());
    expect(whole.map(([prompt]) => prompt)).toContain(HELLO);
    outgrown(t);
    const newest = await t.history();
    expect(newest.map((turn) => turn.prompt)).not.toContain(HELLO);
    const older = await t.history(newest.at(-1)?.startedAt as number);
    expect(summaries([...newest, ...older])).toEqual(whole);
    expect(await t.history(older.at(-1)?.startedAt as number)).toEqual([]);
  });
});
