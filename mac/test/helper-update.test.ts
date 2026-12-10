// The phone's "Update": brew upgrade with progress events, the fixing chat when brew fails, and the refusals.
import { describe, expect, test } from "bun:test";
import { type EventBody, HelperUpdateStarted, HostInfo, RelayEvent } from "../../protocol/index.ts";
import { UpdateLock } from "../src/daemon/brewUpdate.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { HelperUpdate, type HelperUpdateDeps, UpdateRefused } from "../src/daemon/helperUpdate.ts";
import { Registry } from "../src/daemon/registry.ts";
import { createRpc, type RpcDeps } from "../src/daemon/rpc.ts";
import { hostInfo, setUpdateInfo } from "../src/platform/index.ts";

function setup(over: Partial<HelperUpdateDeps> & { upgradeCode?: number; upgradeOut?: string } = {}) {
  const events: EventBody[] = [];
  const cmds: string[][] = [];
  const chats: string[] = [];
  let finished: () => void = () => {};
  const done = new Promise<void>((r) => {
    finished = r;
  });
  const deps: HelperUpdateDeps = {
    brew: () => "/opt/homebrew/bin/brew",
    restartsOnExit: true,
    run: async (cmd) => {
      cmds.push(cmd);
      return { code: over.upgradeCode ?? 0, out: over.upgradeOut ?? "" };
    },
    busy: () => false,
    working: () => false,
    latest: () => "0.10.18",
    emit: (body) => {
      events.push(body);
      if (body.type === "helper.update" && body.state !== "started") finished();
    },
    startChat: async (text) => {
      chats.push(text);
      return "9b1f0e52-7c3a-4d1e-8a64-2f5d9c0b7e11";
    },
    install: async () => "updated",
    ...over,
  };
  return { u: new HelperUpdate(deps), events, cmds, chats, done };
}

const states = (events: EventBody[]) => events.map((e) => (e.type === "helper.update" ? e.state : e.type));

describe("helper.update", () => {
  test("a good upgrade: started, then done, then the install and restart", async () => {
    let installs = 0;
    const t = setup({
      install: async () => {
        installs++;
        return "updated";
      },
    });
    expect(HelperUpdateStarted.parse(t.u.request())).toEqual({ state: "started" });
    await t.done;
    await Bun.sleep(0);
    expect(t.cmds).toEqual([["/opt/homebrew/bin/brew", "upgrade", "netchuu/tap/relay"]]);
    expect(states(t.events)).toEqual(["started", "done"]);
    expect(t.events[0]).toMatchObject({ version: "0.10.18" });
    expect(installs).toBe(1);
    expect(t.chats).toEqual([]);
    for (const e of t.events) RelayEvent.parse({ seq: 1, ts: 1, ...e });
  });

  test("a failed brew starts a chat with what brew said, and its session id goes to the phone", async () => {
    const t = setup({ upgradeCode: 1, upgradeOut: "Error: Permission denied @ rb_sysopen" });
    t.u.request();
    await t.done;
    expect(states(t.events)).toEqual(["started", "failed"]);
    expect(t.events[1]).toMatchObject({
      sessionId: "9b1f0e52-7c3a-4d1e-8a64-2f5d9c0b7e11",
      message: "Homebrew couldn't update Relay. Claude is looking into it on your computer.",
    });
    expect(t.chats).toHaveLength(1);
    expect(t.chats[0]).toContain("brew upgrade netchuu/tap/relay");
    expect(t.chats[0]).toContain("Permission denied");
  });

  test("a failed brew with no chat possible still says it failed, without a session", async () => {
    const t = setup({
      upgradeCode: 1,
      startChat: async () => {
        throw new Error("no claude");
      },
    });
    t.u.request();
    await t.done;
    expect(t.events[1]).toEqual({
      type: "helper.update",
      state: "failed",
      version: "0.10.18",
      message: "Homebrew couldn't update Relay.",
    });
  });

  test("an install step that fails after brew worked ends in failed too", async () => {
    const t = setup({ install: async () => "failed" });
    t.u.request();
    await t.done;
    await Bun.sleep(0);
    expect(states(t.events)).toEqual(["started", "done", "failed"]);
    expect(t.chats).toHaveLength(1);
  });

  test("busy: a prompt or a working session, or an update already running, is refused and brew isn't run", async () => {
    for (const over of [{ busy: () => true }, { working: () => true }]) {
      const t = setup(over);
      expect(() => t.u.request()).toThrow(UpdateRefused);
      expect(t.cmds).toEqual([]);
      expect(t.events).toEqual([]);
    }
    const t = setup();
    t.u.request();
    expect(() => t.u.request()).toThrow("An update is already running.");
    await t.done;
  });

  test("the daily upgrade holding the shared lock refuses the phone's request", () => {
    const lock = new UpdateLock();
    const t = setup({ lock });
    lock.take();
    expect(() => t.u.request()).toThrow("An update is already running.");
    expect(t.cmds).toEqual([]);
  });

  test("not a Homebrew install, or nothing to restart the helper: unavailable", () => {
    const a = setup({ brew: () => null });
    expect(a.u.available()).toBe(false);
    try {
      a.u.request();
      throw new Error("should refuse");
    } catch (err) {
      expect(err).toBeInstanceOf(UpdateRefused);
      expect((err as UpdateRefused).code).toBe("unavailable");
      expect((err as Error).message).toContain("wasn't installed with Homebrew");
    }
    const b = setup({ restartsOnExit: false });
    expect(b.u.available()).toBe(false);
    expect(() => b.u.request()).toThrow(UpdateRefused);
    expect(a.cmds).toEqual([]);
  });

  test("after a refused request a later one can run", async () => {
    let busy = true;
    const t = setup({ busy: () => busy });
    expect(() => t.u.request()).toThrow(UpdateRefused);
    busy = false;
    t.u.request();
    await t.done;
    expect(states(t.events)[0]).toBe("started");
  });
});

describe("the rpc and the host info", () => {
  function rpc(helperUpdate?: HelperUpdate) {
    const db = openDb(":memory:");
    const events = new EventLog(db);
    const registry = new Registry(db, events);
    const r = createRpc({
      db,
      events,
      registry,
      broker: { listOpen: () => [] },
      helperUpdate,
    } as unknown as RpcDeps);
    return (method: string) =>
      r(method as never, {}, "device:a") as Promise<{
        result?: unknown;
        error?: { code: string; message: string };
      }>;
  }

  test("answers started, and refuses with the right codes", async () => {
    const t = setup();
    expect(await rpc(t.u)("helper.update")).toEqual({ result: { state: "started" } });
    await t.done;
    const busy = setup({ busy: () => true });
    expect((await rpc(busy.u)("helper.update")).error?.code).toBe("conflict");
    const other = setup({ brew: () => null });
    const refused = await rpc(other.u)("helper.update");
    expect(refused.error?.code).toBe("unavailable");
    expect(refused.error?.message).toContain("Homebrew");
    expect((await rpc(undefined)("helper.update")).error?.code).toBe("unavailable");
  });

  test("hello carries the versions; a phone that doesn't know the fields still reads the rest", async () => {
    setUpdateInfo(() => ({ version: "0.10.17", latestVersion: "0.10.18", canUpdate: true }));
    const host = await hostInfo();
    expect(host).toMatchObject({ version: "0.10.17", latestVersion: "0.10.18", canUpdate: true });
    expect(HostInfo.parse(host).os).toBeDefined();
    // What an older phone's decoder keeps: everything it knew before.
    const { version, latestVersion, canUpdate, ...old } = host;
    expect(HostInfo.parse(old)).toEqual(old as HostInfo);
    setUpdateInfo(() => ({ version: "0.10.17", canUpdate: false }));
    const plain = await hostInfo();
    expect(plain.canUpdate).toBe(false);
    expect("latestVersion" in plain).toBe(false);
  });
});

describe("the fixtures", () => {
  test("helper-update.json holds messages the protocol accepts", async () => {
    const f = await Bun.file(new URL("../../protocol/fixtures/helper-update.json", import.meta.url)).json();
    for (const key of ["hostOutdated", "hostCurrent", "hostNotHomebrew", "hostOlder"]) HostInfo.parse(f[key]);
    expect(HostInfo.parse(f.hostOutdated)).toMatchObject({ version: "0.10.17", latestVersion: "0.10.18" });
    expect(HostInfo.parse(f.hostOlder).canUpdate).toBeUndefined();
    expect(HelperUpdateStarted.parse(f.result)).toEqual({ state: "started" });
    for (const key of ["eventStarted", "eventDone", "eventFailedChat", "eventFailed"])
      RelayEvent.parse(f[key]);
  });
});
