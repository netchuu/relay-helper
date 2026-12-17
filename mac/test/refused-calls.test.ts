// Tool calls refused without asking (auto mode, Don't ask, a deny rule), played from real Claude Code recordings.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { forgetHeld, permissionModeField } from "../src/daemon/held.ts";
import type { TypeOps } from "../src/daemon/inject.ts";
import { modeFromScreen, offeredModes, switchPermissionMode } from "../src/daemon/permissionMode.ts";
import type { SessionRecord } from "../src/daemon/registry.ts";
import { TimelineReader } from "../src/daemon/timeline.ts";
import { resetUsage } from "../src/daemon/usage.ts";
import { helper, play, type RecordedHook, recordedHooks, startClock } from "./support/compaction.ts";

const dirs: string[] = [];
beforeEach(() => {
  startClock(Date.parse("2026-11-09T09:59:00Z"));
  forgetHeld("s1");
});
afterEach(() => {
  setSystemTime();
  resetUsage();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Seen {
  hook: RecordedHook["payload"] & { tool_input?: { command?: string }; permission_mode?: string };
  status?: string;
  openTurns: number;
  openPrompts: number;
  /** Tool calls the transcript still shows as running. */
  running: number;
}

/** Calls without a result in the transcript as it stands. */
function running(path: string): number {
  const reader = new TimelineReader(null);
  for (const line of readFileSync(path, "utf8").split("\n").filter(Boolean)) reader.add(JSON.parse(line));
  return reader.running().length;
}

async function run(
  t: ReturnType<typeof helper>,
  name: string,
  onHook: (seen: Seen, printed: Promise<{ stdout: string }>) => void | Promise<void> = () => {},
): Promise<Seen[]> {
  const seen: Seen[] = [];
  await play(t, name, async (hook, _, catchUp, printed) => {
    const over = hook.hook_event_name === "Stop" || hook.hook_event_name === "SessionStart";
    // `claude agents` says "waiting" for as long as a dialog is open.
    t.sweep(t.broker.listOpen().length > 0 ? "waiting" : over ? "idle" : "busy");
    const status = t.status();
    catchUp();
    const look: Seen = {
      hook,
      status,
      openTurns: t.open().length,
      openPrompts: t.broker.listOpen().length,
      running: running(t.transcript),
    };
    seen.push(look);
    await onHook(look, printed);
  });
  t.sweep("idle");
  return seen;
}

const hooksNamed = (seen: Seen[], event: string) => seen.filter((s) => s.hook.hook_event_name === event);
const steps = (t: ReturnType<typeof helper>) =>
  t.done().flatMap((turn) => (turn.steps ?? []).filter((s) => s.kind !== "thinking"));
const promptEvents = (t: ReturnType<typeof helper>) => t.seen.filter((e) => e.type === "prompt.opened");

function expectTurnsFinished(t: ReturnType<typeof helper>, count: number) {
  expect(t.status()).toBe("idle");
  expect(t.open()).toEqual([]);
  expect(t.done()).toHaveLength(count);
  expect(t.done().filter((turn) => turn.putBack || turn.failed || turn.stopped)).toEqual([]);
}

describe("auto mode", () => {
  test("a blocked call reads as not done, and the turn goes on to its answer", async () => {
    const t = helper(dirs);
    const seen = await run(t, "auto-blocked");
    const [denied] = hooksNamed(seen, "PermissionDenied");
    expect(denied).toMatchObject({ status: "working", openTurns: 1, openPrompts: 0, running: 0 });
    expectTurnsFinished(t, 1);
    expect(steps(t).map((s) => s.failed)).toEqual([true]);
    expect(t.done()[0]?.summary).toStartWith("Blocked");
    expect(promptEvents(t)).toEqual([]);
  });

  test("after 3 blocks in a row the question reaches the phone, and its Allow answers the hook", async () => {
    const t = helper(dirs);
    let printedAnswer = "";
    const seen = await run(t, "auto-fallback", async (look, printed) => {
      if (look.hook.hook_event_name !== "PermissionRequest") return;
      expect(t.status()).toBe("waiting");
      const [prompt] = t.broker.listOpen();
      expect(JSON.stringify(prompt)).toContain("touch blocked-3");
      const reply = await t.rpc(
        "prompt.answer" as never,
        { promptId: prompt?.id, answer: { kind: "permission", action: "allow" } } as never,
        "device:x",
        {},
      );
      expect(reply).toHaveProperty("result");
      printedAnswer = (await printed).stdout;
    });
    expect(JSON.parse(printedAnswer).hookSpecificOutput.decision).toEqual({ behavior: "allow" });
    expect(hooksNamed(seen, "PermissionDenied")).toHaveLength(3);
    for (const s of hooksNamed(seen, "PermissionDenied")) expect(s.status).toBe("working");
    expect(t.broker.listRecent(5).map((p) => p.outcome)).toEqual(["Allowed"]);
    expectTurnsFinished(t, 1);
    expect(steps(t).map((s) => s.failed === true)).toEqual([true, true, false, true]);
  });

  /** Claude Code blocks the call itself two minutes after asking. */
  test("a question nobody answered closes when Claude Code blocks the call, and the turn goes on", async () => {
    const t = helper(dirs);
    const seen = await run(t, "auto-fallback-timeout");
    expect(hooksNamed(seen, "PermissionRequest")[0]).toMatchObject({ status: "waiting", openPrompts: 1 });
    expect(hooksNamed(seen, "PermissionDenied").at(-1)).toMatchObject({ status: "working", openPrompts: 0 });
    expectTurnsFinished(t, 1);
    expect(steps(t).map((s) => s.failed)).toEqual([true, true, true]);
  });

  test.failing("a question nobody answered doesn't say it was answered on the Mac", async () => {
    const t = helper(dirs);
    await run(t, "auto-fallback-timeout");
    expect(t.broker.listRecent(5)[0]?.outcome).not.toBe("Answered on the Mac");
  });

  test("a call the classifier gives no verdict on reads as not done, and the turn goes on", async () => {
    const t = helper(dirs);
    const seen = await run(t, "auto-no-verdict");
    const [denied] = hooksNamed(seen, "PermissionDenied");
    expect(denied).toMatchObject({ status: "working", openTurns: 1, openPrompts: 0, running: 0 });
    expectTurnsFinished(t, 1);
    expect(steps(t).map((s) => s.failed)).toEqual([true]);
    expect(promptEvents(t)).toEqual([]);
  });
});

/** Neither refusal fires a hook of its own: PreToolUse, then Stop. */
function expectRefusedQuietly(t: ReturnType<typeof helper>, seen: Seen[]) {
  const events = new Set(seen.map((s) => s.hook.hook_event_name));
  expect(events.has("PermissionDenied") || events.has("PermissionRequest")).toBe(false);
  expect(seen.filter((s) => s.status === "waiting" || s.openPrompts > 0)).toEqual([]);
  expect(promptEvents(t)).toEqual([]);
  expect(t.done().every((turn) => turn.summary === "refused")).toBe(true);
}

describe("Don't ask and deny rules", () => {
  test("Don't ask: a call that would have asked is refused and nothing waits on the phone", async () => {
    const t = helper(dirs);
    const seen = await run(t, "dont-ask");
    expectRefusedQuietly(t, seen);
    expectTurnsFinished(t, 1);
    expect(steps(t).map((s) => s.failed)).toEqual([true]);
    expect(permissionModeField("s1")).toEqual({ permissionMode: "dontAsk" });
  });

  test("a deny rule refuses with permissions bypassed and in the modes after it", async () => {
    const t = helper(dirs);
    const seen = await run(t, "deny-rule");
    const modes = hooksNamed(seen, "PreToolUse").map((s) => s.hook.permission_mode);
    expect(modes).toEqual(["bypassPermissions", "auto", "default", "acceptEdits"]);
    expectRefusedQuietly(t, seen);
    // The last, in plan mode, Claude didn't try.
    expectTurnsFinished(t, 5);
    expect(steps(t).map((s) => s.failed)).toEqual([true, true, true, true]);
  });

  test("a deny rule refuses in Don't ask, even for a tool the settings allow", async () => {
    const t = helper(dirs);
    const seen = await run(t, "deny-rule-dont-ask");
    expectRefusedQuietly(t, seen);
    expectTurnsFinished(t, 1);
    expect(steps(t).map((s) => s.failed)).toEqual([true]);
  });
});

const screen = (name: string) =>
  readFileSync(join(import.meta.dir, "fixtures", "screens", `claude-2.1.351-${name}.txt`), "utf8");

describe("the phone's mode menu in a Don't ask chat", () => {
  // The footers as Claude Code showed them: Don't ask, then after each Shift+Tab.
  const recorded = ["dont-ask", ...[1, 2, 3, 4].map((i) => `dont-ask-shift-tab-${i}`)].map(screen);

  test("Shift+Tab leaves Don't ask and never comes back to it", () => {
    expect(recorded.map(modeFromScreen)).toEqual(["dontAsk", "default", "acceptEdits", "plan", "auto"]);
    expect(modeFromScreen(screen("dont-ask-shift-tab-5"))).toBe("default");
  });

  test("the menu offers the usual modes, and picking one switches to it", async () => {
    for (const [target, presses] of [
      ["default", 1],
      ["acceptEdits", 2],
      ["plan", 3],
    ] as const) {
      forgetHeld("s1");
      let at = 0;
      const ops = {
        ptyScreen: async () => recorded[at] as string,
        ptyShiftTab: async () => {
          at++;
          return { ok: true };
        },
      } as unknown as TypeOps;
      const session = { id: "s1", ptySocket: "/tmp/p.sock", ptyToken: "t", pid: 77 } as SessionRecord;
      expect(await switchPermissionMode(session, target, ops, { settleMs: 20 })).toBe(target);
      expect(at).toBe(presses);
      expect(offeredModes("s1")).toEqual(["default", "acceptEdits", "plan"]);
    }
  });

  test("an open auto mode question hides the footer, so no mode is read off it", () => {
    expect(modeFromScreen(screen("auto-fallback-prompt"))).toBeNull();
  });

  test("the recorded chat reports Don't ask to the phone", () => {
    const [prompt] = recordedHooks("dont-ask").filter(
      (h) => h.payload.hook_event_name === "UserPromptSubmit",
    );
    expect((prompt?.payload as { permission_mode?: string } | undefined)?.permission_mode).toBe("dontAsk");
  });
});
