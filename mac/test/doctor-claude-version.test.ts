import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { claudeNotice, readClaudeVersion } from "../src/daemon/claudeFloor.ts";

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

// One real doctor run; it starts the whole CLI, so it gets a generous timeout.
test("doctor says which Claude Code version is needed and how to update", async () => {
  const { dir } = fakeClaude("2.1.200");
  const out = await run(dir, ["doctor"], /claude update.*\n/);
  expect(out).toContain("Claude Code 2.1.200 is too old for Relay. Relay needs 2.1.333 or newer.");
}, 30_000);

test("a Claude Code at the floor gets no notice", async () => {
  const { bin } = fakeClaude("2.1.333");
  const version = await readClaudeVersion(bin, 60_000);
  expect(version).toBe("2.1.333 (Claude Code)");
  expect(claudeNotice(version)).toBeNull();
});

test("an old Claude Code gets the update notice, which install prints and goes on", async () => {
  const { bin } = fakeClaude("2.1.200");
  const notice = claudeNotice(await readClaudeVersion(bin, 60_000));
  expect(notice).toContain("Claude Code 2.1.200 is too old for Relay");
  expect(notice).toContain("claude update");
});
