import { describe, expect, test } from "bun:test";
import type { RelayEvent } from "../../protocol/index.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { SentMessages, type StateListener } from "../src/daemon/sentMessages.ts";
import { hostInfo } from "../src/platform/index.ts";

function ledger() {
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const seen: RelayEvent[] = [];
  events.subscribe((e) => seen.push(e));
  const listener: StateListener = (c) => events.emit({ type: "message.state", ...c });
  const store = () => new SentMessages(undefined, undefined, undefined, db, listener);
  const states = () =>
    seen.filter((e) => e.type === "message.state").map((e) => (e as { state: string }).state);
  return { db, seen, store, states };
}

describe("the message ledger", () => {
  test("a delivered message goes accepted then typed, and survives a restart", async () => {
    const l = ledger();
    const sent = l.store();
    const p = sent.track("s1", "m1", Promise.resolve({ via: "tmux" }));
    expect(l.states()).toEqual(["accepted"]);
    expect(sent.state("s1", "m1")).toEqual({ state: "accepted" });
    await p;
    await new Promise((r) => setTimeout(r, 0));
    expect(l.states()).toEqual(["accepted", "typed"]);
    const after = l.store();
    expect(after.state("s1", "m1")).toEqual({ state: "typed" });
    expect(await after.get("s1", "m1")).toEqual({ via: "tmux" });
  });

  test("a queued send, and one held at the Mac, have their own states", async () => {
    const l = ledger();
    const sent = l.store();
    await sent.track("s1", "q", Promise.resolve({ via: "queued", reason: "locked" }));
    await sent.track("s1", "h", Promise.resolve({ via: "socket", heldAtMac: true }));
    await new Promise((r) => setTimeout(r, 0));
    expect(sent.state("s1", "q")).toEqual({ state: "queued", reason: "locked" });
    expect(sent.state("s1", "h")).toEqual({ state: "held" });
  });

  test("a failed send is recorded as failed and sent again by its id", async () => {
    const l = ledger();
    const sent = l.store();
    await sent.track("s1", "bad", Promise.reject(new Error("terminal unreachable"))).catch(() => {});
    await new Promise((r) => setTimeout(r, 0));
    expect(sent.state("s1", "bad")).toEqual({ state: "failed", reason: "terminal unreachable" });
    expect(l.store().get("s1", "bad")).toBeUndefined();
    await sent.track("s1", "bad", Promise.resolve({ via: "tmux" }));
    await new Promise((r) => setTimeout(r, 0));
    expect(sent.state("s1", "bad")).toEqual({ state: "typed" });
  });

  test("a message that never finished before a restart is not taken as delivered", () => {
    const l = ledger();
    l.store().track("s1", "stuck", new Promise(() => {}));
    expect(l.store().get("s1", "stuck")).toBeUndefined();
  });

  test("later states keep the turn, and a forgotten message is failed with a reason", async () => {
    const l = ledger();
    const sent = l.store();
    await sent.track("s1", "m", Promise.resolve({ via: "tmux" }));
    await new Promise((r) => setTimeout(r, 0));
    expect(sent.setState("s1", "m", "started", { turnId: "t1" })).toBe(true);
    expect(sent.setState("s1", "m", "ended")).toBe(true);
    expect(sent.state("s1", "m")).toEqual({ state: "ended", turnId: "t1" });
    expect(sent.setState("s1", "none", "ended")).toBe(false);
    sent.forget("s1", "m", "not started");
    expect(sent.state("s1", "m")).toEqual({ state: "failed", turnId: "t1", reason: "not started" });
    expect(sent.get("s1", "m")).toBeUndefined();
  });

  test("every change is a message.state event with the session's rev", async () => {
    const l = ledger();
    await l.store().track("s1", "m", Promise.resolve({ via: "tmux" }));
    await new Promise((r) => setTimeout(r, 0));
    const events = l.seen.filter((e) => e.type === "message.state");
    expect(events.map((e) => e.rev)).toEqual([1, 2]);
    expect(events.every((e) => (e as { sendId: string }).sendId === "m")).toBe(true);
  });

  test("the helper says it has the ledger", async () => {
    expect((await hostInfo()).capabilities).toContain("ledger");
  });
});
