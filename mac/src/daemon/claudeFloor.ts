import { CHILD_PATH } from "../config.ts";

/** The Claude Code version the ledger's rules were measured on; older ones keep the registry's own status logic. */
export const LEDGER_FLOOR = "2.1.333";

function parts(version: string): number[] | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(version);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Whether `version` (the text `claude --version` prints) is at or above the floor; an unreadable one is not. */
export function atLedgerFloor(version: string): boolean {
  const v = parts(version);
  const f = parts(LEDGER_FLOOR);
  if (!v || !f) return false;
  for (let i = 0; i < 3; i++) if (v[i] !== f[i]) return (v[i] ?? 0) > (f[i] ?? 0);
  return true;
}

/** The notice for a Claude Code older than the floor, or null when it is new enough or unreadable. */
export function claudeNotice(version: string | null): string | null {
  const v = version ? parts(version) : null;
  if (!v || atLedgerFloor(version ?? "")) return null;
  return `Claude Code ${v.join(".")} is too old for Relay. Relay needs ${LEDGER_FLOOR} or newer. To update, run "claude update" on the computer.`;
}

/** The text `claude --version` prints, or null when it can't be run. */
export async function readClaudeVersion(claudeBin: string, timeoutMs = 30_000): Promise<string | null> {
  try {
    const proc = Bun.spawn([claudeBin, "--version"], {
      stdout: "pipe",
      stderr: "ignore",
      env: { ...process.env, PATH: CHILD_PATH, RELAY_INTERNAL: "1" },
    });
    const timer = setTimeout(() => proc.kill(), timeoutMs);
    try {
      const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      return code === 0 ? out.trim() : null;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}
