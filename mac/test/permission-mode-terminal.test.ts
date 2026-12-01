import { beforeEach, describe, expect, test } from "bun:test";
import { PermissionModeResult, Session } from "../../protocol/index.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { forgetHeld } from "../src/daemon/held.ts";
import { defaultTypeOps, type TypeOps } from "../src/daemon/inject.ts";
import { paneKeySteps } from "../src/daemon/paneTerminals.ts";
import { offeredModes, switchPermissionMode } from "../src/daemon/permissionMode.ts";
import { publicSession, Registry } from "../src/daemon/registry.ts";
import { createRpc, type RpcDeps } from "../src/daemon/rpc.ts";
import { itermKeyScript } from "../src/platform/darwin.ts";

// Switching the mode in a chat that runs in iTerm: Shift+Tab typed through the tab, the footer read from its contents.

const FOOTERS: Record<string, string> = {
  default: "  ⏸ manual mode on (shift+tab to cycle)",
  acceptEdits: "  ⏵⏵ accept edits on (shift+tab to cycle)",
  plan: "  ⏸ plan mode on (shift+tab to cycle)",
  bypassPermissions: "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
};
const screenOf = (mode: string) => ["─".repeat(60), "❯ ", "─".repeat(60), FOOTERS[mode], "", ""].join("\n");

/** An iTerm tab whose Shift+Tab walks `cycle`. `screen` null: contents can't be read. */
function tab(cycle: string[], start: string, opts: { front?: boolean; unreadable?: boolean } = {}) {
  let at = cycle.indexOf(start);
  const keys: string[] = [];
  const ops: TypeOps = {
    ...defaultTypeOps,
    routes: () => ["iterm"],
    ttyOf: async () => "/dev/ttys004",
    inFront: async () => opts.front !== false,
    peek: async () => ({ front: true, screen: opts.unreadable ? null : screenOf(cycle[at] as string) }),
    tabKey: async (_route, tty) => {
      keys.push(tty);
      at = (at + 1) % cycle.length;
      return true;
    },
    sleep: async () => {},
  };
  return { ops, keys };
}

function setup(cycle: string[], start: string, opts: Parameters<typeof tab>[2] = {}) {
  const db = openDb(":memory:");
  const registry = new Registry(db, new EventLog(db));
  const record = registry.touch("s1", {
    cwd: "/Users/me/Projects/web-shop",
    env: { termProgram: "iTerm.app", claudePid: 77 },
  }).session;
  const t = tab(cycle, start, opts);
  return { db, registry, record, ...t };
}

const fast = { settleMs: 20, maxPresses: 6 };

beforeEach(() => forgetHeld("s1"));

describe("switchPermissionMode (iTerm)", () => {
  test("presses Shift+Tab in the tab until the footer shows the mode", async () => {
    const h = setup(["default", "acceptEdits", "plan"], "default");
    expect(await switchPermissionMode(h.record, "plan", h.ops, fast)).toBe("plan");
    expect(h.keys).toEqual(["/dev/ttys004", "/dev/ttys004"]);
  });

  test("already there: no key is pressed", async () => {
    const h = setup(["default", "plan"], "plan");
    expect(await switchPermissionMode(h.record, "plan", h.ops, fast)).toBe("plan");
    expect(h.keys).toEqual([]);
  });

  test("a mode the cycle doesn't reach: gives up after a turn and says so", async () => {
    const h = setup(["default", "acceptEdits", "plan"], "default");
    await expect(switchPermissionMode(h.record, "bypassPermissions", h.ops, fast)).rejects.toThrow(
      "didn't switch to bypass permissions",
    );
    expect(h.keys.length).toBe(6);
  });

  test("a tab whose contents can't be read: gives up before pressing anything", async () => {
    const h = setup(["default", "plan"], "default", { unreadable: true });
    await expect(switchPermissionMode(h.record, "plan", h.ops, fast)).rejects.toThrow("can't be read");
    expect(h.keys).toEqual([]);
  });

  test("Claude Code not in front in its tab: refused with a sentence", async () => {
    const h = setup(["default", "plan"], "default", { front: false });
    await expect(switchPermissionMode(h.record, "plan", h.ops, fast)).rejects.toThrow(
      "Claude Code isn't in front at the computer.",
    );
    expect(h.keys).toEqual([]);
  });

  test("Claude Code in front but the key fails: not the in-front sentence", async () => {
    const h = setup(["default", "plan"], "default");
    h.ops.tabKey = async () => false;
    await expect(switchPermissionMode(h.record, "plan", h.ops, fast)).rejects.toThrow(
      "This session's mode can't be changed from the phone.",
    );
  });

  test("modes passed on the way are noted for the menu", async () => {
    const h = setup(["default", "bypassPermissions", "acceptEdits"], "bypassPermissions");
    await switchPermissionMode(h.record, "default", h.ops, fast);
    expect(offeredModes("s1")).toEqual(["default", "acceptEdits", "plan", "bypassPermissions"]);
  });
});

/** A tmux pane or WezTerm pane whose Shift+Tab walks `cycle`, without any tab route. */
function paneSetup(cycle: string[], start: string, env: Record<string, unknown>) {
  const db = openDb(":memory:");
  const registry = new Registry(db, new EventLog(db));
  const record = registry.touch("s1", {
    cwd: "/Users/me/Projects/web-shop",
    env: { claudePid: 77, ...env },
  }).session;
  let at = cycle.indexOf(start);
  const keys: string[] = [];
  const press = async () => {
    keys.push("shiftTab");
    at = (at + 1) % cycle.length;
  };
  const ops: TypeOps = {
    ...defaultTypeOps,
    routes: () => [],
    ttyOf: async () => "/dev/ttys004",
    inFront: async () => true,
    tmuxScreen: async () => screenOf(cycle[at] as string),
    tmuxPaneTty: async () => "/dev/ttys004",
    tmuxKey: press,
    paneScreen: async () => screenOf(cycle[at] as string),
    paneInfo: async () => ({ tty: "/dev/ttys004" }),
    paneKey: press,
    sleep: async () => {},
  };
  return { db, registry, record, ops, keys };
}

describe("switchPermissionMode (tmux and WezTerm panes)", () => {
  test("a tmux pane is switched with the pane's own key", async () => {
    const h = paneSetup(["default", "acceptEdits", "plan"], "default", {
      tmux: "/tmp/tmux-1/default,123,0",
      tmuxPane: "%3",
    });
    expect(await switchPermissionMode(h.record, "plan", h.ops, fast)).toBe("plan");
    expect(h.keys.length).toBe(2);
    expect(Session.parse(publicSession(h.registry.get("s1") as never)).permissionModes).toEqual([
      "default",
      "acceptEdits",
      "plan",
    ]);
  });

  test("a WezTerm pane is switched with the pane's own key", async () => {
    const h = paneSetup(["default", "acceptEdits", "plan"], "default", { weztermPane: "3" });
    expect(await switchPermissionMode(h.record, "plan", h.ops, fast)).toBe("plan");
    expect(h.keys.length).toBe(2);
    expect(Session.parse(publicSession(h.registry.get("s1") as never)).permissionModes).toEqual([
      "default",
      "acceptEdits",
      "plan",
    ]);
  });

  test("a failed tmux key is not reported as Claude Code being away", async () => {
    const h = paneSetup(["default", "plan"], "default", {
      tmux: "/tmp/tmux-1/default,123,0",
      tmuxPane: "%3",
    });
    h.ops.tmuxKey = async () => {
      throw new Error("no server");
    };
    await expect(switchPermissionMode(h.record, "plan", h.ops, fast)).rejects.toThrow(
      "This session's mode can't be changed from the phone.",
    );
  });
});

describe("session.permissionMode for an iTerm chat", () => {
  test("the session offers modes, switches and reports the mode shown", async () => {
    const h = setup(["default", "acceptEdits", "plan"], "default");
    const rpc = createRpc({
      db: h.db,
      events: new EventLog(h.db),
      registry: h.registry,
      broker: { hasOpen: () => false },
      config: { preferTyping: true },
      typeOps: h.ops,
    } as unknown as RpcDeps);
    // The menu is offered from the real platform's terminal routes, which only macOS has.
    if (process.platform === "darwin")
      expect(Session.parse(publicSession(h.registry.get("s1") as never)).permissionModes).toEqual([
        "default",
        "acceptEdits",
        "plan",
      ]);
    const res = await rpc("session.permissionMode", { sessionId: "s1", mode: "plan" }, "phone");
    expect(PermissionModeResult.parse((res as { result: unknown }).result).mode).toBe("plan");
  });
});

describe("the key itself", () => {
  test("iTerm gets ESC [ Z with no Enter after", () => {
    expect(itermKeyScript("shiftTab")).toContain(
      "(character id 27) & (character id 91) & (character id 90)) newline no",
    );
  });
  test("a WezTerm or kitty pane gets the same bytes", () => {
    const step = paneKeySteps({ kind: "wezterm", pane: "3", socket: null }, "shiftTab")[0];
    expect(JSON.stringify(step)).toContain("\\u001b[Z");
  });
});
