import { afterEach, beforeEach, expect, test } from "bun:test";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { DeliveryError, deliver, type TypeOps } from "../src/daemon/inject.ts";
import { type HookEnv, Registry, type SessionRecord } from "../src/daemon/registry.ts";

const RULE = "─".repeat(100);
const ENV: HookEnv = { pty: "/tmp/pty.sock", ptyToken: "tok", claudePid: 4242 };
const screen = ["⏺ Done.", RULE, "❯ ", RULE].join("\n");

let lines: Record<string, unknown>[] = [];
const realWrite = process.stderr.write.bind(process.stderr);
beforeEach(() => {
  lines = [];
  process.stderr.write = ((chunk: string) => {
    try {
      lines.push(JSON.parse(chunk));
    } catch {}
    return true;
  }) as typeof process.stderr.write;
});
afterEach(() => {
  process.stderr.write = realWrite;
});

function session(env: HookEnv): SessionRecord {
  const registry = new Registry(openDb(":memory:"), new EventLog(openDb(":memory:")));
  registry.touch("s1", { cwd: "/Users/me/Projects/web-shop", env });
  return registry.get("s1") as SessionRecord;
}

const ops = {
  pty: async () => ({ ok: true }),
  ptyScreen: async () => screen,
  enterPty: async () => ({ ok: true }),
  routes: () => [],
  ttyOf: async () => "/dev/ttys004",
  inFront: async () => true,
  sleep: async () => {},
} as unknown as TypeOps;

const sends = () => lines.filter((l) => l.msg === "send");

test("a typed message that no prompt hook confirms logs its route and the reason", async () => {
  const res = await deliver(
    session(ENV),
    "hello",
    { userTypingNow: false, preferTyping: true, submitted: () => false },
    ops,
  );
  expect(res).toEqual({ via: "pty" });
  expect(sends()).toHaveLength(1);
  expect(sends()[0]).toMatchObject({
    sessionId: "s1",
    route: "pty",
    outcome: "typed, no prompt hook yet",
    reason: "no prompt hook after the wait; prompt text gone",
  });
});

test("a send that throws logs its session and reason", async () => {
  const bare = { ...ops, pty: async () => ({ ok: false }) } as unknown as TypeOps;
  await expect(
    deliver(
      session({ claudePid: 1 }),
      "hello",
      { userTypingNow: false, preferTyping: true, terminalOnly: true },
      bare,
    ),
  ).rejects.toBeInstanceOf(DeliveryError);
  expect(sends()[0]).toMatchObject({ sessionId: "s1", outcome: "DeliveryError" });
});
