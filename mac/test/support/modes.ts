// Recordings of permission modes (fixtures/modes): the hooks Claude Code sent, what the phone did and what the
// terminal showed, played through the helper's ledger, hooks and stopper.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { forgetHeld, permissionModeField } from "../../src/daemon/held.ts";
import type { TypeOps } from "../../src/daemon/inject.ts";
import { relayHooks } from "../../src/install.ts";
import { advance, type helper, startClock } from "./compaction.ts";

const DIR = join(import.meta.dir, "..", "fixtures", "modes");

export interface Entry {
  at: string;
  kind: string;
  id?: number;
  lines?: number;
  payload?: Record<string, any>;
  stdout?: string;
  label?: string;
  status?: string | null;
  permissionMode?: string | null;
  prompts?: string[];
  agents?: string | null;
  screen?: string;
  keys?: string[];
  method?: string;
  params?: Record<string, any>;
  toolInput?: Record<string, any>;
  result?: unknown;
  error?: { code: string; message: string } | null;
}

export const timeline = (name: string): Entry[] =>
  readFileSync(join(DIR, `${name}.timeline.jsonl`), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));

type Helper = ReturnType<typeof helper>;

/** What the phone shows at one moment, and what Claude Code's terminal and `claude agents` showed then. */
export interface Look {
  label: string;
  /** The helper's own view, as the phone gets it. */
  phone: { status?: string; mode?: string; questions: string[]; openTurns: number; atMac?: string };
  /** What was recorded at the same moment. */
  terminal: { agents: string | null; screen: string; recordedPhone: Entry };
}

export interface PhoneCall {
  method: string;
  params: Record<string, any>;
  /** What the helper answers now, and what it answered when recorded. */
  result: unknown;
  error: { code: string; message: string } | null;
  recorded: { result: unknown; error: { code: string; message: string } | null };
  /** What the hook printed in reply, when the call answered one. */
  printed?: string;
}

const STATUS: Record<string, "busy" | "idle" | "waiting"> = {
  busy: "busy",
  idle: "idle",
  waiting: "waiting",
};
const firstWord = (s: string) => s.split(/\s/)[0] ?? "";

const questionName = (p: { payload: Record<string, any> }) =>
  p.payload.kind === "plan" ? "plan" : String(p.payload.toolName);

/** The prompt a recorded phone call was about: ids differ on every run, the tool call doesn't. */
function find(t: Helper, wanted: Record<string, any> | undefined) {
  const open = t.broker.listOpen();
  const hit = open.find(
    (p) =>
      p.payload.kind === wanted?.kind &&
      (p.payload.kind === "plan" || (p.payload as any).summary === wanted?.summary),
  );
  if (!hit)
    throw new Error(`no open question for ${JSON.stringify(wanted)}; open: ${open.map(questionName)}`);
  return hit;
}

export interface Played {
  looks: Look[];
  calls: PhoneCall[];
  /** What each PermissionRequest printed, by the recorded hook id; undefined while its call stays open. */
  printed: Map<number, string | undefined>;
  /** Every tool call the question was asked for, in the order Claude Code asked. */
  asked: string[];
}

/**
 * Plays a recording: each hook arrives as it did, the phone's calls are made when they were, and the screens the
 * terminal showed stand in for the real one. `after` is called with each look the recording took.
 */
export async function playModes(t: Helper, name: string): Promise<Played> {
  const meta = JSON.parse(readFileSync(join(DIR, "index.json"), "utf8"))[name] as {
    flags: string;
    userSettings: object;
  };
  // The helper offers a plan's approvals from the user's settings and Claude Code's arguments: the recorded ones.
  mkdirSync(join(t.home, ".claude"), { recursive: true });
  writeFileSync(join(t.home, ".claude", "settings.json"), JSON.stringify(meta.userSettings));
  // A process that only carries Claude Code's arguments, which the helper reads with `ps`.
  const claude = Bun.spawn(
    ["bun", "-e", "setTimeout(() => {}, 600000)", "--", "claude", ...meta.flags.split(" ")],
    {
      stdout: "ignore",
      stderr: "ignore",
    },
  );
  t.setPid(claude.pid);
  Object.assign(t.hookEnv, { pty: "/tmp/p.sock", ptyToken: "t", claudePid: claude.pid });
  try {
    return await replay(t, name);
  } finally {
    claude.kill();
  }
}

async function replay(t: Helper, name: string): Promise<Played> {
  const entries = timeline(name);
  const lines = readFileSync(join(DIR, `${name}.jsonl`), "utf8")
    .split("\n")
    .filter(Boolean);
  const installed = relayHooks("relay-hook");
  const played: Played = { looks: [], calls: [], printed: new Map(), asked: [] };
  const waiting = new Map<number, Promise<{ stdout: string }>>();
  /** The connection each hook call is on: Claude Code closes it when it kills the hook. */
  const connections = new Map<number, AbortController>();
  forgetHeld("s1");
  // The phone's mode menu reads the screen the terminal showed, and one Shift+Tab moves to the next recorded one.
  let pressed = false;
  const screenAt = (index: number, side: -1 | 1) => {
    for (let i = index + side; i >= 0 && i < entries.length; i += side)
      if (entries[i]?.kind === "look") return entries[i]?.screen ?? "";
    return "";
  };
  let written = 0;
  let late = 0;
  const reach = (stamp: string) => {
    const recorded = Date.parse(stamp);
    late = Math.max(late, Date.now() - recorded);
    startClock(recorded + late);
    return new Date(recorded + late).toISOString();
  };
  const writeTo = (end: number) => {
    for (; written < end; written++) {
      const line = JSON.parse(lines[written] as string);
      line.timestamp = reach(line.timestamp);
      appendFileSync(t.transcript, `${JSON.stringify(line)}\n`);
    }
  };
  const settled = async (id: number) => {
    const pending = waiting.get(id);
    if (!pending) return undefined;
    return Promise.race([
      pending.then((r) => r.stdout),
      new Promise<undefined>((r) => setTimeout(() => r(undefined), 50)),
    ]);
  };

  for (const [index, e] of entries.entries()) {
    switch (e.kind) {
      case "hook": {
        // The helper's own session id and folder stand in for the recorded ones.
        const {
          hook_event_name: event,
          session_id: _s,
          cwd: _c,
          ...payload
        } = e.payload as Record<string, any>;
        if (!installed[event]) break;
        writeTo(e.lines ?? 0);
        reach(e.at);
        const connection = new AbortController();
        connections.set(e.id as number, connection);
        const printed = t.hook(event, payload, connection);
        if (event === "PermissionRequest") {
          waiting.set(e.id as number, printed);
          played.asked.push(payload.tool_name);
        } else await printed;
        const over = event === "Stop" || event === "SessionStart";
        t.sweep(t.broker.listOpen().length > 0 ? "waiting" : over ? "idle" : "busy");
        // Claude Code writes on after the hook returned.
        writeTo(
          Math.min(
            entries.slice(index + 1).find((n) => n.kind === "hook")?.lines ?? lines.length,
            lines.length,
          ),
        );
        break;
      }
      case "look": {
        reach(e.at);
        t.sweep(STATUS[e.agents ?? "idle"] ?? "idle");
        await t.lookForDialogs();
        played.looks.push({
          label: e.label as string,
          phone: {
            status: t.status(),
            mode: permissionModeField("s1").permissionMode,
            questions: t.broker.listOpen().map(questionName),
            openTurns: t.open().length,
            atMac: t.atMac()?.title,
          },
          terminal: { agents: e.agents ?? null, screen: e.screen ?? "", recordedPhone: e },
        });
        break;
      }
      case "phone": {
        reach(e.at);
        const method = e.method as string;
        const params = { ...(e.params as Record<string, any>) };
        if (params.sessionId) params.sessionId = "s1";
        const next = entries.slice(index + 1).find((n) => n.kind === "phoneReply" && n.method === method);
        if (method === "prompt.answer") params.promptId = find(t, e.toolInput).id;
        if (method === "session.permissionMode") {
          pressed = false;
          const before = screenAt(index, -1);
          const after = screenAt(index, 1);
          t.useRpc({
            typeOps: {
              ptyScreen: async () => (pressed ? after : before),
              ptyShiftTab: async () => {
                pressed = true;
                return { ok: true };
              },
            } as unknown as TypeOps,
          });
        }
        const reply = (await t.rpc(method as never, params as never, "device:x", {})) as {
          result?: unknown;
          error?: { code: string; message: string };
        };
        // The hook this call answered prints its reply now.
        const answered = entries.slice(index + 1).find((n) => n.kind === "reply" && n.stdout);
        const printed =
          method === "prompt.answer" && answered ? await settled(answered.id as number) : undefined;
        if (answered && printed !== undefined) played.printed.set(answered.id as number, printed);
        played.calls.push({
          method,
          params,
          result: reply.result ?? null,
          error: reply.error ?? null,
          recorded: { result: next?.result ?? null, error: next?.error ?? null },
          printed,
        });
        break;
      }
      case "killed": {
        reach(e.at);
        connections.get(e.id as number)?.abort();
        break;
      }
      case "restart": {
        reach(e.at);
        t.restart();
        forgetHeld("s1");
        break;
      }
      default:
        break;
    }
  }
  writeTo(lines.length);
  advance(1);
  // What each question printed in the end: nothing, for a question answered at the computer.
  for (const id of waiting.keys()) if (!played.printed.has(id)) played.printed.set(id, await settled(id));
  return played;
}

export const look = (played: Played, label: string): Look => {
  const hit = played.looks.find((l) => l.label === label);
  if (!hit) throw new Error(`no look "${label}" in ${played.looks.map((l) => l.label)}`);
  return hit;
};

export { firstWord };
