import { expect, test } from "bun:test";
import type { RelayConfig } from "../src/config.ts";
import { Broker } from "../src/daemon/broker.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import type { KeyOps } from "../src/daemon/inject.ts";
import { Registry } from "../src/daemon/registry.ts";
import { TurnStopper } from "../src/daemon/stop.ts";

function setup() {
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  const pressed: string[] = [];
  const keys: KeyOps = {
    pty: async (socket) => {
      pressed.push(socket);
      return { ok: true };
    },
    tmux: async () => {},
    ptyScreen: async () => null,
    routes: () => [],
    ttyOf: async () => "/dev/ttys010",
    inFront: async () => true,
    app: async () => false,
  };
  const stopper = new TurnStopper({
    db,
    events,
    registry,
    broker: new Broker(db, events, () => {}),
    config: { previewChars: 600 } as RelayConfig,
    keys,
    timing: { markerMs: 20, inboxMs: 20, pollMs: 5, repeatMs: 2000 },
    transcriptPath: () => null,
  });
  const start = (id: string, socket: string, pid: number) => {
    registry.touch(id, { cwd: "/w", env: { pty: socket, ptyToken: `tok-${id}`, claudePid: pid } });
    registry.setStatus(id, "working");
  };
  return { registry, stopper, pressed, start };
}

test("Stop in one working Relay terminal presses Esc in that terminal only", async () => {
  const { stopper, pressed, start } = setup();
  start("a", "/tmp/h-a.sock", 11);
  start("b", "/tmp/h-b.sock", 22);
  await stopper.interrupt("a", "device:x");
  expect(pressed).toEqual(["/tmp/h-a.sock"]);
  await stopper.interrupt("b", "device:x");
  expect(pressed).toEqual(["/tmp/h-a.sock", "/tmp/h-b.sock"]);
});

test("a chat that still names a terminal another chat now runs in loses it", async () => {
  const { registry, stopper, pressed, start } = setup();
  start("old", "/tmp/h-1.sock", 11);
  start("new", "/tmp/h-1.sock", 11);
  expect(registry.get("old")?.ptySocket).toBeNull();
  expect(registry.get("new")?.ptySocket).toBe("/tmp/h-1.sock");
  await stopper.interrupt("old", "device:x").catch(() => {});
  expect(pressed).toEqual([]);
  await stopper.interrupt("new", "device:x");
  expect(pressed).toEqual(["/tmp/h-1.sock"]);
});

test("Stop in a nested chat presses nothing in its parent's terminal", async () => {
  const { stopper, pressed, start } = setup();
  start("parent", "/tmp/h-1.sock", process.pid);
  start("child", "/tmp/h-1.sock", process.ppid);
  await stopper.interrupt("child", "device:x").catch(() => {});
  expect(pressed).toEqual([]);
});
