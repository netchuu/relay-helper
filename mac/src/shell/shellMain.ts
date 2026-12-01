/** `relay shell`: runs your login shell in a pty with a private socket for typing phone replies into the tab. */
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { relayHome } from "../home.ts";
import { RequestReader, userShell } from "./ptyShell.ts";
import { OwnedChannel } from "./sessionChannel.ts";

export async function runShell(args: string[]): Promise<number> {
  const shell = userShell();
  // Zed passes extra arguments for tasks (`-c <command>`), and a non-interactive start has no terminal:
  // both go straight to the real shell.
  if (args.length > 0 || !process.stdin.isTTY || !process.stdout.isTTY) return passThrough([shell, ...args]);
  try {
    return await runInPty(shell);
  } catch {
    return passThrough([shell, "-l"]);
  }
}

async function passThrough(cmd: string[]): Promise<number> {
  const proc = Bun.spawn(cmd, { stdio: ["inherit", "inherit", "inherit"], env: process.env });
  return await proc.exited;
}

async function runInPty(shell: string): Promise<number> {
  const dir = join(relayHome(), "pty");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const socketPath = join(dir, `${process.pid}.sock`);
  rmSync(socketPath, { force: true });
  const token = randomBytes(16).toString("hex");
  const size = () => ({ cols: process.stdout.columns || 80, rows: process.stdout.rows || 24 });
  const channel = new OwnedChannel({ kind: "shell", token, ...size() });

  const proc = Bun.spawn([shell, "-l"], {
    cwd: process.cwd(),
    env: { ...process.env, RELAY_PTY: socketPath, RELAY_PTY_TOKEN: token },
    terminal: {
      ...size(),
      data(_t: unknown, data: Uint8Array) {
        channel.output(data);
        process.stdout.write(data);
      },
    },
  } as Parameters<typeof Bun.spawn>[1]);
  const term = (
    proc as unknown as {
      terminal: { write(d: string | Uint8Array): void; resize(c: number, r: number): void };
    }
  ).terminal;
  channel.bind({ proc, term });

  process.stdin.setRawMode(true);
  process.stdin.on("data", (d: Buffer) => channel.input(d));
  process.stdin.resume();
  process.on("SIGWINCH", () => {
    const s = size();
    channel.resize(s.cols, s.rows);
  });
  // The tab closed: pass it on to the shell, which ends everything running in it.
  for (const sig of ["SIGHUP", "SIGTERM"] as const) process.on(sig, () => proc.kill(sig));

  const server = Bun.listen<{ reader: RequestReader }>({
    unix: socketPath,
    socket: {
      open(sock) {
        sock.data = { reader: new RequestReader() };
      },
      async data(sock, chunk) {
        const line = sock.data.reader.push(chunk);
        if (line === null) return;
        if (line === "overflow") {
          sock.end();
          return;
        }
        sock.end(`${JSON.stringify(await channel.handle(line))}\n`);
      },
    },
  });
  chmodSync(socketPath, 0o600);

  const code = await proc.exited;
  server.stop(true);
  rmSync(socketPath, { force: true });
  try {
    process.stdin.setRawMode(false);
  } catch {
    // the terminal is already gone
  }
  return code;
}
