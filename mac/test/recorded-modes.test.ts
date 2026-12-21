// Manual, accept edits and plan mode as real Claude Code ran them (fixtures/modes), played through ledger, hooks and stopper.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { rmSync } from "node:fs";
import { modeFromScreen } from "../src/daemon/permissionMode.ts";
import { resetUsage } from "../src/daemon/usage.ts";
import { helper, startClock } from "./support/compaction.ts";
import { look, type Played, playModes, timeline } from "./support/modes.ts";

const dirs: string[] = [];
beforeEach(() => startClock(Date.parse("2026-11-09T09:59:00Z")));
afterEach(() => {
  setSystemTime();
  resetUsage();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A question opens, and the helper restarts under it. */
async function asksThenRestarts(t: ReturnType<typeof helper>, pid = process.pid) {
  // Only a chat whose process still runs has its question shown again.
  t.hookEnv.claudePid = pid;
  t.setPid(pid);
  await t.hook("UserPromptSubmit", { prompt: "go" });
  void t.hook("PermissionRequest", { tool_name: "Bash", tool_input: { command: "touch a" } });
  t.restart();
  await Bun.sleep(0);
}

async function play(name: string) {
  const t = helper(dirs);
  return { t, played: await playModes(t, name) };
}

const decision = (played: Played, hookId: number) =>
  JSON.parse(played.printed.get(hookId) as string).hookSpecificOutput.decision;
const recordedHook = (name: string, id: number) =>
  timeline(name).find((e) => e.kind === "hook" && e.id === id)?.payload as Record<string, any>;
const seconds = (name: string, from: (e: { kind: string; at: string }) => boolean, to: typeof from) => {
  const entries = timeline(name);
  const a = entries.find(from);
  const b = entries.find((e) => entries.indexOf(e) > entries.indexOf(a as never) && to(e));
  return (Date.parse(b?.at as string) - Date.parse(a?.at as string)) / 1000;
};

describe("manual mode: the phone answers", () => {
  test("Allow runs the call, Deny gives Claude the reason, Always allow lets the next call through", async () => {
    const { t, played } = await play("manual-answers");
    expect(decision(played, 4)).toEqual({ behavior: "allow" });
    expect(decision(played, 9)).toEqual({
      behavior: "deny",
      message: "The user denied this from their phone. Reason: Not that file.",
    });
    expect(look(played, "denied").phone).toMatchObject({ status: "idle", questions: [], openTurns: 0 });
    // Claude Code offered "accept edits for this folder" for a mkdir; the phone passes its suggestion back as it came.
    const suggested = recordedHook("manual-answers", 13).permission_suggestions;
    expect(decision(played, 13)).toEqual({ behavior: "allow", updatedPermissions: suggested });
    // The next mkdir asked nothing: three questions in four turns.
    expect(played.asked).toEqual(["Bash", "Bash", "Bash"]);
    expect(look(played, "matching").phone).toMatchObject({
      mode: "acceptEdits",
      status: "idle",
      questions: [],
    });
    expect(t.broker.listRecent(5).map((p) => p.outcome)).toEqual(["Always allowed", "Denied", "Allowed"]);
  });

  test("Always allow on a command Claude Code offers a rule for lets the same command through", async () => {
    const { played } = await play("manual-always-rule");
    expect(decision(played, 4).updatedPermissions[0]).toMatchObject({
      type: "addRules",
      rules: [{ toolName: "Bash", ruleContent: "ping -c 1 127.0.0.1" }],
      behavior: "allow",
    });
    expect(played.asked).toEqual(["Bash"]);
    expect(look(played, "matching").phone).toMatchObject({ mode: "default", status: "idle", questions: [] });
  });
});

describe("manual mode: more than one question, or the computer answers", () => {
  test("a question answered at the computer closes on the phone and the next one shows", async () => {
    const { t, played } = await play("manual-two-at-once");
    // Claude Code asks for the second call only after the first is done: the questions come one at a time.
    expect(played.asked).toEqual(["Bash", "Bash"]);
    expect(played.printed.get(4)).toBe("");
    expect(look(played, "answered-at-computer").phone).toMatchObject({
      status: "waiting",
      questions: ["Bash"],
    });
    expect(decision(played, 7)).toEqual({ behavior: "allow" });
    expect(look(played, "done").phone).toMatchObject({ status: "idle", questions: [], openTurns: 0 });
    expect(t.broker.listRecent(5).map((p) => p.outcome)).toEqual(["Allowed", "Answered on the Mac"]);
  });

  test("Yes, the second choice and No at the computer each close the card and end or continue the turn", async () => {
    const { played } = await play("manual-computer-answers");
    for (const id of [4, 9, 12]) expect(played.printed.get(id)).toBe("");
    for (const label of ["yes", "esc", "second-choice"])
      expect(look(played, label).phone).toMatchObject({ status: "idle", questions: [], openTurns: 0 });
  });

  test("a question from each of two background agents closes when the main turn stops", async () => {
    const { played } = await play("manual-two-agents");
    expect(played.asked).toEqual(["Bash", "Bash"]);
    // Both calls were answered with nothing: Claude Code asks at the computer instead.
    expect(played.printed.get(8)).toBe("");
    expect(played.printed.get(10)).toBe("");
    expect(look(played, "asked").terminal.agents).toBe("waiting");
    expect(look(played, "asked").phone).toMatchObject({
      status: "waiting",
      questions: [],
      atMac: "Claude needs your permission",
    });
  });

  test.failing("the phone shows the question of a background agent while it waits at the computer", async () => {
    const { played } = await play("manual-two-agents");
    expect(look(played, "asked").phone.questions.length).toBeGreaterThan(0);
  });
});

describe("manual mode: a question is open when something else happens", () => {
  test("typing /compact at the computer answers the question and the phone ends idle", async () => {
    const { played } = await play("manual-compact");
    // The keys went to Claude Code's question: Enter chose Yes. No compaction ran.
    expect(played.printed.get(4)).toBe("");
    expect(look(played, "typed-compact").phone).toMatchObject({
      status: "idle",
      questions: [],
      openTurns: 0,
    });
  });

  test("a message from the phone is refused while the question is open", async () => {
    const { played } = await play("manual-compact");
    expect(played.calls[0]).toMatchObject({
      method: "session.send",
      result: null,
      error: { code: "conflict", message: "the session is waiting for an answer; answer its prompt instead" },
    });
  });

  test("Stop from the phone denies the call with the interrupt and ends the turn", async () => {
    const { played } = await play("manual-stop");
    expect(decision(played, 4)).toEqual({
      behavior: "deny",
      message: "The user stopped this from their phone.",
      interrupt: true,
    });
    expect(played.calls[0]?.result).toMatchObject({ via: "prompt" });
    expect(look(played, "stopped").phone).toMatchObject({ status: "idle", questions: [], openTurns: 0 });
    expect(look(played, "next").phone).toMatchObject({ status: "idle", questions: [], openTurns: 0 });
  });

  test("after a helper restart the question shows as waiting at the computer until it is answered there", async () => {
    const { t, played } = await play("manual-restart");
    expect(played.printed.get(4)).toBe("");
    expect(look(played, "restarted").phone).toMatchObject({
      status: "waiting",
      questions: [],
      openTurns: 1,
      atMac: "A question on your computer",
    });
    expect(look(played, "restarted").terminal.agents).toBe("waiting");
    expect(look(played, "answered").phone).toMatchObject({ status: "idle", questions: [], openTurns: 0 });
    expect(look(played, "answered").phone.atMac).toBeUndefined();
    expect(t.seen.filter((e) => e.type === "session.notice" && e.level === "attention")).toHaveLength(1);
  });

  test("an allowed call that runs long stops showing as waiting before it ends", async () => {
    const t = helper(dirs);
    await asksThenRestarts(t);
    expect(t.atMac()).toBeDefined();
    t.sweep("busy");
    await t.lookForDialogs();
    expect(t.atMac()).toBeUndefined();
    expect(t.status()).toBe("working");
  });

  test("a second restart still shows it", async () => {
    const t = helper(dirs);
    await asksThenRestarts(t);
    t.restart();
    await Bun.sleep(0);
    expect(t.status()).toBe("waiting");
    expect(t.atMac()?.title).toBe("A question on your computer");
    await t.hook("PostToolUse", { tool_name: "Bash", tool_use_id: "a" });
    expect(t.atMac()).toBeUndefined();
  });

  test("a chat that quit while the helper was down gets no notice", async () => {
    const t = helper(dirs);
    // No process has this pid.
    await asksThenRestarts(t, 999_999_999);
    expect(t.atMac()).toBeUndefined();
    expect(t.seen.filter((e) => e.type === "session.notice" && e.level === "attention")).toEqual([]);
  });

  test("a No at the computer, which no hook follows, clears it", async () => {
    const t = helper(dirs);
    await asksThenRestarts(t);
    t.sweep("idle");
    await t.lookForDialogs();
    expect(t.atMac()).toBeUndefined();
  });

  test("a call that ran clears it at once", async () => {
    const t = helper(dirs);
    await asksThenRestarts(t);
    await t.hook("PostToolUse", { tool_name: "Bash", tool_use_id: "a" });
    expect(t.atMac()).toBeUndefined();
  });

  test("a permission notice with no card shows the question as waiting at the computer", async () => {
    const t = helper(dirs);
    await t.hook("UserPromptSubmit", { prompt: "go" });
    await t.hook("Notification", {
      notification_type: "permission_prompt",
      message: "Claude needs your permission",
    });
    expect(t.atMac()?.title).toBe("Claude needs your permission");
    expect(t.status()).toBe("waiting");
  });

  test("a permission notice with its card open adds nothing", async () => {
    const t = helper(dirs);
    await t.hook("UserPromptSubmit", { prompt: "go" });
    void t.hook("PermissionRequest", { tool_name: "Bash", tool_input: { command: "touch a" } });
    await t.hook("Notification", { notification_type: "permission_prompt" });
    expect(t.broker.listOpen()).toHaveLength(1);
    expect(t.atMac()).toBeUndefined();
  });

  test("where the screen can be read, it names the question after a restart", async () => {
    const t = helper(dirs);
    t.hookEnv.pty = "/tmp/p.sock";
    t.hookEnv.ptyToken = "t";
    t.showScreen(timeline("manual-restart").find((e) => e.label === "restarted")?.screen as string);
    await asksThenRestarts(t);
    expect(t.atMac()).toMatchObject({ title: "Bash command", canClose: true });
    t.sweep("busy");
    await t.lookForDialogs();
    expect(t.atMac()).toBeUndefined();
  });
});

describe("accept edits", () => {
  test("an edit runs without a question and a command outside the folder asks", async () => {
    const { played } = await play("accept-edits");
    // Read and Edit fired no PermissionRequest; the one question is the command that writes outside the folder.
    expect(played.asked).toEqual(["Bash"]);
    expect(look(played, "edited").phone).toMatchObject({
      mode: "acceptEdits",
      questions: [],
      status: "idle",
    });
    expect(look(played, "outside").phone).toMatchObject({
      mode: "acceptEdits",
      questions: ["Bash"],
      status: "waiting",
    });
    expect(decision(played, 10)).toEqual({
      behavior: "deny",
      message: "The user denied this from their phone. Reason: Stay in the folder.",
    });
    expect(look(played, "denied").phone).toMatchObject({
      status: "idle",
      questions: [],
      mode: "acceptEdits",
    });
  });
});

describe("plan mode", () => {
  const MODES = [
    ["plan-revise-approve", "Approve", "default"],
    ["plan-accept-edits", "Approve and accept edits", "acceptEdits"],
    ["plan-bypass", "Approve and bypass permissions", "bypassPermissions"],
    ["plan-auto", "Approve and use auto mode", "auto"],
  ] as const;

  for (const [name, choice, mode] of MODES)
    test(`${choice} sets ${mode} and the turn goes on`, async () => {
      const { played } = await play(name);
      expect(played.calls.every((c) => c.error === null)).toBe(true);
      const approval = played.calls.find((c) => c.params.answer.action?.startsWith("approve"));
      expect(approval?.printed).toBeDefined();
      expect(JSON.parse(approval?.printed as string).hookSpecificOutput.decision.behavior).toBe("allow");
      expect(look(played, "done").phone).toMatchObject({ mode, status: "idle", questions: [], openTurns: 0 });
    });

  test("Approve leaves each edit asking; the others make them run", async () => {
    const { played } = await play("plan-revise-approve");
    expect(look(played, "approved").phone).toMatchObject({ mode: "default", questions: ["Edit"] });
    expect((await play("plan-accept-edits")).played.asked).toEqual(["ExitPlanMode"]);
    expect((await play("plan-bypass")).played.asked).toEqual(["ExitPlanMode"]);
    expect((await play("plan-auto")).played.asked).toEqual(["ExitPlanMode"]);
  });

  test("Revise keeps planning and brings the new plan to the phone", async () => {
    const { played } = await play("plan-revise-approve");
    expect(decision(played, 8).behavior).toBe("deny");
    expect(decision(played, 8).message).toBe(
      "The user asked for changes to the plan (sent from their phone): Add the word world instead.",
    );
    expect(decision(played, 8).interrupt).toBeUndefined();
    expect(look(played, "plan").phone).toMatchObject({
      mode: "plan",
      questions: ["plan"],
      status: "waiting",
    });
    expect(look(played, "revised").phone).toMatchObject({
      mode: "plan",
      questions: ["plan"],
      status: "waiting",
    });
  });

  test("Reject ends the turn and stays in plan mode", async () => {
    const { t, played } = await play("plan-reject");
    expect(decision(played, 8)).toEqual({
      behavior: "deny",
      message: "The user rejected this plan from their phone. Reason: Not now.",
      interrupt: true,
    });
    expect(look(played, "rejected").phone).toMatchObject({
      mode: "plan",
      status: "idle",
      questions: [],
      openTurns: 0,
    });
    expect(look(played, "next").phone).toMatchObject({ mode: "plan", status: "idle", openTurns: 0 });
    expect(t.done().filter((turn) => turn.putBack || turn.failed)).toEqual([]);
  });
});

describe("Shift+Tab at the computer", () => {
  test("the phone keeps the old mode until a hook names the new one", async () => {
    const { played } = await play("shift-tab");
    // Idle: pressed, and 20 s later the phone still says manual while the footer says accept edits.
    expect(modeFromScreen(look(played, "idle-pressed").terminal.screen)).toBe("acceptEdits");
    expect(look(played, "idle-pressed").phone.mode).toBe("default");
    expect(look(played, "next-prompt").phone.mode).toBe("acceptEdits");
    // During a turn: pressed again, and 5 s later the phone still says accept edits while the footer says plan.
    expect(modeFromScreen(look(played, "mid-turn-pressed").terminal.screen)).toBe("plan");
    expect(look(played, "mid-turn-pressed").phone.mode).toBe("acceptEdits");
    expect(look(played, "after-turn").phone.mode).toBe("plan");
  });

  test("the old mode stays for as long as it takes the next hook that names a mode", () => {
    // The press, then the first hook with a permission_mode: the tool's PostToolUse, 23 s later.
    const late = seconds(
      "shift-tab",
      (e) => e.kind === "computer",
      (e) => e.kind === "hook" && (e as any).payload.permission_mode === "plan",
    );
    expect(Math.round(late)).toBeGreaterThan(20);
  });

  test.failing("the phone shows the new mode soon after the press", async () => {
    const { played } = await play("shift-tab");
    expect(look(played, "mid-turn-pressed").phone.mode).toBe(
      modeFromScreen(look(played, "mid-turn-pressed").terminal.screen) ?? undefined,
    );
  });
});

describe("the phone switches the mode", () => {
  test("while a turn runs it switches at once and the running call keeps the old one", async () => {
    const { played } = await play("phone-switch");
    const calls = played.calls.filter((c) => c.method === "session.permissionMode");
    expect(calls[1]).toMatchObject({ result: { mode: "acceptEdits" }, error: null });
    expect(look(played, "running").phone).toMatchObject({ mode: "default", status: "working" });
    expect(look(played, "running-switched").phone).toMatchObject({ mode: "acceptEdits", status: "working" });
    expect(look(played, "running-later").phone).toMatchObject({ mode: "acceptEdits", status: "working" });
    expect(look(played, "done").phone).toMatchObject({ mode: "acceptEdits", status: "idle" });
  });

  test("while idle it switches to plan", async () => {
    const { played } = await play("phone-switch");
    const calls = played.calls.filter((c) => c.method === "session.permissionMode");
    expect(calls[2]).toMatchObject({ result: { mode: "plan" }, error: null });
    expect(look(played, "idle-switched").phone).toMatchObject({ mode: "plan", status: "idle" });
  });

  test("while a question is open it is refused and the question can still be answered", async () => {
    const { played } = await play("phone-switch");
    const [refused, answered] = played.calls;
    expect(refused).toMatchObject({ method: "session.permissionMode", result: null });
    expect(refused?.error?.code).toBe("unavailable");
    expect(look(played, "question-refused").phone).toMatchObject({ mode: "default", questions: ["Bash"] });
    expect(answered?.error).toBeNull();
    expect(decision(played, 4)).toEqual({ behavior: "allow" });
  });

  test("while a question is open the phone is told to answer it first", async () => {
    const { played } = await play("phone-switch");
    expect(played.calls[0]?.error?.message).toContain("question");
  });
});
