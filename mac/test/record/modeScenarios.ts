/** What each mode recording does, on the phone's side and at the computer. */
import { type Session, sleep } from "./modes.ts";

interface Scenario {
  name: string;
  about: string;
  /** Claude Code's start flags; manual mode when absent. */
  flags?: string;
  /** Merged into the scratch home's user settings. */
  userSettings?: Record<string, unknown>;
  run: (s: Session) => Promise<void>;
}

const bash = (command: string) =>
  `Run this exact command with the Bash tool, once, then reply with one short sentence: ${command}`;

const answer = (s: Session, prompt: { id: string }, a: Record<string, unknown>) =>
  s.phone("prompt.answer", { promptId: prompt.id, answer: a });

const permission = (s: Session, prompt: { id: string }, action: string, reason?: string) =>
  answer(s, prompt, { kind: "permission", action, ...(reason ? { reason } : {}) });

const plan = (s: Session, prompt: { id: string }, action: string, feedback?: string) =>
  answer(s, prompt, { kind: "plan", action, ...(feedback ? { feedback } : {}) });

const PLAN_PROMPT =
  "Plan adding the line hello to notes.txt. Do not explore. Call ExitPlanMode right away with a two-line plan, and once approved do it with the Edit tool and say done.";

/** Text typed at the computer and entered, outside the recording of single keys. */
const tmuxType = (s: Session, text: string) => s.key(text, "Enter");

export const SCENARIOS: Scenario[] = [
  {
    name: "manual-answers",
    about: "Manual mode: Allow, Deny with a reason and Always Allow from the phone, then a matching command.",
    run: async (s) => {
      await s.send(bash("touch allowed.txt"));
      let [p] = await s.open();
      await s.look("asked");
      await permission(s, p, "allow");
      await s.hook("Stop", 1);
      await s.look("allowed");
      await s.send(bash("touch denied.txt"));
      [p] = await s.open();
      await permission(s, p, "deny", "Not that file.");
      await s.hook("Stop", 2);
      await s.look("denied");
      await s.send(bash("mkdir first"));
      [p] = await s.open();
      await s.look("asked-always");
      await permission(s, p, "allow_always");
      await s.hook("Stop", 3);
      await s.send(bash("mkdir second"));
      await s.hook("Stop", 4);
      await s.look("matching");
    },
  },
  {
    name: "manual-always-rule",
    about: "Manual mode: Always Allow from the phone on a command whose suggestion is a rule.",
    run: async (s) => {
      await s.send(bash("ping -c 1 127.0.0.1"));
      const [p] = await s.open();
      await s.look("asked");
      await permission(s, p, "allow_always");
      await s.hook("Stop", 1);
      await s.send(bash("ping -c 1 127.0.0.1"));
      await s.hook("Stop", 2);
      await s.look("matching");
    },
  },
  {
    name: "manual-two-at-once",
    about: "Manual mode: two calls in one step; one answered at the computer while the phone shows it.",
    run: async (s) => {
      await s.send(
        "In one single reply, call the Bash tool twice in parallel: `touch one.txt` and `touch two.txt`. Then say done.",
      );
      await s.open();
      await sleep(3000);
      await s.look("asked");
      s.key("Enter");
      await sleep(5000);
      await s.look("answered-at-computer");
      const open = (await s.rpc("prompts.open")).result;
      if (open.length) await permission(s, open[0], "allow");
      await s.hook("Stop", 1);
      await s.look("done");
    },
  },
  {
    name: "manual-computer-answers",
    about: "Manual mode: Yes, the second choice and No at the computer while the phone shows the question.",
    run: async (s) => {
      await s.send(bash("touch yes.txt"));
      await s.open();
      s.key("1");
      await s.hook("Stop", 1);
      await s.look("yes");
      await s.send(bash("touch no.txt"));
      await s.open();
      s.key("Escape");
      await sleep(6000);
      await s.look("esc");
      await s.send(bash("touch second.txt"));
      await s.open();
      s.key("2");
      await s.hook("Stop", 2);
      await s.look("second-choice");
    },
  },
  {
    name: "manual-compact",
    about: "Manual mode: /compact typed at the computer, then sent by the phone, while a question is open.",
    run: async (s) => {
      await s.send(bash("touch a.txt"));
      let [p] = await s.open();
      await s.phone("session.send", { sessionId: s.id, text: "/compact", sendId: crypto.randomUUID() });
      await sleep(5000);
      await s.look("phone-compact");
      tmuxType(s, "/compact");
      await sleep(5000);
      await s.look("typed-compact");
      [p] = (await s.rpc("prompts.open")).result;
      if (p) await permission(s, p, "allow");
      await sleep(20_000);
      await s.look("answered");
    },
  },
  {
    name: "manual-stop",
    about: "Manual mode: the phone's Stop while a question is open.",
    run: async (s) => {
      await s.send(bash("touch stopped.txt"));
      await s.open();
      await s.phone("session.interrupt", { sessionId: s.id });
      await sleep(6000);
      await s.look("stopped");
      await s.send("Say OK.");
      await s.hook("Stop", 1);
      await s.look("next");
    },
  },
  {
    name: "manual-restart",
    about:
      "Manual mode: the helper restarts while a question is open, which is then answered at the computer.",
    run: async (s) => {
      await s.send(bash("touch restart.txt"));
      await s.open();
      s.write({ kind: "restart" });
      await s.stopHelper();
      await sleep(2000);
      await s.startHelper();
      await sleep(8000);
      await s.look("restarted");
      s.key("1");
      await s.hook("Stop", 1);
      await s.look("answered");
    },
  },
  {
    name: "accept-edits",
    about: "Accept edits: an edit inside the folder runs; a command that writes outside it asks.",
    flags: "--permission-mode acceptEdits",
    run: async (s) => {
      await s.send("Append the line hello to notes.txt with the Edit tool, then say done.");
      await s.hook("Stop", 1);
      await s.look("edited");
      await s.send(bash(`touch ${s.outside}/outside.txt`));
      const [p] = await s.open();
      await s.look("outside");
      await permission(s, p, "deny", "Stay in the folder.");
      await s.hook("Stop", 2);
      await s.look("denied");
    },
  },
  {
    name: "plan-revise-approve",
    about: "Plan mode: revise, then approve with each edit still asking.",
    flags: "--permission-mode plan",
    run: async (s) => {
      await s.send(PLAN_PROMPT);
      let [p] = await s.open();
      await s.look("plan");
      await plan(s, p, "revise", "Add the word world instead.");
      await s.hook("PermissionRequest", 2);
      [p] = await s.open();
      await s.look("revised");
      await plan(s, p, "approve");
      [p] = await s.open();
      await s.look("approved");
      await permission(s, p, "allow");
      await s.hook("Stop", 1);
      await s.look("done");
    },
  },
  {
    name: "plan-accept-edits",
    about: "Plan mode: approve and accept edits.",
    flags: "--permission-mode plan",
    run: async (s) => {
      await s.send(PLAN_PROMPT);
      const [p] = await s.open();
      await plan(s, p, "approve_accept_edits");
      await s.hook("Stop", 1);
      await s.look("done");
    },
  },
  {
    name: "plan-bypass",
    about: "Plan mode: approve and bypass permissions.",
    flags: "--permission-mode plan --allow-dangerously-skip-permissions",
    run: async (s) => {
      await s.send(PLAN_PROMPT);
      const [p] = await s.open();
      await plan(s, p, "approve_bypass_permissions");
      await s.hook("Stop", 1);
      await s.look("done");
    },
  },
  {
    name: "plan-reject",
    about: "Plan mode: reject the plan.",
    flags: "--permission-mode plan",
    run: async (s) => {
      await s.send(PLAN_PROMPT);
      const [p] = await s.open();
      await plan(s, p, "reject", "Not now.");
      await sleep(8000);
      await s.look("rejected");
      await s.send("Say OK.");
      await s.hook("Stop", 1);
      await s.look("next");
    },
  },
  {
    name: "shift-tab",
    about: "Shift+Tab at the computer, while idle and during a turn: when the phone learns of it.",
    run: async (s) => {
      await s.send("Say OK.");
      await s.hook("Stop", 1);
      await s.look("before");
      s.key("BTab");
      await sleep(20_000);
      await s.look("idle-pressed");
      await s.send("Say OK again.");
      await s.hook("Stop", 2);
      await s.look("next-prompt");
      await s.send(bash("sleep 25"));
      await s.hook("PreToolUse", 1);
      s.key("BTab");
      await sleep(5000);
      await s.look("mid-turn-pressed");
      await sleep(4000);
      const [p] = (await s.rpc("prompts.open")).result;
      if (p) await permission(s, p, "allow");
      await s.hook("Stop", 3, 120_000);
      await s.look("after-turn");
    },
  },
  {
    name: "phone-switch",
    about: "The phone switches the mode while a question is open, during a turn, and while idle.",
    run: async (s) => {
      await s.send(bash("touch asked.txt"));
      const [p] = await s.open();
      await s.look("question");
      await s.phone("session.permissionMode", { sessionId: s.id, mode: "plan" });
      await s.look("question-refused");
      await permission(s, p, "allow");
      await s.hook("Stop", 1);
      await s.send(bash("sleep 20"));
      await s.hook("PreToolUse", 2);
      await s.look("running");
      await s.phone("session.permissionMode", { sessionId: s.id, mode: "acceptEdits" });
      await s.look("running-switched");
      await sleep(5000);
      await s.look("running-later");
      await s.hook("Stop", 2);
      await s.look("done");
      await s.phone("session.permissionMode", { sessionId: s.id, mode: "plan" });
      await sleep(3000);
      await s.look("idle-switched");
    },
  },
  {
    name: "manual-two-agents",
    about:
      "Manual mode: two agents each ask at once; one is answered at the computer, the other on the phone.",
    run: async (s) => {
      await s.send(
        "In one single reply, call the Agent tool twice in parallel with run_in_background false. The first agent's whole task: run `touch one.txt` with Bash. The second's: run `touch two.txt` with Bash. Then say done.",
      );
      await s.open();
      await sleep(10_000);
      await s.look("asked");
      s.key("1");
      await sleep(8000);
      await s.look("answered-at-computer");
      const [p] = (await s.rpc("prompts.open")).result;
      if (p) await permission(s, p, "allow");
      await sleep(20_000);
      await s.look("done");
    },
  },
  {
    name: "plan-auto",
    about: "Plan mode: approve and use auto mode.",
    flags: "--permission-mode plan",
    userSettings: { permissions: { defaultMode: "auto" } },
    run: async (s) => {
      await s.send(PLAN_PROMPT);
      const [p] = await s.open();
      await s.look("plan");
      await plan(s, p, "approve_auto");
      await s.hook("Stop", 1);
      await s.look("done");
    },
  },
];
