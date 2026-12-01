import { processState, startTimeOf } from "../platform/processIdentity.ts";
import type { HookEnv, Registry } from "./registry.ts";

/** A `relay wrap` terminal that offered itself: its socket, its token and the process it runs. */
export interface PtyBinding {
  socket: string;
  token: string;
  pid: number;
  /** When `pid` started, so a reused pid isn't taken for it. */
  start: number | null;
  argv: string[];
  /** The session id behind the attach argument, once `claude agents` has told. */
  target: string | null;
  lastLookup: number;
}

/** What `claude attach` takes: the argument of an attach command line, or null for any other command. */
export function attachTarget(argv: string[]): string | null {
  const rest = argv.slice(1).filter((a) => !a.startsWith("-"));
  return rest[0] === "attach" && rest[1] ? rest[1] : null;
}

interface Row {
  id?: string;
  name?: string;
  sessionId: string;
}

/** The session an attach argument names: a session id, the short agent id, or a name, whole or as a unique start. */
export function resolveAttach(arg: string, rows: Row[]): string | null {
  const exact = rows.filter((r) => r.sessionId === arg || r.id === arg || r.name === arg);
  if (exact.length === 1) return exact[0]?.sessionId ?? null;
  if (exact.length > 1) return null;
  const starts = rows.filter(
    (r) => r.sessionId.startsWith(arg) || r.id?.startsWith(arg) || r.name?.startsWith(arg),
  );
  return starts.length === 1 ? (starts[0]?.sessionId ?? null) : null;
}

const LOOKUP_GAP_MS = 5_000;

/**
 * The terminals `relay wrap` runs, joined to sessions: by the process id Claude Code reports, or by the session a
 * `claude attach` child shows. A session held by Claude Code's own daemon never carries the wrap's environment, so
 * the wrap tells the helper itself.
 */
export class PtyBindings {
  private readonly bindings = new Map<string, PtyBinding>();
  /** Sessions whose hooks brought a terminal in their own environment; those routes are left alone. */
  private readonly envRoutes = new Map<string, string>();
  private readonly looking = new Set<string>();

  constructor(
    private readonly registry: Registry,
    private readonly alive: (b: PtyBinding) => boolean = (b) =>
      processState(b.pid, { start: b.start }) !== "dead",
    private readonly list?: () => Promise<string>,
    private readonly now: () => number = Date.now,
  ) {}

  register(input: { socket: string; token: string; pid: number; argv?: string[]; target?: string }): void {
    const old = this.bindings.get(input.socket);
    if (old && old.pid === input.pid && old.token === input.token) {
      this.lookup(old);
      return;
    }
    this.bindings.delete(input.socket);
    const b: PtyBinding = {
      socket: input.socket,
      token: input.token,
      pid: input.pid,
      start: old?.pid === input.pid ? old.start : startTimeOf(input.pid),
      argv: input.argv ?? [],
      target: input.target ?? null,
      lastLookup: 0,
    };
    this.bindings.set(input.socket, b);
    this.bindAll(b);
    this.lookup(b);
  }

  unregister(socket: string): void {
    if (!this.bindings.delete(socket)) return;
    for (const id of this.registry.clearPty(socket)) this.rebind(id);
  }

  /** The hook's environment with the terminal of a registered wrap filled in, unless the hook named one. */
  fill(sessionId: string, env: HookEnv): HookEnv {
    if (env.pty) {
      if (this.bindings.has(env.pty)) this.envRoutes.delete(sessionId);
      else this.envRoutes.set(sessionId, env.pty);
      return env;
    }
    this.envRoutes.delete(sessionId);
    const found = this.find(sessionId, env.claudePid ?? null);
    return found ? { ...env, pty: found.socket, ptyToken: found.token } : env;
  }

  private matches(b: PtyBinding, sessionId: string): boolean {
    return b.target ? b.target === sessionId : attachTarget(b.argv) === sessionId;
  }

  private find(sessionId: string, pid: number | null): PtyBinding | undefined {
    let byPid: PtyBinding | undefined;
    let hit: PtyBinding | undefined;
    const dead: string[] = [];
    for (const b of [...this.bindings.values()].reverse()) {
      if (!this.alive(b)) {
        this.bindings.delete(b.socket);
        dead.push(b.socket);
        continue;
      }
      if (!b.target) this.lookup(b);
      if (!hit && this.matches(b, sessionId)) hit = b;
      if (pid && b.pid === pid) byPid ??= b;
    }
    // A wrap that died without withdrawing leaves its route behind.
    for (const socket of dead)
      for (const id of this.registry.clearPty(socket)) if (id !== sessionId) this.rebind(id);
    return hit ?? byPid;
  }

  /** Asks `claude agents` which session an attach argument means; the answer binds the sessions it names. */
  private lookup(b: PtyBinding): void {
    const arg = attachTarget(b.argv);
    if (!arg || b.target || !this.list || this.looking.has(b.socket)) return;
    const at = this.now();
    if (at - b.lastLookup < LOOKUP_GAP_MS) return;
    b.lastLookup = at;
    this.looking.add(b.socket);
    void this.list()
      .then((text) => {
        const rows = JSON.parse(text) as Row[];
        const id = resolveAttach(
          arg,
          Array.isArray(rows) ? rows.filter((r) => typeof r?.sessionId === "string") : [],
        );
        if (id && this.bindings.get(b.socket) === b) {
          b.target = id;
          this.rebind(id);
        }
      })
      .catch(() => {})
      .finally(() => this.looking.delete(b.socket));
  }

  private rebind(id: string): void {
    if (this.envRoutes.has(id)) return;
    const session = this.registry.get(id);
    const found = session && this.find(id, session.pid);
    if (found && this.registry.setPty(id, found.socket, found.token)) this.registry.publish(id);
  }

  private bindAll(b: PtyBinding): void {
    const arg = attachTarget(b.argv);
    const ids = new Set<string>(b.target ? [b.target] : arg ? [arg] : []);
    for (const s of this.registry.list()) if (s.pid === b.pid) ids.add(s.id);
    for (const id of ids) this.rebind(id);
  }
}
