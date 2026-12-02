import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EndResult } from "../../protocol/index.ts";
import { openDb } from "../src/daemon/db.ts";
import { EndError, type EndOps, stopBackgroundSession } from "../src/daemon/endChat.ts";
import { EventLog } from "../src/daemon/events.ts";
import { SessionLedger } from "../src/daemon/ledger.ts";
import { Registry } from "../src/daemon/registry.ts";
import { createRpc, type RpcDeps } from "../src/daemon/rpc.ts";

// `session.end` closes an interactive session like a person would (/exit, then SIGTERM) and stops a background one
// through Claude Code; the chat then stays ended even when `claude agents` still lists it.

const tmuxEnv = { tmux: "/tmp/tmux-1/default,1,0", tmuxPane: "%3", claudePid: 4242 };

function helper(env: Record<string, unknown>, ops: Partial<EndOps>, kind?: "background") {
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  const ledger = new SessionLedger();
  registry.useLedger(ledger);
  registry.touch("s1", { cwd: "/tmp/web", env: env as never, ...(kind ? { kind } : {}) } as never);
  const rpc = createRpc({
    db,
    events,
    registry,
    broker: { hasOpen: () => false },
    config: { preferTyping: true },
    endOps: { sleep: async () => {}, ...ops },
    endWaits: { exitMs: 300, signalMs: 300, pollMs: 100 },
  } as unknown as RpcDeps);
  return { rpc, registry, ledger, events };
}

const call = (rpc: ReturnType<typeof helper>["rpc"]) => rpc("session.end", { sessionId: "s1" }, "device:d1");
const result = (out: unknown) => EndResult.parse((out as { result: unknown }).result);

test("typing /exit ends an interactive session, and the other phones see it end", async () => {
  let alive = true;
  const typed: string[] = [];
  const { rpc, registry, events } = helper(tmuxEnv, {
    alive: () => alive,
    typeExit: async () => {
      typed.push("/exit");
      alive = false;
      return true;
    },
    terminate: () => {
      throw new Error("no signal needed");
    },
  });
  expect(result(await call(rpc)).via).toBe("exit");
  expect(typed).toEqual(["/exit"]);
  expect(registry.get("s1")?.status).toBe("ended");
  const up = events.since(0).filter((e) => e.type === "session.upsert");
  const last = up.at(-1);
  expect(last?.type === "session.upsert" && last.session.status).toBe("ended");
});

test("a session that ignores /exit gets SIGTERM", async () => {
  let alive = true;
  const signalled: string[] = [];
  const { rpc, registry } = helper(tmuxEnv, {
    alive: () => alive,
    typeExit: async () => true,
    terminate: () => {
      signalled.push("SIGTERM");
      alive = false;
      return true;
    },
  });
  expect(result(await call(rpc)).via).toBe("signal");
  expect(signalled).toEqual(["SIGTERM"]);
  expect(registry.get("s1")?.status).toBe("ended");
});

test("a session nothing can type into is signalled at once", async () => {
  let alive = true;
  const { rpc } = helper(
    { socket: "/tmp/cc/1.sock", socketToken: "t", claudePid: 4242 },
    {
      alive: () => alive,
      typeExit: async () => false,
      terminate: () => {
        alive = false;
        return true;
      },
    },
  );
  expect(result(await call(rpc)).via).toBe("signal");
});

test("a session that won't go is not marked ended", async () => {
  const { rpc, registry } = helper(tmuxEnv, {
    alive: () => true,
    typeExit: async () => true,
    terminate: () => true,
  });
  expect(await call(rpc)).toMatchObject({ error: { code: "unavailable" } });
  expect(registry.get("s1")?.status).not.toBe("ended");
});

test("a background session is stopped through Claude Code and stays ended while the list still shows it blocked", async () => {
  const stopped: string[] = [];
  const { rpc, registry, ledger } = helper(
    {},
    {
      stopBackground: async (id) => void stopped.push(id),
    },
    "background",
  );
  registry.useLedger(ledger);
  ledger.snapshot([{ sessionId: "s1", kind: "background", state: "blocked" }], Date.now() + 100);
  registry.followLedger();
  expect(registry.get("s1")?.status).toBe("waiting");
  expect(result(await call(rpc)).via).toBe("stop");
  expect(stopped).toEqual(["s1"]);
  expect(registry.get("s1")?.status).toBe("ended");
  ledger.snapshot([{ sessionId: "s1", kind: "background", state: "blocked" }], Date.now() + 100000);
  registry.followLedger();
  expect(registry.get("s1")?.status).toBe("ended");
});

test("ending an ended chat succeeds, and an unknown one is not found", async () => {
  const { rpc, registry } = helper(tmuxEnv, { alive: () => false, typeExit: async () => false });
  registry.end("s1", "exit");
  expect(result(await call(rpc)).via).toBe("ended");
  expect(await rpc("session.end", { sessionId: "nope" }, "device:d1")).toMatchObject({
    error: { code: "not_found" },
  });
});

test("when claude agents fails, the phone gets a plain sentence", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fake-claude-"));
  const bin = join(dir, "claude");
  writeFileSync(bin, "#!/bin/sh\nexit 1\n");
  chmodSync(bin, 0o755);
  try {
    const err = await stopBackgroundSession(bin, "s1").catch((e) => e);
    expect(err).toBeInstanceOf(EndError);
    expect(err.message).toBe("Relay couldn't reach Claude Code. Try again, or stop it at your computer.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
