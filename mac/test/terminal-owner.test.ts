import { expect, test } from "bun:test";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { Registry } from "../src/daemon/registry.ts";

const SOCK = "/tmp/h-1a2b3c4d.sock";
const env = (claudePid: number) => ({ pty: SOCK, ptyToken: "t", claudePid });

function setup() {
  const db = openDb(":memory:");
  return new Registry(db, new EventLog(db));
}

test("a Claude Code started inside the terminal's chat doesn't take the terminal", () => {
  const registry = setup();
  registry.touch("parent", { env: env(process.pid) });
  registry.touch("child", { env: env(process.pid + 100000) });
  expect(registry.get("parent")).toMatchObject({ ptySocket: SOCK, canReceive: true });
  expect(registry.get("child")?.ptySocket).toBeNull();
  expect(registry.get("child")?.canReceive).toBe(false);
});

test("a /clear or /resume in the terminal's own process takes it from the old chat", () => {
  const registry = setup();
  registry.touch("old", { env: env(process.pid) });
  registry.touch("new", { env: env(process.pid) });
  expect(registry.get("old")?.ptySocket).toBeNull();
  expect(registry.get("new")?.ptySocket).toBe(SOCK);
});

test("a new process takes the terminal from a chat whose process is dead", () => {
  const registry = setup();
  registry.touch("old", { env: env(2147483000) });
  registry.touch("new", { env: env(process.pid) });
  expect(registry.get("old")?.ptySocket).toBeNull();
  expect(registry.get("new")?.ptySocket).toBe(SOCK);
});
