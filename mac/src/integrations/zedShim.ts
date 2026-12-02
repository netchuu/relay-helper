/** Whether the shell a terminal starts (Zed's included) finds `claude` first in the shim's folder. */
import { realpathSync } from "node:fs";

/** Starts `shell` as a login shell with only `home` and a bare PATH, the way a terminal tab does, and asks where `claude` is. */
export async function claudeResolvesToShim(opts: {
  shell: string;
  home: string;
  shim: string;
  timeoutMs?: number;
}): Promise<boolean> {
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  try {
    const proc = Bun.spawn([opts.shell, "-l", "-i", "-c", "command -v claude"], {
      env: { HOME: opts.home, PATH: "/usr/bin:/bin", SHELL: opts.shell, TERM: "dumb" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: opts.timeoutMs ?? 5000,
      killSignal: "SIGKILL",
    });
    const out = await proc.stdout.text();
    await proc.exited;
    const found = out.trim().split("\n").pop()?.trim();
    return !!found && real(found) === real(opts.shim);
  } catch {
    return false;
  }
}
