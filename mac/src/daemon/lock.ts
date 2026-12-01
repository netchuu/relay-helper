import { dlopen, FFIType } from "bun:ffi";
import { closeSync, openSync } from "node:fs";
import { log } from "../log.ts";

/** LOCK_EX | LOCK_NB: the same numbers on macOS and Linux. */
const LOCK_EX_NB = 2 | 4;

type Flock = (fd: number, op: number) => number;
let flock: Flock | null | undefined;

function loadFlock(): Flock | null {
  if (flock === undefined) {
    try {
      const libc = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
        flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      });
      flock = libc.symbols.flock;
    } catch {
      flock = null;
    }
  }
  return flock;
}

/**
 * Takes the daemon's lock for as long as this process lives (the system drops it when the process ends, however it
 * ends). "other" means a running daemon holds it; "unavailable" means flock can't be reached here.
 */
export function lockDaemon(path: string): "held" | "other" | "unavailable" {
  const lock = loadFlock();
  if (!lock) return "unavailable";
  let fd: number;
  try {
    fd = openSync(path, "a", 0o600);
  } catch (err) {
    log.warn("daemon lock file can't be opened", { err: String(err) });
    return "unavailable";
  }
  if (lock(fd, LOCK_EX_NB) === 0) return "held";
  closeSync(fd);
  return "other";
}
