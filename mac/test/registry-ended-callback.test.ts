import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { Registry } from "../src/daemon/registry.ts";

test("the registry tells its listener when a session ends, not before", () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-reg-"));
  const db = openDb(join(dir, "relay.db"));
  const registry = new Registry(db, new EventLog(db));
  const ended: string[] = [];
  registry.onEnded = (id) => ended.push(id);
  registry.setStatus("s1", "idle");
  expect(ended).toEqual([]);
  registry.setStatus("s1", "ended", { endReason: "closed" });
  expect(ended).toEqual(["s1"]);
  db.close();
  rmSync(dir, { recursive: true, force: true });
});
