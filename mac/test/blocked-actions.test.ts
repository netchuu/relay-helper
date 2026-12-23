// What a question or an unreadable screen blocks is held, shown on the phone, and carried out once the screen is free.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Broker } from "../src/daemon/broker.ts";
import { openDb } from "../src/daemon/db.ts";
import { DialogWatcher } from "../src/daemon/dialogWatch.ts";
import { EventLog } from "../src/daemon/events.ts";
import { forgetHeld } from "../src/daemon/held.ts";
import {
  answerScreenDialog,
  closeScreenDialog,
  defaultTypeOps,
  readScreen,
  type TypeOps,
} from "../src/daemon/inject.ts";
import { pendingPicks } from "../src/daemon/pendingPick.ts";
import { publicSession, Registry } from "../src/daemon/registry.ts";
import { deliverQueued, ReplyQueue } from "../src/daemon/replyQueue.ts";
import { createRpc, type RpcDeps } from "../src/daemon/rpc.ts";
import { platform } from "../src/platform/index.ts";

const RULE = "─".repeat(80);
const MODES = ["default", "acceptEdits", "plan"];
const FOOTERS: Record<string, string> = {
  default: "  ⏸ manual mode on (shift+tab to cycle)",
  acceptEdits: "  ⏵⏵ accept edits on (shift+tab to cycle)",
  plan: "  ⏸ plan mode on (shift+tab to cycle)",
};
const LIMIT = [
  RULE,
  " You've reached your usage limit",
  "",
  " ❯ 1. Stop and wait for limit to reset",
  "   2. Switch to extra usage",
  "",
  " Enter to confirm · Esc to cancel",
].join("\n");
// The transcript view's footer holds the words that also mark manual mode.
const UNREADABLE = ["  some output", RULE, "  Showing detailed transcript · ? for shortcuts"].join("\n");

const SWITCH = readFileSync(
  new URL("./fixtures/screens/claude-2.1.357-switch-model-question.txt", import.meta.url),
  "utf8",
);

const read = platform.presence.read;
const tabRoutes = platform.typing.routes;
// The watcher's cards outlive a test, so each one gets its own session.
let count = 0;
let id = "s0";
beforeEach(() => {
  id = `s${++count}`;
  forgetHeld(id);
  for (const other of pendingPicks.ids()) pendingPicks.clear(other);
  platform.presence.read = async () => ({ idleSeconds: 60, locked: false, source: "test" });
  // The session is an iTerm tab, which the session update only knows a route for on macOS.
  platform.typing.routes = (t) => (t === "iTerm.app" || !t ? ["iterm"] : []);
});
afterEach(() => {
  platform.presence.read = read;
  platform.typing.routes = tabRoutes;
});

/** An iTerm tab: a prompt with the mode's footer, or `cover` over it until a key closes it. */
function setup(cover: string) {
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  registry.touch(id, {
    cwd: "/Users/me/web-shop",
    env: { termProgram: "iTerm.app", claudePid: 4242 },
  });
  const broker = new Broker(db, events);
  const queue = new ReplyQueue(db, events, registry);
  const term = {
    cover: cover as string | null,
    mode: 0,
    keys: [] as string[],
    typed: [] as string[],
    onKey: undefined as ((key: string) => void) | undefined,
    onType: undefined as (() => void) | undefined,
    beforeEnter: undefined as (() => Promise<void>) | undefined,
    /** Enter leaves the question drawn, as before Claude Code redraws. */
    lingers: false,
  };
  const screen = () => term.cover ?? [RULE, "❯ ", RULE, FOOTERS[MODES[term.mode] as string]].join("\n");
  const ops: TypeOps = {
    ...defaultTypeOps,
    sleep: async () => {},
    routes: () => ["iterm"],
    ttyOf: async () => "/dev/ttys004",
    wrapperTtysOf: async () => [],
    inFront: async () => true,
    peek: async () => ({ front: true, screen: screen() }),
    type: async (_route, _tty, text) => {
      term.typed.push(text);
      term.onType?.();
      return true;
    },
    enter: async () => {
      await term.beforeEnter?.();
      term.keys.push("enter");
      if (!term.lingers) term.cover = null;
      return true;
    },
    tabKey: async (_route, _tty, key) => {
      term.keys.push(key);
      if (key === "shiftTab") term.mode = (term.mode + 1) % MODES.length;
      if (key === "enter" || key === "escape") term.cover = null;
      term.onKey?.(key);
      return true;
    },
  };
  const dialogs = new DialogWatcher({
    registry,
    events,
    broker,
    hasOpen: (id) => broker.listOpen(id).some((p) => !p.dialog),
    held: (id) => pendingPicks.isBlocked(id) || queue.list(id).some((r) => r.waitsFor === "dialog"),
    read: (s) => readScreen(s, ops),
    press: (s, id, label) => answerScreenDialog(s, id, label, ops),
    closeDialog: (s, id) => closeScreenDialog(s, id, ops),
  });
  const rpc = createRpc({
    db,
    events,
    registry,
    broker,
    dialogs,
    replies: queue,
    config: { preferTyping: true },
    typeOps: ops,
  } as unknown as RpcDeps);
  const call = (method: string, params: unknown) => rpc(method, params, "phone", { dialogs: true });
  /** One round of the daemon's queue timer. */
  const drain = async () => {
    await rpc.applyPicks();
    await queue.drain(
      deliverQueued({
        preferTyping: true,
        hasOpenPrompt: (id) => broker.hasOpen(id),
        typeOps: ops,
      }),
    );
  };
  const atMac = () => publicSession(registry.get(id) as never).atMac;
  const pending = () => publicSession(registry.get(id) as never).pendingPermissionMode;
  const answer = async (label: string) => {
    const p = broker.listOpen(id)[0];
    if (p?.payload.kind !== "question") throw new Error("no question on the phone");
    const question = p.payload.questions[0]?.question ?? "";
    expect(
      await call("prompt.answer", {
        promptId: p.id,
        answer: { kind: "question", answers: { [question]: label } },
      }),
    ).toEqual({
      result: { ok: true },
    });
  };
  const settle = () => new Promise((r) => setTimeout(r, 20));
  return { registry, broker, queue, dialogs, term, call, drain, atMac, pending, answer, settle };
}

const send = () => ({ sessionId: id, text: "Ship it", sendId: "m1" });

test("a send blocked by a question shows it on the phone and is delivered after the answer", async () => {
  const t = setup(LIMIT);
  expect(await t.call("session.send", send())).toEqual({ result: { via: "queued", reason: "dialog" } });
  await t.settle();
  expect(t.broker.listOpen(id).map((p) => p.dialog?.kind)).toEqual(["rateLimit"]);
  await t.drain();
  expect([t.term.typed, t.term.keys]).toEqual([[], []]);

  await t.answer("Stop and wait for limit to reset");
  await t.drain();
  expect(t.term.typed).toEqual(["Ship it"]);
  expect(t.queue.list(id)).toEqual([]);
});

test("answering the second option of a yes or no question presses it, though the cursor moves there", async () => {
  const at = (cursor: 0 | 1) =>
    [
      RULE,
      " /Users/me/web-shop",
      "",
      ` ${cursor === 0 ? "❯" : " "} No, exit`,
      ` ${cursor === 1 ? "❯" : " "} Yes, go on`,
      "",
      " enter to confirm · esc to cancel",
    ].join("\n");
  const t = setup(at(0));
  t.term.onKey = (key) => {
    if (key === "down") t.term.cover = at(1);
  };
  await t.call("session.send", send());
  await t.settle();
  await t.answer("Yes, go on");
  expect(t.term.keys).toEqual(["down", "enter"]);
  await t.drain();
  expect(t.term.typed).toEqual(["Ship it"]);
});

test("a mode change blocked by a question is kept and switched after the answer", async () => {
  const t = setup(LIMIT);
  expect(await t.call("session.permissionMode", { sessionId: id, mode: "plan", wait: true })).toEqual({
    result: { mode: "default", queued: true },
  });
  await t.settle();
  expect(t.pending()).toBe("plan");
  expect(t.broker.listOpen(id)).toHaveLength(1);
  await t.drain();
  expect(t.term.keys).toEqual([]);

  await t.answer("Stop and wait for limit to reset");
  await t.drain();
  expect(MODES[t.term.mode]).toBe("plan");
  expect(t.pending()).toBeUndefined();
});

test("a model pick blocked by a question is kept and typed after the answer", async () => {
  const t = setup(LIMIT);
  expect(await t.call("session.model", { sessionId: id, model: "opus" })).toEqual({
    result: { via: "queued" },
  });
  await t.drain();
  expect(t.term.typed).toEqual([]);

  await t.answer("Stop and wait for limit to reset");
  await t.drain();
  expect(t.term.typed).toEqual(["/model opus"]);
});

test("a mode pick on a screen Relay can't read presses nothing until it is closed", async () => {
  const t = setup(UNREADABLE);
  expect(await t.call("session.permissionMode", { sessionId: id, mode: "plan", wait: true })).toEqual({
    result: { mode: "default", queued: true },
  });
  await t.settle();
  await t.drain();
  expect(t.term.keys).toEqual([]);
  expect(t.atMac()?.id).toBe("d_covered");
  await t.call("session.dialog", { sessionId: id, dialogId: "d_covered", action: "close" });
  await t.drain();
  expect(MODES[t.term.mode]).toBe("plan");
});

test("a model pick on a screen Relay can't read is kept, not refused", async () => {
  const t = setup(UNREADABLE);
  expect(await t.call("session.model", { sessionId: id, model: "opus" })).toEqual({
    result: { via: "queued" },
  });
  await t.settle();
  expect(t.atMac()?.id).toBe("d_covered");
});

test("a model picked while Claude works raises no card, whatever the screen shows", async () => {
  const t = setup(UNREADABLE);
  t.registry.setStatus(id, "working");
  await t.call("session.model", { sessionId: id, model: "opus" });
  await t.dialogs.tick();
  await t.drain();
  await t.dialogs.tick();
  expect(pendingPicks.isBlocked(id)).toBe(false);
  expect(t.atMac()).toBeUndefined();
});

test("a mode change without wait is refused without asking for the computer", async () => {
  const t = setup(LIMIT);
  const out = await t.call("session.permissionMode", { sessionId: id, mode: "plan" });
  expect(JSON.stringify(out)).not.toContain("computer");
  expect(out).toHaveProperty("error");
  expect(t.pending()).toBeUndefined();
});

test("a screen Relay can't read offers Close, and nothing is pressed until the phone says so", async () => {
  const t = setup(UNREADABLE);
  expect(await t.call("session.send", send())).toEqual({ result: { via: "queued", reason: "dialog" } });
  await t.settle();
  expect(t.atMac()).toEqual({
    id: "d_covered",
    kind: "covered",
    title: "Claude Code's prompt isn't showing",
    canClose: true,
  });
  await t.drain();
  await t.dialogs.tick();
  await t.drain();
  expect([t.term.typed, t.term.keys]).toEqual([[], []]);
  expect(t.atMac()?.id).toBe("d_covered");

  expect(await t.call("session.dialog", { sessionId: id, dialogId: "d_covered", action: "close" })).toEqual({
    result: { ok: true },
  });
  expect(t.term.keys).toEqual(["escape"]);
  expect(t.atMac()).toBeUndefined();
  await t.drain();
  expect(t.term.typed).toEqual(["Ship it"]);
});

test("Close presses nothing once the prompt is back", async () => {
  const t = setup(UNREADABLE);
  await t.call("session.send", send());
  await t.settle();
  t.term.cover = null;
  const out = await t.call("session.dialog", { sessionId: id, dialogId: "d_covered", action: "close" });
  expect(out).toHaveProperty("error.code", "conflict");
  expect(t.term.keys).toEqual([]);
});

test("a screen with no prompt line that blocks nothing shows no card", async () => {
  const t = setup(UNREADABLE);
  await t.dialogs.look(id);
  await t.dialogs.look(id);
  expect(t.atMac()).toBeUndefined();
});

for (const first of ["the new pick", "the held pick"]) {
  test(`a mode picked as the held one is applied wins, ${first} going first`, async () => {
    const t = setup(LIMIT);
    await t.call("session.permissionMode", { sessionId: id, mode: "plan", wait: true });
    await t.settle();
    await t.answer("Stop and wait for limit to reset");

    const pick = () => t.call("session.permissionMode", { sessionId: id, mode: "acceptEdits", wait: true });
    let picked: ReturnType<typeof pick>;
    if (first === "the new pick") {
      picked = pick();
      await Promise.all([picked, t.drain()]);
    } else {
      const round = t.drain();
      picked = pick();
      await Promise.all([picked, round]);
    }
    expect(await picked).toEqual({ result: { mode: "acceptEdits" } });
    await t.drain();
    expect(MODES[t.term.mode]).toBe("acceptEdits");
    expect(t.pending()).toBeUndefined();
  });
}

const switchDone = "Yes, switch to Sonnet 5.6";

test("a /model question left for the phone is a card, and messages wait behind it", async () => {
  const t = setup("");
  t.term.cover = null;
  t.term.onType = () => {
    t.term.cover = SWITCH;
  };
  expect(await t.call("session.send", { sessionId: id, text: "/model opus", sendId: "m0" })).toEqual({
    result: { via: "iterm" },
  });
  t.term.onType = undefined;
  await t.settle();
  expect(t.broker.listOpen(id).map((p) => p.dialog?.kind)).toEqual(["modelSwitch"]);
  expect(t.atMac()).toBeUndefined();

  expect(await t.call("session.send", send())).toEqual({ result: { via: "queued", reason: "dialog" } });
  await t.drain();
  expect(t.term.typed).toEqual(["/model opus"]);

  await t.answer(switchDone);
  expect(t.term.keys.at(-1)).toBe("enter");
  await t.drain();
  expect(t.term.typed).toEqual(["/model opus", "Ship it"]);
});

test("a /model question for the model asked is answered without a card, even if the screen is read meanwhile", async () => {
  const t = setup("");
  t.term.cover = null;
  t.term.onType = () => {
    t.term.cover = SWITCH;
  };
  const cards: number[] = [];
  t.term.beforeEnter = async () => {
    await t.dialogs.look(id, true);
    cards.push(t.broker.listOpen(id).length);
  };
  expect(await t.call("session.send", { sessionId: id, text: "/model sonnet" })).toEqual({
    result: { via: "iterm" },
  });
  expect([t.term.keys, cards, t.broker.listOpen(id)]).toEqual([["stash", "enter"], [0], []]);
});

test("a switch question opened at the computer goes to the phone", async () => {
  const t = setup(SWITCH);
  await t.dialogs.look(id);
  expect(t.broker.listOpen(id).map((p) => p.dialog)).toEqual([
    { kind: "modelSwitch", title: "Switch model?" },
  ]);
  expect(await t.call("session.send", send())).toEqual({ result: { via: "queued", reason: "dialog" } });
  t.term.onKey = (key) => {
    if (key === "down") t.term.cover = SWITCH.replace("❯ 1.", "  1.").replace("  2. No", "❯ 2. No");
  };
  await t.answer("No, go back");
  expect(t.term.keys).toEqual(["down", "enter"]);
  await t.drain();
  expect(t.term.typed).toEqual(["Ship it"]);
});

test("a /model question still drawn just after its Enter raises no card", async () => {
  const t = setup("");
  t.term.cover = null;
  t.term.onType = () => {
    t.term.cover = SWITCH;
  };
  t.term.lingers = true;
  await t.call("session.send", { sessionId: id, text: "/model sonnet" });
  expect(t.term.keys.at(-1)).toBe("enter");
  await t.dialogs.look(id);
  expect(t.broker.listOpen(id)).toEqual([]);
});
