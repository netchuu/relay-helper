import { expect, test } from "bun:test";
import type { RelayConfig } from "../src/config.ts";
import { Broker } from "../src/daemon/broker.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { type HookEnvelope, HookHandler } from "../src/daemon/hooks.ts";
import type { KeyOps } from "../src/daemon/inject.ts";
import { Registry } from "../src/daemon/registry.ts";
import { createRpc, type RpcDeps } from "../src/daemon/rpc.ts";

// `session.key` is what `relay key` calls: any key of the terminal, from the Mac only.
async function setup() {
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  const broker = new Broker(db, events, () => {});
  const config = { previewChars: 600 } as RelayConfig;
  const presence = { noteLocalActivity: () => {}, get: () => ({ present: false }) } as never;
  const hooks = new HookHandler({ db, events, registry, broker, presence, config });
  await hooks.handle(
    {
      payload: { hook_event_name: "SessionStart", session_id: "s1", cwd: "/tmp" },
      env: { tmux: "/tmp/tmux.sock,1,0", tmuxPane: "%1", claudePid: 4242 },
    } as HookEnvelope,
    new AbortController().signal,
  );
  const pressed: string[] = [];
  const keyOps: KeyOps = {
    pty: async () => ({ ok: false, reason: "not_foreground" }),
    tmux: async () => void pressed.push("escape"),
    tmuxPaneTty: async () => "/dev/ttys010",
    routes: () => [],
    ttyOf: async () => "/dev/ttys010",
    inFront: async () => true,
    app: async () => false,
    anyKey: {
      pty: async () => ({ ok: false, reason: "not_foreground" }),
      tmux: async (_s, _p, key) => void pressed.push(key),
      app: async () => false,
    },
  };
  const rpc = createRpc({ db, events, registry, broker, presence, config, keyOps } as unknown as RpcDeps);
  return { rpc, pressed };
}

test("a key from the Mac is pressed in the session's tmux pane", async () => {
  const { rpc, pressed } = await setup();
  const out = await rpc("session.key", { sessionId: "s1", key: "shiftTab" }, "cli");
  expect(out).toEqual({ result: { via: "tmux" } });
  expect(pressed).toEqual(["shiftTab"]);
});

test("Esc takes the same route as the phone's Stop", async () => {
  const { rpc, pressed } = await setup();
  await rpc("session.key", { sessionId: "s1", key: "escape" }, "cli");
  expect(pressed).toEqual(["escape"]);
});

test("a phone may not press keys", async () => {
  const { rpc, pressed } = await setup();
  const out = await rpc("session.key", { sessionId: "s1", key: "enter" }, "device:d1");
  expect(out).toMatchObject({ error: { code: "unauthorized" } });
  expect(pressed).toEqual([]);
});

test("an unknown key or session is refused", async () => {
  const { rpc, pressed } = await setup();
  expect(await rpc("session.key", { sessionId: "s1", key: "f13" }, "cli")).toMatchObject({
    error: { code: "bad_request" },
  });
  expect(await rpc("session.key", { sessionId: "nope", key: "enter" }, "cli")).toMatchObject({
    error: { code: "not_found" },
  });
  expect(pressed).toEqual([]);
});
