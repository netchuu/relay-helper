import { expect, test } from "bun:test";
import type { RelayEvent } from "../../protocol/index.ts";
import type { RelayConfig } from "../src/config.ts";
import { Broker } from "../src/daemon/broker.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { HookHandler } from "../src/daemon/hooks.ts";
import { SessionLedger } from "../src/daemon/ledger.ts";
import type { PresenceMonitor } from "../src/daemon/presence.ts";
import { Registry } from "../src/daemon/registry.ts";
import type { SuggestionWatcher } from "../src/daemon/suggestion.ts";

// With a ledger deciding the status, idle must not reach phones before the Stop is processed.

function setup() {
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  const ledger = new SessionLedger();
  registry.useLedger(ledger);
  let release = () => {};
  let slow = false;
  let delayMs = 0;
  const suggestions = {
    clear() {},
    duringTurn() {},
    turnEnded() {},
    beforeStop: () =>
      delayMs ? Bun.sleep(delayMs) : slow ? new Promise<void>((r) => (release = r)) : Promise.resolve(),
  } as unknown as SuggestionWatcher;
  const hooks = new HookHandler({
    db,
    events,
    registry,
    broker: new Broker(db, events),
    presence: { noteLocalActivity() {} } as unknown as PresenceMonitor,
    config: { previewChars: 600 } as RelayConfig,
    ledger,
    suggestions,
  });
  const seen: RelayEvent[] = [];
  events.subscribe((e) => seen.push(e));
  const hook = (event: string, fields: Record<string, unknown> = {}) =>
    hooks.handle(
      { payload: { hook_event_name: event, session_id: "s1", cwd: "/tmp", ...fields }, env: {} },
      new AbortController().signal,
    );
  return {
    registry,
    seen,
    hook,
    holdStop: () => {
      slow = true;
    },
    finish: () => release(),
    delayStops: (ms: number) => {
      delayMs = ms;
    },
  };
}

const idleUpserts = (seen: RelayEvent[]) =>
  seen.filter((e) => e.type === "session.upsert" && e.session.status === "idle");

async function stopping() {
  const t = setup();
  await t.hook("SessionStart");
  await t.hook("UserPromptSubmit", { prompt: "go" });
  t.seen.length = 0;
  t.holdStop();
  const stop = t.hook("Stop", { last_assistant_message: "Done." });
  await Bun.sleep(20);
  return { ...t, stop };
}

test("no idle reaches phones while the Stop is still being processed", async () => {
  const t = await stopping();
  expect(idleUpserts(t.seen)).toHaveLength(0);
  t.finish();
  await t.stop;
  expect(idleUpserts(t.seen).length).toBeGreaterThan(0);
});

test("a ledger follow during the Stop keeps the chat working", async () => {
  const t = await stopping();
  t.registry.followLedger(["s1"]);
  expect(t.registry.get("s1")?.status).toBe("working");
  t.finish();
  await t.stop;
  expect(t.registry.get("s1")?.status).toBe("idle");
});

test("idle follows turn.done, never precedes it", async () => {
  const t = await stopping();
  t.finish();
  await t.stop;
  const at = (f: (e: RelayEvent) => boolean) => t.seen.findIndex(f);
  const done = at((e) => e.type === "turn.done");
  expect(done).toBeGreaterThan(-1);
  expect(at((e) => e.type === "session.upsert" && e.session.status === "idle")).toBeGreaterThan(done);
});

test("a Stop handled late does not reopen a turn a newer Stop ended", async () => {
  const t = setup();
  await t.hook("SessionStart");
  await t.hook("UserPromptSubmit", { prompt: "A", prompt_id: "pa" });
  await t.hook("UserPromptSubmit", { prompt: "B", prompt_id: "pb" });
  t.delayStops(100);
  const stopA = t.hook("Stop", { last_assistant_message: "A done.", prompt_id: "pa" });
  await Bun.sleep(50);
  const stopB = t.hook("Stop", { last_assistant_message: "B done.", prompt_id: "pb" });
  await Promise.all([stopA, stopB]);
  expect(t.registry.get("s1")?.status).toBe("idle");
  t.registry.followLedger(["s1"]);
  expect(t.registry.get("s1")?.status).toBe("idle");
});
