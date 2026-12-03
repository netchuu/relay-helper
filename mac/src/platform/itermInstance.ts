import type { Proc } from "./foreground.ts";

const ITERM_MAIN = /^(.+?\.app)\/Contents\/MacOS\/iTerm2(\s|$)/;

/** The app paths of the iTerm2 copies running now, with the pid of each. */
export function runningIterms(procs: Proc[]): { pid: number; app: string }[] {
  const found: { pid: number; app: string }[] = [];
  for (const p of procs) {
    const m = ITERM_MAIN.exec(p.command);
    if (m) found.push({ pid: p.pid, app: m[1] as string });
  }
  return found;
}

export type ItermChoice = { app: string } | { none: true } | { ambiguous: string[] };

/**
 * The iTerm2 copy that owns the session on `tty`: the one that is an ancestor of a process on it. A tty whose chain
 * doesn't lead to iTerm2 (the session outlived a restart) goes to the only copy running, never to a guess.
 */
export function itermFor(procs: Proc[], tty: string): ItermChoice {
  const running = runningIterms(procs);
  if (running.length === 0) return { none: true };
  const name = tty.replace(/^\/dev\//, "");
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  for (const start of procs.filter((p) => p.tty === name)) {
    const seen = new Set<number>();
    for (let p: Proc | undefined = start; p && !seen.has(p.pid) && p.pid > 1; p = byPid.get(p.ppid ?? 0)) {
      seen.add(p.pid);
      const hit = running.find((r) => r.pid === p?.pid);
      if (hit) return { app: hit.app };
    }
  }
  const apps = [...new Set(running.map((r) => r.app))];
  return apps.length === 1 ? { app: apps[0] as string } : { ambiguous: apps };
}

/** Paths of the iTerm2 copies running, when more than one is. */
export function duplicateIterms(procs: Proc[]): string[] {
  const apps = [...new Set(runningIterms(procs).map((r) => r.app))];
  return apps.length > 1 ? apps : [];
}
