import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MakeBackgroundResult, RpcSchemas, Session } from "../../protocol/index.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import type { TypeOps } from "../src/daemon/inject.ts";
import { publicSession, Registry } from "../src/daemon/registry.ts";
import { createRpc, type RpcDeps } from "../src/daemon/rpc.ts";

// `session.makeBackground` types /background into a limited route's terminal so Claude Code continues the session in
// the background, where the helper attaches to it.

const EMPTY_PROMPT = ["─".repeat(80), "❯ ", "─".repeat(80)].join("\n");

function helper(env: Record<string, unknown>) {
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  registry.touch("s1", { cwd: "/tmp/web", env: env as never });
  const typed: string[] = [];
  const ops: TypeOps = {
    pty: async () => ({ ok: true }),
    tmuxScreen: async () => EMPTY_PROMPT,
    tmux: async (_s, _p, text) => void typed.push(text),
    routes: () => [],
    ttyOf: async () => "/dev/ttys004",
    peek: async () => null,
    inFront: async () => true,
    type: async () => true,
  };
  const rpc = createRpc({
    db,
    events,
    registry,
    broker: { hasOpen: () => false },
    config: { preferTyping: true },
    typeOps: ops,
  } as unknown as RpcDeps);
  return { rpc, typed, registry, db };
}

const tmuxEnv = { tmux: "/tmp/tmux-1/default,1,0", tmuxPane: "%3", claudePid: 4242 };

test("a tmux session says the action is there, and typing it sends /background", async () => {
  const { rpc, typed, registry } = helper(tmuxEnv);
  const shown = publicSession(registry.get("s1") as never);
  expect(shown.channel).toEqual({ kind: "tmux", limited: true, canBackground: true });
  const out = await rpc("session.makeBackground", { sessionId: "s1" }, "device:d1");
  expect(MakeBackgroundResult.parse((out as { result: unknown }).result).via).toBe("tmux");
  expect(typed).toEqual(["/background"]);
});

test("once the session runs in the background its route is the attach, not the pane", async () => {
  const { rpc, registry, db } = helper(tmuxEnv);
  // What the process list reports after /background: the same session id, now a background row with a process.
  registry.touch("s1", { cwd: "/tmp/web", env: { claudePid: 5150 } as never }, false);
  db.query("UPDATE sessions SET kind = 'background' WHERE id = 's1'").run();
  expect(publicSession(registry.get("s1") as never).channel).toEqual({ kind: "attach" });
  expect(await rpc("session.makeBackground", { sessionId: "s1" }, "device:d1")).toMatchObject({
    error: { code: "conflict" },
  });
});

test("an inbox route has no action and a call is refused", async () => {
  const { rpc, typed, registry } = helper({ socket: "/tmp/cc/1.sock", socketToken: "t", claudePid: 1 });
  expect(publicSession(registry.get("s1") as never).channel).toEqual({ kind: "inbox", limited: true });
  const out = await rpc("session.makeBackground", { sessionId: "s1" }, "device:d1");
  expect(out).toMatchObject({ error: { code: "conflict" } });
  expect(typed).toEqual([]);
});

test("an owned route is refused too", async () => {
  const { rpc, typed } = helper({ pty: "/h/pty/w-1a2b3c4d.sock", ptyToken: "x", claudePid: 12 });
  const out = await rpc("session.makeBackground", { sessionId: "s1" }, "device:d1");
  expect(out).toMatchObject({ error: { code: "conflict" } });
  expect(typed).toEqual([]);
});

test("a session at work is refused, nothing typed", async () => {
  const { rpc, typed, registry } = helper(tmuxEnv);
  registry.setStatus("s1", "working");
  expect(await rpc("session.makeBackground", { sessionId: "s1" }, "device:d1")).toMatchObject({
    error: { code: "conflict" },
  });
  expect(typed).toEqual([]);
});

test("an unknown session is not found", async () => {
  const { rpc } = helper(tmuxEnv);
  expect(await rpc("session.makeBackground", { sessionId: "nope" }, "device:d1")).toMatchObject({
    error: { code: "not_found" },
  });
});

test("the fixtures parse", () => {
  const f = JSON.parse(readFileSync(join(import.meta.dir, "../../protocol/fixtures/ledger.json"), "utf8"));
  expect(Session.parse(f.sessionChannelLimited).channel?.canBackground).toBe(true);
  expect(RpcSchemas["session.makeBackground"].parse(f.makeBackgroundParams).sessionId).toBeString();
});

test("two calls at once type /background once", async () => {
  const { rpc, typed } = helper(tmuxEnv);
  const [a, b] = await Promise.all([
    rpc("session.makeBackground", { sessionId: "s1" }, "device:d1"),
    rpc("session.makeBackground", { sessionId: "s1" }, "device:d1"),
  ]);
  expect(a).toMatchObject({ result: { via: "tmux" } });
  expect(b).toMatchObject({ result: { via: "tmux" } });
  expect(typed).toEqual(["/background"]);
});

test("a call after a success, before the row reads as background, types nothing", async () => {
  const { rpc, typed } = helper(tmuxEnv);
  await rpc("session.makeBackground", { sessionId: "s1" }, "device:d1");
  await rpc("session.makeBackground", { sessionId: "s1" }, "device:d1");
  expect(typed).toEqual(["/background"]);
});
