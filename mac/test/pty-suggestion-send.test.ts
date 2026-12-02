import { beforeEach, describe, expect, test } from "bun:test";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { clearDraftKept, type DeliverOptions, deliver, type TypeOps } from "../src/daemon/inject.ts";
import { type HookEnv, Registry, type SessionRecord } from "../src/daemon/registry.ts";

const RULE = "─".repeat(100);
const dim = (s: string) => `\u001b[2m${s}\u001b[22m`;
const screenOf = (prompt: string) =>
  ["⏺ Done.", RULE, `❯ ${prompt}`, RULE, "  ⏵⏵ bypass permissions on (shift+tab to cycle)"].join("\n");
const ENV: HookEnv = { pty: "/tmp/pty.sock", ptyToken: "tok", claudePid: 4242 };
const opts: DeliverOptions = { userTypingNow: false, preferTyping: true };

function setup(screen: string) {
  const registry = new Registry(openDb(":memory:"), new EventLog(openDb(":memory:")));
  registry.touch("s1", { cwd: "/Users/me/Projects/web-shop", env: ENV });
  const log: string[] = [];
  const ops = {
    pty: async (_s: string, _t: string, _p: number, text: string) => {
      log.push(`type:${text}`);
      return { ok: true };
    },
    ptyScreen: async () => screen,
    enterPty: async () => {
      log.push("enter");
      return { ok: true };
    },
    routes: () => [],
    ttyOf: async () => "/dev/ttys004",
    inFront: async () => true,
    sleep: async () => {},
  } as unknown as TypeOps;
  return { session: () => registry.get("s1") as SessionRecord, ops, log };
}

beforeEach(() => clearDraftKept("s1"));

describe("a message equal to Claude Code's grey suggestion (the chip's text)", () => {
  test("is typed, not just confirmed with Enter", async () => {
    const s = setup(screenOf(dim("yes commit and push")));
    expect(await deliver(s.session(), "yes commit and push", opts, s.ops)).toEqual({ via: "pty" });
    expect(s.log).toEqual(["type:yes commit and push"]);
  });

  test("a reply right after it, on an empty prompt, is typed", async () => {
    const s = setup(screenOf(""));
    await deliver(s.session(), "yes", opts, s.ops);
    expect(s.log).toEqual(["type:yes"]);
  });

  test("an unsent copy typed in the prompt still gets only Enter", async () => {
    const s = setup(screenOf("yes commit and push"));
    await deliver(s.session(), "yes commit and push", opts, s.ops);
    expect(s.log).toEqual(["enter"]);
  });
});
