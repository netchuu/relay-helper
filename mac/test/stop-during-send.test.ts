import { expect, test } from "bun:test";
import type { RelayConfig } from "../src/config.ts";
import { Broker } from "../src/daemon/broker.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { type HookEnvelope, HookHandler } from "../src/daemon/hooks.ts";
import type { PresenceMonitor } from "../src/daemon/presence.ts";
import { Registry } from "../src/daemon/registry.ts";
import { createRpc, type RpcDeps } from "../src/daemon/rpc.ts";
import { SentMessages } from "../src/daemon/sentMessages.ts";
import { fakeTerminals } from "./support/terminals.ts";

// A Stop tapped while the message is still being typed must wait for the turn that message opens.
test("session.interrupt during a slow send runs once the turn has opened", async () => {
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  const broker = new Broker(db, events);
  const config = { previewChars: 600, preferTyping: true } as RelayConfig;
  const presence = { noteLocalActivity: () => {} } as unknown as PresenceMonitor;
  const ledger = new SentMessages(undefined, undefined, undefined, db);
  const hooks = new HookHandler({ db, events, registry, broker, presence, config, sent: ledger });
  const hook = (event: string, fields: Record<string, unknown> = {}) =>
    hooks.handle(
      {
        payload: { hook_event_name: event, session_id: "s1", cwd: "/tmp", ...fields },
        env: { claudePid: 4242, tmux: "/tmp/tmux-501/default,1,0", tmuxPane: "%3" },
      } as HookEnvelope,
      new AbortController().signal,
    );
  await hook("SessionStart");

  let statusAtStop: string | undefined;
  const stopper = {
    forgetStop: () => {},
    interrupt: async () => {
      statusAtStop = registry.get("s1")?.status;
      return { via: "tmux" };
    },
  };
  // Typing takes 150 ms; the prompt hook comes 100 ms after it.
  const terminals = fakeTerminals(true);
  terminals.ops.sleep = (ms) => Bun.sleep(ms);
  terminals.ops.tmux = async () => {
    await Bun.sleep(150);
    setTimeout(() => void hook("UserPromptSubmit", { prompt: "hello" }), 100);
  };
  const rpc = createRpc({
    db,
    sent: ledger,
    events,
    registry,
    broker,
    presence,
    config,
    stopper,
    typeOps: terminals.ops,
    stopSendWaitMs: { typing: 2000, turn: 2000 },
  } as unknown as RpcDeps);

  const sent = rpc("session.send", { sessionId: "s1", text: "hello" }, "phone");
  await Bun.sleep(20);
  const started = Date.now();
  await rpc("session.interrupt", { sessionId: "s1" }, "phone");
  await sent;
  expect(statusAtStop).toBe("working");
  expect(Date.now() - started).toBeLessThan(1000);
});
