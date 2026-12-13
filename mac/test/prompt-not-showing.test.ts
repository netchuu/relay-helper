import { expect, test } from "bun:test";
import { DeliveryError, DialogOpen, deliver, type GuiOps, type TypeOps } from "../src/daemon/inject.ts";
import type { SessionRecord } from "../src/daemon/registry.ts";

const RULE = "─".repeat(100);
const promptScreen = ["⏺ done", RULE, "❯ ", RULE, "  ⏵⏵ bypass permissions on"].join("\n");
const redrawing = ["⏺ Interrupted", "  Press Esc again to see more"].join("\n");

const gui: GuiOps = {
  desktopReady: async () => false,
  sendToDesktop: async () => "failed",
  isIdeSession: () => false,
  axAllowed: () => true,
  sendToIde: async () => "failed",
};
const session = { id: "s1", pid: 4242, ptySocket: "/tmp/p.sock", ptyToken: "t" } as unknown as SessionRecord;
const opts = { userTypingNow: false, preferTyping: true, submitted: () => true, submitWaitMs: 10 };

function ops(screens: () => string, typed: string[], sleeps: number[]): TypeOps {
  return {
    pty: async (_s, _t, _p, text) => {
      typed.push(text);
      return { ok: true };
    },
    ptyScreen: async () => screens(),
    tmuxScreen: async () => null,
    tmux: async () => {},
    routes: () => [],
    ttyOf: async () => null,
    peek: async () => null,
    type: async () => false,
    inFront: async () => true,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    gui,
  };
}

test("a prompt that comes back within a moment takes the message", async () => {
  const typed: string[] = [];
  let reads = 0;
  const res = await deliver(
    session,
    "hello",
    opts,
    ops(() => (++reads > 3 ? promptScreen : redrawing), typed, []),
  );
  expect(res.via).toBe("pty");
  expect(typed).toEqual(["hello"]);
});

test("a prompt that never shows is no question on the computer, and nothing is typed", async () => {
  const typed: string[] = [];
  const sleeps: number[] = [];
  const err = await deliver(
    session,
    "hello",
    opts,
    ops(() => redrawing, typed, sleeps),
  ).catch((e) => e);
  expect(err).toBeInstanceOf(DeliveryError);
  expect(err).not.toBeInstanceOf(DialogOpen);
  expect(typed).toEqual([]);
  expect(sleeps.length).toBeGreaterThan(0);
});
