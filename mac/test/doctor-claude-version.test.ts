import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI = resolve(import.meta.dir, "../src/cli.ts");

function fakeClaude(version: string): { dir: string; bin: string } {
  const dir = mkdtempSync(join(tmpdir(), "relay-claude-version-"));
  mkdirSync(join(dir, ".relay"));
  mkdirSync(join(dir, ".claude"));
  mkdirSync(join(dir, "tmux"));
  const bin = join(dir, "claude");
  writeFileSync(bin, `#!/bin/sh\necho "${version} (Claude Code)"\n`);
  chmodSync(bin, 0o755);
  writeFileSync(
    join(dir, ".relay", "config.json"),
    JSON.stringify({ relayUrl: "https://relay.invalid", port: 59174, claudeBin: bin }),
  );
  return { dir, bin };
}

async function run(dir: string, args: string[], until: RegExp): Promise<string> {
  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    env: {
      HOME: dir,
      RELAY_HOME: join(dir, ".relay"),
      XDG_CONFIG_HOME: join(dir, ".config"),
      TMUX_TMPDIR: join(dir, "tmux"),
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  let out = "";
  const decoder = new TextDecoder();
  for await (const chunk of proc.stdout) {
    out += decoder.decode(chunk);
    if (until.test(out)) break;
  }
  proc.kill();
  await proc.exited;
  return out;
}

test("doctor says which Claude Code version is needed and how to update", async () => {
  const { dir } = fakeClaude("2.1.200");
  const out = await run(dir, ["doctor"], /claude update.*\n/);
  expect(out).toContain("Claude Code 2.1.200 is too old for Relay. Relay needs 2.1.333 or newer.");
});

test("doctor reports a Claude Code at the floor as fine", async () => {
  const { dir } = fakeClaude("2.1.333");
  const out = await run(dir, ["doctor"], /claude version:.*\n/);
  expect(out).toContain("claude version: 2.1.333 (Claude Code)");
  expect(out).not.toContain("too old");
});

test("install warns about an old Claude Code and goes on", async () => {
  const { dir } = fakeClaude("2.1.200");
  const out = await run(dir, ["install", "--dry-run", "--no-service"], /claude update.*\n/);
  expect(out).toContain("Claude Code 2.1.200 is too old for Relay");
});
