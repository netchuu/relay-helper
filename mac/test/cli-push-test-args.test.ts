import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// With no daemon running, a command that reaches the daemon fails differently from one refused up front.
async function relay(...args: string[]) {
  const home = mkdtempSync(join(tmpdir(), "rl-push-test-"));
  try {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), ...args], {
      cwd: home,
      env: { HOME: home, RELAY_HOME: home, PATH: "/usr/bin:/bin" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const timer = setTimeout(() => proc.kill(), 30_000);
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    return { out, err, code };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("relay push-test --help prints the usage, not a notification", async () => {
  for (const flag of ["--help", "-h"]) {
    const r = await relay("push-test", flag);
    expect(r.out).toContain("relay push-test");
    expect(r.code).toBe(0);
  }
}, 30_000);

test("relay push-test refuses options it doesn't know", async () => {
  const r = await relay("push-test", "--url", "https://example.com/run", "red");
  expect(r.err).toContain("unknown option --url");
  expect(r.code).not.toBe(0);
}, 30_000);
