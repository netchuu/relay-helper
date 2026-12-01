import { describe, expect, test } from "bun:test";
import { RelayEvent, ResumeResult } from "../../protocol/index.ts";
import { COMMAND_TTL_MS } from "../src/daemon/commands.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { Registry } from "../src/daemon/registry.ts";
import { createRpc, type RpcDeps, type RpcOutcome } from "../src/daemon/rpc.ts";

// presence.set stands for any command with a cmdId: its mode setter counts how often the command really ran.
function setup(setMode: (mode: string) => unknown) {
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  const calls: string[] = [];
  const presence = {
    get: () => ({ mode: "auto", present: false, idleSeconds: 0, locked: false }),
    setMode: (mode: string) => {
      calls.push(mode);
      return setMode(mode);
    },
  };
  const broker = { listOpen: () => [] };
  const boot = () => createRpc({ db, events, registry, broker, presence } as unknown as RpcDeps);
  return { db, events, calls, boot };
}

const state = { mode: "away", present: false, idleSeconds: 0, locked: false };
const set = (
  rpc: ReturnType<typeof setup>["boot"] extends () => infer R ? R : never,
  cmdId?: string,
  mode = "away",
) => rpc("presence.set", { mode, ...(cmdId ? { cmdId } : {}) }, "device:d1");
const resume = (
  rpc: ReturnType<typeof setup>["boot"] extends () => infer R ? R : never,
  eventCursor: number,
  ids: string[],
) => rpc("resume", { eventCursor, pendingCmdIds: ids }, "device:d1") as Promise<{ result: ResumeResult }>;

describe("commands table", () => {
  test("a repeated cmdId returns the first result and runs once", async () => {
    const { boot, calls } = setup(() => state);
    const rpc = boot();
    const first = await set(rpc, "c1");
    const again = await set(rpc, "c1");
    expect(again).toEqual(first);
    expect(calls).toEqual(["away"]);
  });

  test("a repeat while the command is still running waits for it", async () => {
    let finish: (v: unknown) => void = () => {};
    const { boot, calls } = setup(() => new Promise((r) => (finish = r)));
    const rpc = boot();
    const a = set(rpc, "c1");
    const b = set(rpc, "c1");
    expect(((await resume(rpc, 1, ["c1"])).result.commands[0] as { state: string }).state).toBe("pending");
    finish(state);
    expect(await b).toEqual(await a);
    expect(calls).toHaveLength(1);
  });

  test("a helper stopped between started and done answers unknown and never runs it again", async () => {
    const { boot, calls, db } = setup(() => new Promise(() => {}));
    void set(boot(), "c1");
    expect(
      (db.query("SELECT state FROM commands WHERE cmd_id = 'c1'").get() as { state: string }).state,
    ).toBe("started");
    // The new helper process opens the same database.
    const restarted = boot();
    const again = (await set(restarted, "c1")) as RpcOutcome;
    expect("error" in again && again.error.code).toBe("conflict");
    expect(calls).toHaveLength(1);
    const status = (await resume(restarted, 1, ["c1", "never-seen"])).result.commands;
    expect(status.map((c) => c.state)).toEqual(["unknown", "unknown"]);
  });

  test("a finished command keeps its result across a restart for seven days", async () => {
    const { boot, calls, db } = setup(() => state);
    const first = await set(boot(), "c1");
    expect(await set(boot(), "c1")).toEqual(first);
    const done = (await resume(boot(), 1, ["c1"])).result.commands[0];
    expect(done).toEqual({ cmdId: "c1", state: "done", result: state });
    db.query("UPDATE commands SET at = ? WHERE cmd_id = 'c1'").run(Date.now() - COMMAND_TTL_MS - 1000);
    await set(boot(), "c1");
    expect(calls).toHaveLength(2);
  });

  test("a failed command runs again on a repeat", async () => {
    let n = 0;
    const { boot, calls } = setup(() => {
      if (++n === 1) throw new Error("boom");
      return state;
    });
    const rpc = boot();
    expect("error" in (await set(rpc, "c1"))).toBe(true);
    expect((await resume(rpc, 1, ["c1"])).result.commands[0]?.state).toBe("failed");
    expect("result" in (await set(rpc, "c1"))).toBe(true);
    expect(calls).toHaveLength(2);
  });

  test("a call without cmdId is never recorded", async () => {
    const { boot, calls, db } = setup(() => state);
    await set(boot());
    await set(boot());
    expect(calls).toHaveLength(2);
    expect((db.query("SELECT COUNT(*) AS n FROM commands").get() as { n: number }).n).toBe(0);
  });
});

describe("resume", () => {
  test("returns the events after the cursor and where each id stands", async () => {
    const { boot, events } = setup(() => state);
    const rpc = boot();
    events.emit({ type: "session.removed", sessionId: "s1" });
    const a = events.emit({ type: "session.removed", sessionId: "s2" });
    events.emit({ type: "session.removed", sessionId: "s3" });
    await set(rpc, "c1");
    const { result } = await resume(rpc, a.seq, ["c1"]);
    expect(result.events.map((e) => RelayEvent.parse(e).seq)).toEqual([a.seq + 1]);
    expect(result.snapshot).toBeUndefined();
    expect(result.commands).toEqual([{ cmdId: "c1", state: "done", result: state }]);
    expect(ResumeResult.parse(result)).toBeTruthy();
  });

  test("a cursor ahead of the log gets a snapshot to start from", async () => {
    const { boot, events } = setup(() => state);
    events.emit({ type: "session.removed", sessionId: "s1" });
    const { result } = await resume(boot(), 999, []);
    expect(result.snapshot?.sessions).toEqual([]);
    expect(result.events).toEqual([]);
  });
});
