import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SendResult } from "../../protocol/index.ts";
import type { RelayConfig } from "../src/config.ts";
import { Broker } from "../src/daemon/broker.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { HeldReplies } from "../src/daemon/held.ts";
import type { PresenceMonitor } from "../src/daemon/presence.ts";
import { type HookEnv, Registry } from "../src/daemon/registry.ts";
import { createRpc, type RpcDeps } from "../src/daemon/rpc.ts";
import { SentMessages } from "../src/daemon/sentMessages.ts";
import { TurnStopper } from "../src/daemon/stop.ts";
import { platform } from "../src/platform/index.ts";

// The phone sends a message again after its link dropped, its reply was lost or the Mac slept: it is typed once.

const dirs: string[] = [];
const servers: Server[] = [];
const read = platform.presence.read;
afterEach(() => {
  platform.presence.read = read;
  for (const s of servers.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

let counter = 0;

async function setup() {
  const sid = `redeliver-${++counter}`;
  platform.presence.read = async () => ({ idleSeconds: 60, locked: false, source: "test" });
  const dir = mkdtempSync(join(tmpdir(), "relay-redeliver-"));
  dirs.push(dir);
  const path = join(dir, "i.sock");
  const inbox: string[] = [];
  const server = createServer((s) =>
    s.on("data", (d) => {
      for (const line of d.toString().split("\n")) {
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.type === "user") inbox.push(msg.message.content);
      }
    }),
  );
  servers.push(server);
  await new Promise<void>((r) => server.listen(path, r));

  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  const held = new HeldReplies({ events, registry, timing: { waitMs: 20, expireMs: 200 } });
  const broker = new Broker(db, events);
  const config = { previewChars: 600, preferTyping: false } as RelayConfig;
  const presence = { noteLocalActivity: () => {} } as unknown as PresenceMonitor;
  const stopper = new TurnStopper({
    db,
    events,
    registry,
    broker,
    config,
    held,
    keys: {
      pty: async () => ({ ok: false, reason: "bad_request" }),
      tmux: async () => {},
      routes: () => [],
      app: async () => false,
      ttyOf: async () => null,
    } as never,
    inbox: async () => {},
    timing: { markerMs: 20, inboxMs: 50, pollMs: 10 },
    transcriptPath: () => null,
  });
  const env: HookEnv = { socket: path, token: "tok", claudePid: 4242, termProgram: "vscode" };
  registry.touch(sid, { cwd: dir, env });
  // A helper process: its own sent-messages record and rpc over the same database.
  const boot = () => {
    const sent = new SentMessages(undefined, undefined, undefined, db);
    return createRpc({
      db,
      sent,
      events,
      registry,
      broker,
      presence,
      config,
      stopper,
      held,
    } as unknown as RpcDeps);
  };
  const send = async (rpc: ReturnType<typeof boot>, text: string, sendId: string) => {
    const out = (await rpc("session.send", { sessionId: sid, text, sendId, cmdId: sendId }, "phone")) as {
      result?: unknown;
      error?: { code: string };
    };
    return out.result ? SendResult.parse(out.result) : out.error;
  };
  return { boot, send, inbox, db };
}

describe("a message the phone sends again", () => {
  test("after a lost reply it is typed once, and the repeat says so", async () => {
    const t = await setup();
    const rpc = t.boot();
    await t.send(rpc, "Ship it", "m1");
    const again = await t.send(rpc, "Ship it", "m1");
    expect(again).toMatchObject({ repeat: true });
    expect(t.inbox).toHaveLength(1);
  });

  test("after the helper restarted it is still typed once", async () => {
    const t = await setup();
    await t.send(t.boot(), "Ship it", "m1");
    const again = await t.send(t.boot(), "Ship it", "m1");
    expect(again).toMatchObject({ repeat: true });
    expect(t.inbox).toHaveLength(1);
  });

  test("a restart in the middle of a send never types it a second time", async () => {
    const t = await setup();
    t.db
      .query(
        "INSERT INTO commands (cmd_id, method, state, outcome_json, at) VALUES ('m1', 'session.send', 'started', NULL, ?)",
      )
      .run(Date.now());
    const again = await t.send(t.boot(), "Ship it", "m1");
    expect(again).toMatchObject({ code: "conflict" });
    expect(t.inbox).toHaveLength(0);
  });

  test("messages waiting for the Mac go in once each, in the order they were sent", async () => {
    const t = await setup();
    const first = t.boot();
    await t.send(first, "One", "m1");
    // The phone lists all its waiting messages again after the reconnect.
    const again = t.boot();
    for (const [text, id] of [
      ["One", "m1"],
      ["Two", "m2"],
      ["Three", "m3"],
    ] as const)
      await t.send(again, text, id);
    expect(t.inbox.map((l) => l.split("\n").pop())).toEqual(["One", "Two", "Three"]);
  });
});
