import { afterEach, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Turn } from "../../protocol/index.ts";
import type { RelayConfig } from "../src/config.ts";
import { Broker } from "../src/daemon/broker.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { HookHandler } from "../src/daemon/hooks.ts";
import type { PresenceMonitor } from "../src/daemon/presence.ts";
import { Registry } from "../src/daemon/registry.ts";
import { createRpc, type RpcDeps } from "../src/daemon/rpc.ts";
import { StepTracker } from "../src/daemon/steps.ts";
import { transcriptTurns } from "../src/daemon/transcript.ts";

const CWD = "/Users/me/Projects/scratch";
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("session.turns shows a turn once when a startless row and the transcript both hold it", async () => {
  const home = mkdtempSync(join(tmpdir(), "relay-startless-"));
  dirs.push(home);
  const folder = join(home, ".claude", "projects", "p");
  mkdirSync(folder, { recursive: true });
  const transcript = join(folder, "s1.jsonl");
  copyFileSync(join(import.meta.dir, "fixtures", "turns", "plain-turn.jsonl"), transcript);

  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  const broker = new Broker(db, events);
  const presence = { noteLocalActivity() {} } as unknown as PresenceMonitor;
  const config = { previewChars: 600 } as RelayConfig;
  const steps = new StepTracker(events, { throttleMs: 0, thinkingDelayMs: 10_000 });
  const hooks = new HookHandler({ db, events, registry, broker, presence, config, steps });
  await hooks.handle(
    {
      payload: { hook_event_name: "SessionStart", session_id: "s1", cwd: CWD, transcript_path: transcript },
      env: {},
    },
    new AbortController().signal,
  );
  const rpc = createRpc({ db, events, registry, broker, presence, config } as unknown as RpcDeps);
  const turns = async () => {
    const res = await rpc("session.turns" as never, { sessionId: "s1", limit: 10 } as never, "device:x", {});
    if (!("result" in res)) throw new Error("session.turns failed");
    return res.result as unknown as Turn[];
  };

  const copy = transcriptTurns("s1", transcript, {
    limit: 10,
    previewChars: 600,
    working: false,
    cwd: CWD,
  })[0] as Turn;
  expect(await turns()).toHaveLength(1);

  db.query(
    "INSERT INTO turns (id, session_id, started_at, ended_at, summary) VALUES ('old', 's1', NULL, ?, ?)",
  ).run(copy.endedAt + 3000, copy.summary);
  const shown = await turns();
  expect(shown).toHaveLength(1);
  expect(shown[0]?.endedAt).toBe(copy.endedAt + 3000);
});
