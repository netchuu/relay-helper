import { expect, test } from "bun:test";
import type { RelayEvent } from "../../protocol/index.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { alertFor } from "../src/daemon/notifier.ts";
import { Registry } from "../src/daemon/registry.ts";
import { ReplyQueue } from "../src/daemon/replyQueue.ts";

test("a dropped reply with a send id reports it as lost, not as a notice", async () => {
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  registry.touch("s1", { cwd: "/Users/me/Projects/web-shop" });
  const seen: RelayEvent[] = [];
  events.subscribe((e) => seen.push(e));
  const queue = new ReplyQueue(db, events, registry);
  queue.add("s1", "Ship it", Date.now(), "dialog", "send-1");
  registry.setStatus("s1", "ended");
  await queue.drain(async () => {});
  expect(seen.filter((e) => e.type === "session.notice")).toEqual([]);
  expect(seen.find((e) => e.type === "reply.outcome")).toMatchObject({
    sessionId: "s1",
    sendId: "send-1",
    outcome: "lost",
    text: "Your message to web-shop wasn't sent: the session ended before it could be typed in.",
  });
  expect(queue.list()).toEqual([]);
});

test("a lost outcome is pushed like an error notice, a blocked one is not", () => {
  const base = {
    seq: 1,
    ts: 1,
    type: "reply.outcome",
    sessionId: "s1",
    sendId: "a",
    text: "Your message to web wasn't sent: x.",
  } as const;
  const alert = alertFor({ ...base, outcome: "lost" } as RelayEvent, () => "web");
  expect(alert).toMatchObject({ title: "web", body: base.text, data: { sessionId: "s1" } });
  expect(alertFor({ ...base, outcome: "blocked" } as RelayEvent, () => "web")).toBeNull();
});
