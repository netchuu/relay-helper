// The helper with its ledger and stopper, fed by hand or by a recorded session, on a clock the test moves.
import { setSystemTime } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RelayEvent, Turn } from "../../../protocol/index.ts";
import type { RelayConfig } from "../../src/config.ts";
import { Broker } from "../../src/daemon/broker.ts";
import { openDb } from "../../src/daemon/db.ts";
import { atMacOfSession, closeOrphaned, DialogWatcher } from "../../src/daemon/dialogWatch.ts";
import { EventLog } from "../../src/daemon/events.ts";
import { type HookEnvelope, HookHandler } from "../../src/daemon/hooks.ts";
import { SessionLedger } from "../../src/daemon/ledger.ts";
import { promptStatusSync } from "../../src/daemon/promptStatus.ts";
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
  /** The user's home as the helper reads Claude Code's settings: empty. */
  const home = join(dir, "home");
  const db = openDb(":memory:");
  const seen: RelayEvent[] = [];
  const config = { previewChars: 600 } as RelayConfig;
  const presence = { noteLocalActivity: () => {}, get: () => ({ present: false }) } as never;
  const rpcExtras: Partial<RpcDeps> = {};
  const connections: AbortController[] = [];
  /** What the terminal shows; null when the helper has no way to read it. */
  let screen: string | null = null;
  /** Everything the helper holds in memory: a restart makes it anew over the same database. */
  const build = () => {
    const events = new EventLog(db);
    const registry = new Registry(db, events);
    const ledger = new SessionLedger();
    let syncStatus: (sessionId: string) => void = () => {};
    const broker = new Broker(db, events, (sessionId) => syncStatus(sessionId));
    syncStatus = promptStatusSync(registry, broker);
    events.subscribe((e) => seen.push(e));
    const stopper = new TurnStopper({
      db,
      events,
      registry,
      broker,
      config,
      transcriptPath: () => transcript,
    });
    const dialogs = new DialogWatcher({
      registry,
      broker,
      events,
      hasOpen: (id) => broker.listOpen(id).some((q) => !q.dialog),
      read: async () => screen as string,
      // Nobody's phone is looking: what a restart puts up must come down anyway.
      phoneConnected: () => false,
    });
    const deps = { db, events, registry, broker, presence, config, stopper, ledger, home, dialogs };
    const hooks = new HookHandler(deps);
    const rpc = createRpc({
      db,
      events,
      registry,
      broker,
      presence,
      config,
      stopper,
      ...rpcExtras,
    } as unknown as RpcDeps);
    return { events, registry, ledger, broker, stopper, hooks, rpc, dialogs };
  };
  let p = build();
  p.registry.useLedger(p.ledger);
  // What waits at the Mac is kept per process, and every test names its session s1.
  p.dialogs.clear("s1");
  let processId = 4242;
  /** What the hook command reports of its terminal. */
  const hookEnv: Record<string, unknown> = {};
  /** What the hook prints; a PermissionRequest's promise stays pending until its prompt closes. */
  const hook = async (
    event: string,
    fields: Record<string, unknown> = {},
    connection = new AbortController(),
  ) => {
    advance(10);
    connections.push(connection);
    return p.hooks.handle(
      {
        payload: {
          session_id: "s1",
          cwd: dir,
          transcript_path: transcript,
          ...fields,
          hook_event_name: event,
        },
        env: hookEnv,
      } as HookEnvelope,
      connection.signal,
    );
  };
  /** The next `claude agents` look and the sweep that follows it. */
  const sweep = (status: "busy" | "idle" | "waiting" = "busy") => {
    advance(5_000);
    p.ledger.snapshot([{ sessionId: "s1", pid: processId, kind: "interactive", status }], Date.now());
    advance(1);
    p.registry.followLedger();
    p.stopper.endLeftover();
  };
  return {
    transcript,
    db,
    get registry() {
      return p.registry;
    },
    get ledger() {
      return p.ledger;
    },
    get stopper() {
      return p.stopper;
    },
    get hooks() {
      return p.hooks;
    },
    hook,
    sweep,
    seen,
    get broker() {
      return p.broker;
    },
    get rpc() {
      return p.rpc;
    },
    /** Settings the phone's calls use from now on (how the terminal is typed into), and the next restart too. */
    useRpc: (extras: Partial<RpcDeps>) => {
      Object.assign(rpcExtras, extras);
      p = {
        ...p,
        rpc: createRpc({
          db,
          events: p.events,
          registry: p.registry,
          broker: p.broker,
          presence,
          config,
          stopper: p.stopper,
          ...rpcExtras,
        } as unknown as RpcDeps),
      };
    },
    /** The process `claude agents` lists for the chat; the helper reads its arguments. */
    home,
    hookEnv,
    setPid: (pid: number) => {
      processId = pid;
    },
    /** The helper stops and starts again: Claude Code's open hook calls lose their connection. */
    restart: () => {
      p.broker.shutDown();
      for (const c of connections.splice(0)) c.abort();
      p.dialogs.clear("s1");
      p = build();
      // As the daemon starts: the ledger takes over only after the orphans are closed.
      const showOrphaned = closeOrphaned(p.registry, p.ledger, p.broker, p.dialogs);
      showOrphaned();
      p.registry.useLedger(p.ledger);
    },
    showScreen: (text: string | null) => {
      screen = text;
    },
    /** The dialog watcher's next round. */
    lookForDialogs: () => p.dialogs.tick(),
    atMac: () => atMacOfSession("s1"),
    done: (): Turn[] => seen.flatMap((e) => (e.type === "turn.done" ? [e.turn] : [])),
    status: () => p.registry.get("s1")?.status,
    /** The turns recorded and not yet ended. */
    open: () =>
      db
        .query("SELECT prompt FROM turns WHERE ended_at IS NULL")
        .all()
        .map((r) => (r as { prompt: string }).prompt),
    history: async (before?: number): Promise<Turn[]> => {
      const reply = await p.rpc(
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
