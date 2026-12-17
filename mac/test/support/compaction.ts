// The helper with its ledger and stopper, fed by hand or by a recorded session, on a clock the test moves.
import { setSystemTime } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RelayEvent, Turn } from "../../../protocol/index.ts";
import type { RelayConfig } from "../../src/config.ts";
import { Broker } from "../../src/daemon/broker.ts";
import { openDb } from "../../src/daemon/db.ts";
import { EventLog } from "../../src/daemon/events.ts";
import { type HookEnvelope, HookHandler } from "../../src/daemon/hooks.ts";
import { SessionLedger } from "../../src/daemon/ledger.ts";
import { Registry } from "../../src/daemon/registry.ts";
import { createRpc, type RpcDeps } from "../../src/daemon/rpc.ts";
import { TurnStopper } from "../../src/daemon/stop.ts";
import { relayHooks } from "../../src/install.ts";

let clock = 0;
export const startClock = (at: number) => {
  clock = at;
  setSystemTime(new Date(clock));
};
export const advance = (ms: number) => startClock(clock + ms);

export function helper(dirs: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "relay-compaction-"));
  dirs.push(dir);
  // Where Claude Code keeps one: history and the command output timer only read under `projects`.
  mkdirSync(join(dir, "projects", "p"), { recursive: true });
  const transcript = join(dir, "projects", "p", "t.jsonl");
  writeFileSync(transcript, "");
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  const ledger = new SessionLedger();
  registry.useLedger(ledger);
  const broker = new Broker(db, events, () => {});
  const seen: RelayEvent[] = [];
  events.subscribe((e) => seen.push(e));
  const config = { previewChars: 600 } as RelayConfig;
  const stopper = new TurnStopper({
    db,
    events,
    registry,
    broker,
    config,
    transcriptPath: () => transcript,
  });
  const presence = { noteLocalActivity: () => {}, get: () => ({ present: false }) } as never;
  const hooks = new HookHandler({ db, events, registry, broker, presence, config, stopper, ledger });
  const rpc = createRpc({ db, events, registry, broker, presence, config } as unknown as RpcDeps);
  /** What the hook prints; a PermissionRequest's promise stays pending until its prompt closes. */
  const hook = async (event: string, fields: Record<string, unknown> = {}) => {
    advance(10);
    return hooks.handle(
      {
        payload: {
          session_id: "s1",
          cwd: dir,
          transcript_path: transcript,
          ...fields,
          hook_event_name: event,
        },
        env: {},
      } as HookEnvelope,
      new AbortController().signal,
    );
  };
  /** The next `claude agents` look and the sweep that follows it. */
  const sweep = (status: "busy" | "idle" | "waiting" = "busy") => {
    advance(5_000);
    ledger.snapshot([{ sessionId: "s1", pid: 4242, kind: "interactive", status }], Date.now());
    advance(1);
    registry.followLedger();
    stopper.endLeftover();
  };
  return {
    transcript,
    db,
    registry,
    ledger,
    stopper,
    hooks,
    hook,
    sweep,
    seen,
    broker,
    rpc,
    done: (): Turn[] => seen.flatMap((e) => (e.type === "turn.done" ? [e.turn] : [])),
    status: () => registry.get("s1")?.status,
    /** The turns recorded and not yet ended. */
    open: () =>
      db
        .query("SELECT prompt FROM turns WHERE ended_at IS NULL")
        .all()
        .map((r) => (r as { prompt: string }).prompt),
    history: async (before?: number): Promise<Turn[]> => {
      const reply = await rpc(
        "session.turns" as never,
        { sessionId: "s1", limit: 20, before } as never,
        "device:x",
        {},
      );
      if (!("result" in reply)) throw new Error("session.turns failed");
      return reply.result as Turn[];
    },
  };
}

const DIR = join(import.meta.dir, "..", "fixtures", "transcripts");
const jsonl = (file: string) => readFileSync(join(DIR, file), "utf8").split("\n").filter(Boolean);

export interface RecordedHook {
  at: string;
  /** Transcript lines there were when it fired. */
  lines: number;
  payload: { hook_event_name: string; trigger?: string; source?: string; prompt?: string };
}

export const recordedHooks = (name: string): RecordedHook[] =>
  jsonl(`${name}.hooks.jsonl`).map((l) => JSON.parse(l));

/**
 * Plays a recording through the helper: the transcript grows as it did, and each hook Relay installs arrives where
 * it fired. `after` looks at the helper once a hook is handled.
 */
export async function play(
  t: ReturnType<typeof helper>,
  name: string,
  after: (
    hook: RecordedHook["payload"],
    index: number,
    /** Writes what Claude Code wrote once the hook returned, up to where the next one fired. */
    catchUp: () => void,
    /** What the hook printed, once it has. */
    printed: ReturnType<ReturnType<typeof helper>["hook"]>,
  ) => void | Promise<void> = () => {},
): Promise<void> {
  const lines = jsonl(`${name}.jsonl`);
  const installed = relayHooks("relay-hook");
  let written = 0;
  // Looking at `claude agents` moves the clock on: the rest of the recording moves with it.
  let late = 0;
  const reach = (stamp: string) => {
    const recorded = Date.parse(stamp);
    late = Math.max(late, clock - recorded);
    startClock(recorded + late);
    return new Date(clock).toISOString();
  };
  const writeTo = (end: number) => {
    for (; written < end; written++) {
      const line = JSON.parse(lines[written] as string);
      line.timestamp = reach(line.timestamp);
      appendFileSync(t.transcript, `${JSON.stringify(line)}\n`);
    }
  };
  let index = 0;
  const hooks = recordedHooks(name);
  for (const [at, h] of hooks.entries()) {
    const { hook_event_name: event, ...payload } = h.payload;
    if (!installed[event]) continue;
    writeTo(h.lines);
    reach(h.at);
    const printed = t.hook(event, payload);
    // It waits for an answer: Claude Code goes on to the next hooks meanwhile.
    if (event !== "PermissionRequest") await printed;
    await after(h.payload, index++, () => writeTo(hooks[at + 1]?.lines ?? lines.length), printed);
  }
  writeTo(lines.length);
}
