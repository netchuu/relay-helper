import { describe, expect, test } from "bun:test";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import type { TypeOps } from "../src/daemon/inject.ts";
import { type HookEnv, Registry } from "../src/daemon/registry.ts";
import { ReplyQueue } from "../src/daemon/replyQueue.ts";
import { createRpc, type RpcDeps } from "../src/daemon/rpc.ts";
import type { TypingRoute } from "../src/platform/types.ts";

// A message the phone sends again around `claude --continue` in the same pane is typed once.

const RULE = "─".repeat(100);
const TMUX: HookEnv = { tmux: "/tmp/tmux-501/default,1,0", tmuxPane: "%3", claudePid: 4242 };

function rig() {
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  registry.touch("s1", { cwd: "/Users/me/Projects/web-shop", env: TMUX });
  const typed: string[] = [];
  const ops: TypeOps = {
    pty: async () => ({ ok: true }),
    tmuxScreen: async () => ["⏺ Done.", RULE, "❯ ", RULE, "  ⏵⏵ bypass permissions on"].join("\n"),
    tmux: async (_s, _p, text) => void typed.push(text),
    tmuxKey: async () => {},
    routes: () => [] as TypingRoute[],
    ttyOf: async () => "/dev/ttys004",
    peek: async () => null,
    type: async () => false,
    inFront: async () => true,
    sleep: async () => {},
  };
  const rpc = createRpc({
    db,
    events,
    registry,
    replies: new ReplyQueue(db, events, registry),
    broker: { hasOpen: () => false },
    config: { preferTyping: true },
    typeOps: ops,
  } as unknown as RpcDeps);
  return { registry, rpc, typed };
}

const send = { sessionId: "s1", text: "What colour is the picture?", sendId: "m1", cmdId: "m1" };

/** `/exit`, then `claude --continue` in the same pane: the same session id, a new process, the same tmux pane. */
function resume(registry: Registry): void {
  registry.setStatus("s1", "ended", { endReason: "closed" });
  registry.touch("s1", { cwd: "/Users/me/Projects/web-shop", env: { ...TMUX, claudePid: 5151 } });
  registry.setStatus("s1", "idle");
}

describe("a message sent again across a resume", () => {
  test("every retry, before and after the new process starts, gets the first answer and types nothing", async () => {
    const r = rig();
    expect(await r.rpc("session.send", send, "phone")).toEqual({ result: { via: "tmux" } });
    r.registry.setStatus("s1", "ended", { endReason: "closed" });
    expect(await r.rpc("session.send", send, "phone")).toEqual({ result: { via: "tmux", repeat: true } });
    resume(r.registry);
    expect(await r.rpc("session.send", send, "phone")).toEqual({ result: { via: "tmux", repeat: true } });
    const again = await r.rpc("session.resume", { sessionId: "s1", text: send.text, sendId: "m1" }, "phone");
    expect(again).toEqual({ result: { via: "headless" } });
    expect(r.typed).toEqual([send.text]);
  });

  test("a different message after the resume is typed", async () => {
    const r = rig();
    await r.rpc("session.send", send, "phone");
    resume(r.registry);
    await r.rpc("session.send", { ...send, text: "And the shape?", sendId: "m2", cmdId: "m2" }, "phone");
    expect(r.typed).toEqual([send.text, "And the shape?"]);
  });
});
