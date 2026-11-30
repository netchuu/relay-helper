import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { freePort } from "./support/local-worker.ts";
import { waitFor } from "./support/wait.ts";

// The daemon's start-up and shutdown, through the real process with its own RELAY_HOME.
const CLI = resolve(import.meta.dir, "../src/cli.ts");
const homes: string[] = [];
const procs: ReturnType<typeof Bun.spawn>[] = [];

function home(config?: string | object): string {
  const dir = mkdtempSync(join(process.env.RELAY_TEST_ROOT ?? tmpdir(), "relay-dm-"));
  homes.push(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (config !== undefined)
    writeFileSync(join(dir, "config.json"), typeof config === "string" ? config : JSON.stringify(config));
  return dir;
}

function start(dir: string) {
  const env: Record<string, string> = { RELAY_HOME: dir, RELAY_LOG_LEVEL: "warn" };
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("CLAUDE") && !k.startsWith("ANTHROPIC") && !(k in env)) env[k] = v;
  }
  const proc = Bun.spawn(["bun", CLI, "daemon"], { env, stdout: "pipe", stderr: "pipe" });
  procs.push(proc);
  return proc;
}

const up = (dir: string) =>
  fetch("http://relay/health", { unix: join(dir, "hook.sock") }).then(
    (r) => r.ok,
    () => false,
  );

afterEach(() => {
  for (const p of procs.splice(0)) p.kill();
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

describe("daemon start-up", () => {
  test("a config that is not JSON stops it with a message", async () => {
    const proc = start(home("{ not json"));
    expect(await proc.exited).not.toBe(0);
    expect(await new Response(proc.stderr).text()).toContain("Invalid JSON");
  }, 20_000);

  test("a config with a port out of range stops it", async () => {
    const proc = start(home({ port: 80 }));
    expect(await proc.exited).not.toBe(0);
    expect(await new Response(proc.stderr).text()).toContain("Invalid");
  }, 20_000);

  test("a missing Claude Code binary does not stop it", async () => {
    const dir = home({ port: freePort(), claudeBin: "/nonexistent/claude" });
    const proc = start(dir);
    await waitFor(() => up(dir));
    expect(proc.exitCode).toBeNull();
  }, 20_000);

  test("a port already taken stops it and leaves no socket behind", async () => {
    const taken = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    try {
      const dir = home({ port: taken.port, claudeBin: "/usr/bin/false" });
      const proc = start(dir);
      expect(await proc.exited).not.toBe(0);
      expect(await up(dir)).toBe(false);
    } finally {
      taken.stop(true);
    }
  }, 20_000);

  test("a second daemon on the same home refuses and leaves the first running", async () => {
    const dir = home({ port: freePort(), claudeBin: "/usr/bin/false" });
    const first = start(dir);
    await waitFor(() => up(dir));
    const second = start(dir);
    expect(await second.exited).not.toBe(0);
    expect(await new Response(second.stderr).text()).toContain("already running");
    expect(first.exitCode).toBeNull();
    expect(await up(dir)).toBe(true);
  }, 30_000);

  test("a socket left by a dead daemon is replaced", async () => {
    const dir = home({ port: freePort(), claudeBin: "/usr/bin/false" });
    const stale = Bun.listen({ unix: join(dir, "hook.sock"), socket: { data() {} } });
    stale.stop(true);
    expect(existsSync(join(dir, "hook.sock"))).toBe(true);
    start(dir);
    await waitFor(() => up(dir));
  }, 20_000);
});

describe("daemon shutdown", () => {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    test(`${signal} stops it cleanly and removes the socket`, async () => {
      const port = freePort();
      const dir = home({ port, claudeBin: "/usr/bin/false" });
      const proc = start(dir);
      await waitFor(() => up(dir));
      proc.kill(signal);
      expect(await proc.exited).toBe(0);
      expect(existsSync(join(dir, "hook.sock"))).toBe(false);
      expect(
        await fetch(`http://127.0.0.1:${port}/`).then(
          () => true,
          () => false,
        ),
      ).toBe(false);
    }, 20_000);
  }
});
