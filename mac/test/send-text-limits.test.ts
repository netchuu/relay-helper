import { afterEach, beforeEach, expect, test } from "bun:test";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { DeliveryError, type TypeOps } from "../src/daemon/inject.ts";
import { Registry } from "../src/daemon/registry.ts";
import { ReplyQueue } from "../src/daemon/replyQueue.ts";
import { createRpc, type RpcDeps } from "../src/daemon/rpc.ts";
import { platform } from "../src/platform/index.ts";
import type { TabView } from "../src/platform/types.ts";

// What a phone message may contain: too long is refused in words, control characters never reach the terminal.

const EMPTY_PROMPT = ["─".repeat(80), "❯ ", "─".repeat(80)].join("\n");

/** An iTerm2 tab that records what's typed into it; `fail` makes typing fail, `tab` is what the peek sees. */
function terminal() {
  const state = { fail: false, tab: { front: false, screen: EMPTY_PROMPT } as TabView | null };
  const typed: string[] = [];
  const ops: TypeOps = {
    pty: async () => ({ ok: true }),
    tmuxScreen: async () => null,
    tmux: async (_s, _p, text) => void typed.push(`tmux:${text}`),
    routes: () => ["iterm"],
    ttyOf: async () => "/dev/ttys004",
    peek: async () => state.tab,
    inFront: async () => true,
    type: async (route, _tty, text) => {
      if (state.fail) throw new DeliveryError("terminal unreachable: test");
      typed.push(`${route}:${text}`);
      return true;
    },
  };
  return { ops, typed, state };
}

function helper(extra: Partial<RpcDeps> = {}) {
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  registry.touch("s1", {
    cwd: "/Users/me/Projects/web-shop",
    env: { termProgram: "iTerm.app", claudePid: 4242 },
  });
  registry.touch("s2", { cwd: "/Users/me/Projects/api", env: { termProgram: "iTerm.app", claudePid: 4343 } });
  const queue = new ReplyQueue(db, events, registry);
  const t = terminal();
  const rpc = createRpc({
    db,
    events,
    registry,
    replies: queue,
    broker: { hasOpen: () => false },
    config: { preferTyping: true },
    typeOps: t.ops,
    ...extra,
  } as unknown as RpcDeps);
  return { rpc, t, queue, db, registry };
}
const send = (text: string, sessionId = "s1") => ({ sessionId, text });

const read = platform.presence.read;
beforeEach(() => {
  platform.presence.read = async () => ({ idleSeconds: 60, locked: false, source: "test" });
});
afterEach(() => {
  platform.presence.read = read;
});

test("a message of 200,000 characters is refused with a sentence and nothing is typed", async () => {
  const { rpc, t } = helper();
  const out = (await rpc("session.send", send("x".repeat(200_000)), "phone")) as {
    error: { code: string; message: string };
  };
  expect(out.error.code).toBe("bad_request");
  expect(out.error.message).toContain("20000");
  expect(t.typed).toEqual([]);
});

test("a message of exactly 20,000 characters is typed whole", async () => {
  const { rpc, t } = helper();
  expect(await rpc("session.send", send("y".repeat(20_000)), "phone")).toEqual({ result: { via: "iterm" } });
  expect(t.typed[0]?.length).toBe("iterm:".length + 20_000);
});

test("NUL and Escape never reach the terminal; a carriage return becomes a line break", async () => {
  const { rpc, t } = helper();
  await rpc("session.send", send("a\u0000b"), "phone");
  await rpc("session.send", send("a\u001b[31mred"), "phone");
  await rpc("session.send", send("one\rtwo"), "phone");
  for (const bad of ["\u0000", "\u001b", "\r"]) expect(t.typed.join("")).not.toContain(bad);
  expect(t.typed[2]).toBe("iterm:one\ntwo");
});

test("emoji, a ZWJ family and right-to-left text are typed exactly as written", async () => {
  const { rpc, t } = helper();
  const text = "ok 👨‍👩‍👧 שלום 🇩🇪";
  await rpc("session.send", send(text), "phone");
  expect(t.typed).toEqual([`iterm:${text}`]);
});

test("300 sessions list in full, and a message goes only to the one named", async () => {
  const { rpc, t, registry } = helper();
  for (let i = 0; i < 300; i++)
    registry.touch(`m${i}`, {
      cwd: `/Users/me/p${i}`,
      env: { termProgram: "iTerm.app", claudePid: 5000 + i },
    });
  const list = (await rpc("sessions.list", {}, "phone")) as { result: { id: string }[] };
  expect(list.result.length).toBe(302);
  await rpc("session.send", send("hi", "m150"), "phone");
  expect(t.typed).toEqual(["iterm:hi"]);
});
