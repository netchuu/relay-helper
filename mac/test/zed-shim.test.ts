import { afterAll, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { addRelayShell, writeZedSettings } from "../src/integrations/zed.ts";
import { claudeResolvesToShim } from "../src/integrations/zedShim.ts";
import { addShellBlocks } from "../src/shellPath.ts";

// A Zed terminal starts a login shell, so `claude` there resolves through the shim once the rc block is set.
// Everything runs with a scratch HOME.

const HELPER = resolve(import.meta.dir, "../..");
const root = mkdtempSync(join(tmpdir(), "relay-zed-shim-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function scratch(name: string) {
  const home = join(root, name, "h");
  const bin = join(home, ".relay", "bin");
  mkdirSync(bin, { recursive: true });
  const shim = join(bin, "claude");
  writeFileSync(shim, "#!/bin/sh\nexit 0\n");
  chmodSync(shim, 0o755);
  return { home, bin, shim };
}

for (const shell of ["zsh", "bash"] as const) {
  const path = Bun.which(shell);
  test.skipIf(!path)(`${shell}: claude resolves to the shim with the block, not without`, async () => {
    const s = scratch(shell);
    const opts = { shell: path as string, home: s.home, shim: s.shim };
    expect(await claudeResolvesToShim(opts)).toBe(false);
    addShellBlocks(s.bin, [shell], s.home, {});
    expect(await claudeResolvesToShim(opts)).toBe(true);
  });
}

test("a shell that hangs counts as not reaching the shim", async () => {
  const s = scratch("hang");
  const sh = join(s.home, "slow");
  writeFileSync(sh, "#!/bin/sh\nsleep 30\n");
  chmodSync(sh, 0o755);
  expect(await claudeResolvesToShim({ shell: sh, home: s.home, shim: s.shim, timeoutMs: 200 })).toBe(false);
});

// `relay install` in a scratch HOME: the old `relay shell` entry goes only when the shim is reached.
const zsh = Bun.which("zsh");
const copy = join(root, "copy");
cpSync(join(HELPER, "mac/src"), join(copy, "mac/src"), { recursive: true });
cpSync(join(HELPER, "protocol"), join(copy, "protocol"), { recursive: true });
cpSync(join(HELPER, "package.json"), join(copy, "package.json"));
symlinkSync(join(HELPER, "node_modules"), join(copy, "node_modules"));
rmSync(join(copy, "mac/src/hook/client.ts"));

async function install(name: string, shell: string) {
  const home = join(root, name, "h");
  const relayHome = join(root, name, "r");
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude/settings.json"), "{}\n");
  mkdirSync(join(relayHome, "bin"), { recursive: true, mode: 0o700 });
  const shim = join(relayHome, "bin", "claude");
  writeFileSync(shim, "#!/bin/sh\nexit 0\n");
  chmodSync(shim, 0o755);
  const zed = join(home, ".config", "zed", "settings.json");
  mkdirSync(join(home, ".config", "zed"), { recursive: true });
  writeFileSync(zed, '{\n  // mine\n  "theme": "One"\n}\n');
  writeZedSettings(zed, (t) => addRelayShell(t, "/bin/relay"));
  const child = Bun.spawn(["bun", join(copy, "mac/src/cli.ts"), "install", "--no-service"], {
    cwd: copy,
    env: { PATH: process.env.PATH ?? "", HOME: home, RELAY_HOME: relayHome, SHELL: shell },
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = (await new Response(child.stdout).text()) + (await new Response(child.stderr).text());
  await child.exited;
  return { out, zed: readFileSync(zed, "utf8") };
}

test.skipIf(!zsh)(
  "install drops the relay shell entry once the shim is reached",
  async () => {
    const r = await install("reached", zsh as string);
    expect(r.zed).not.toContain("relay");
    expect(r.zed).toContain("// mine");
    expect(r.out).toContain("terminal back to your normal shell");
  },
  60_000,
);

test.skipIf(!zsh)(
  "install keeps relay shell while the shim isn't reached",
  async () => {
    const stub = join(root, "stub-shell");
    writeFileSync(stub, "#!/bin/sh\nexit 0\n");
    chmodSync(stub, 0o755);
    const r = await install("missing", stub);
    expect(r.zed).toContain('"shell"');
  },
  60_000,
);

async function doctor(name: string) {
  const home = join(root, name, "h");
  const child = Bun.spawn(["bun", join(copy, "mac/src/cli.ts"), "doctor"], {
    cwd: copy,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      RELAY_HOME: join(root, name, "r"),
      SHELL: zsh as string,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = (await new Response(child.stdout).text()) + (await new Response(child.stderr).text());
  await child.exited;
  return out;
}

test.skipIf(!zsh)(
  "doctor says whether claude in Zed's terminal starts through Relay",
  async () => {
    await install("doctor-reached", zsh as string);
    expect(await doctor("doctor-reached")).toContain("Zed: claude in its terminal starts through Relay");
    const s = scratch("doctor-missing");
    mkdirSync(join(s.home, ".config", "zed"), { recursive: true });
    writeFileSync(join(s.home, ".config", "zed", "settings.json"), "{}\n");
    expect(await doctor("doctor-missing")).toContain("Zed: terminal not set up yet");
  },
  60_000,
);
