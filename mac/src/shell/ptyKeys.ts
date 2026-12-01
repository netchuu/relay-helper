/** The keys Relay presses in a terminal it owns, and the one check that Claude Code is in front there. */

/** Ctrl+S: Claude Code puts the prompt's draft aside, and brings it back when the next message is sent. */
export const STASH = "\x13";

/** No Ctrl+Z (it detaches a `claude attach` client) and no bare Left (it leaves for the agent view). */
export const KEY_BYTES = {
  escape: "\x1b",
  enter: "\r",
  up: "\x1b[A",
  down: "\x1b[B",
  shiftTab: "\x1b[Z",
  x: "x",
  stash: STASH,
  clear: "\x03",
} as const;

export type KeyName = keyof typeof KEY_BYTES;

/** True when `pid`'s process group is the foreground group of the pty `ownerPid` is the session of. */
export async function isForeground(pid: number, ownerPid: number): Promise<boolean> {
  // Loaded here: config.ts costs more start-up time than `relay wrap` can spare.
  const { CHILD_PATH } = await import("../config.ts");
  const out = Bun.spawn(["ps", "-o", "pid=,pgid=,tpgid=", "-p", `${ownerPid},${pid}`], {
    stdout: "pipe",
    stderr: "ignore",
    env: { PATH: CHILD_PATH },
  });
  const text = await new Response(out.stdout).text();
  await out.exited;
  const rows = new Map<number, { group: number; fg: number }>();
  for (const m of text.matchAll(/^\s*(\d+)\s+(\d+)\s+(-?\d+)\s*$/gm))
    rows.set(Number(m[1]), { group: Number(m[2]), fg: Number(m[3]) });
  const fg = rows.get(ownerPid)?.fg;
  const group = rows.get(pid)?.group;
  return fg !== undefined && fg > 0 && fg === group;
}
