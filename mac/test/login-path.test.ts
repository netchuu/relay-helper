import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHILD_PATH } from "../src/config.ts";
import { hostLauncher } from "../src/daemon/terminalHost.ts";
import { mergePath, readLoginPath } from "../src/loginPath.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fakeShell(body: string, name = "zsh") {
  const dir = mkdtempSync(join(tmpdir(), "relay-shell-"));
  dirs.push(dir);
  const bin = join(dir, name);
  writeFileSync(bin, `#!/bin/sh\n${body}\n`);
  chmodSync(bin, 0o755);
  return { dir, bin };
}

describe("login shell PATH", () => {
  test("reads the PATH a login shell builds, ignoring startup noise", async () => {
    const { bin } = fakeShell(`echo "welcome"; export PATH="/fake/bun/bin:$PATH"; eval "$4"`);
    const path = await readLoginPath(bin, 60_000);
    expect(path?.split(":")[0]).toBe("/fake/bun/bin");
  });

  test("a fish shell is asked with fish syntax", async () => {
    const { bin } = fakeShell(
      `sleep 1; case "$4" in *"string join"*) echo "__relay_path_start__/fish/bin:/usr/bin__relay_path_end__";; esac`,
      "fish",
    );
    // the shell answers late; this test is about the syntax, so the timeout is out of the way
    expect(await readLoginPath(bin, 60_000)).toBe("/fish/bin:/usr/bin");
  });

  test("a shell that fails or prints nothing useful gives null", async () => {
    expect(await readLoginPath(fakeShell("exit 1").bin, 60_000)).toBeNull();
    expect(await readLoginPath(fakeShell("echo nothing").bin, 60_000)).toBeNull();
    expect(await readLoginPath("/no/such/shell")).toBeNull();
  });

  test("a shell that hangs is stopped at the timeout", async () => {
    const started = Date.now();
    expect(await readLoginPath(fakeShell("sleep 30").bin, 300)).toBeNull();
    expect(Date.now() - started).toBeLessThan(5000);
  });

  test("merging keeps the helper's directories after the shell's", () => {
    const merged = mergePath("/fake/bin:/usr/bin").split(":");
    expect(merged[0]).toBe("/fake/bin");
    for (const d of CHILD_PATH.split(":")) expect(merged).toContain(d);
    expect(mergePath(null)).toBe(CHILD_PATH);
  });
});

describe("PATH set only in the interactive rc file", () => {
  const shells = [
    { name: "zsh", rc: ".zshrc", line: 'export PATH="/rc/only/bin:$PATH"' },
    { name: "bash", rc: ".bashrc", line: 'export PATH="/rc/only/bin:$PATH"' },
    { name: "fish", rc: ".config/fish/config.fish", line: "set -gx PATH /rc/only/bin $PATH" },
  ];
  for (const { name, rc, line } of shells) {
    const bin = ["/bin", "/usr/bin", "/opt/homebrew/bin", "/usr/local/bin"]
      .map((d) => join(d, name))
      .find(existsSync);
    test.skipIf(!bin)(`${name} gives the directory its rc file adds`, async () => {
      const home = mkdtempSync(join(tmpdir(), "relay-rc-"));
      dirs.push(home);
      mkdirSync(join(home, ".config/fish"), { recursive: true });
      writeFileSync(join(home, rc), `${line}\n`);
      const saved = process.env.HOME;
      const savedZ = process.env.ZDOTDIR;
      process.env.HOME = home;
      delete process.env.ZDOTDIR;
      try {
        expect((await readLoginPath(bin, 60_000))?.split(":")).toContain("/rc/only/bin");
      } finally {
        process.env.HOME = saved;
        if (savedZ !== undefined) process.env.ZDOTDIR = savedZ;
      }
    });
  }
});

describe("phone-started chat PATH", () => {
  async function pathSeenBy(shell: string, timeoutMs = 30_000, path?: () => Promise<string>) {
    const out = mkdtempSync(join(tmpdir(), "relay-hostpath-"));
    dirs.push(out);
    const file = join(out, "path.txt");
    const launcher = hostLauncher({
      dir: join(out, "pty"),
      self: [process.execPath, join(import.meta.dir, "../src/cli.ts")],
      path: path ?? (() => readLoginPath(shell, timeoutMs).then(mergePath)),
    });
    const pane = await launcher.launch(["sh", "-c", `printf '%s' "$PATH" > "${file}"`], out, "h1");
    for (const end = Date.now() + 20_000; Date.now() < end && !existsSync(file); ) await Bun.sleep(25);
    await launcher.close(pane);
    return readFileSync(file, "utf8");
  }

  // The shell probe has its own tests above; here the path is given, so only the host launch is real.
  test("gets the directories the login shell adds", async () => {
    const seen = await pathSeenBy("", 0, async () => mergePath("/fake/bun/bin:/usr/bin"));
    expect(seen.split(":")).toContain("/fake/bun/bin");
  }, 30_000);

  test("falls back to the helper's PATH when the shell hangs", async () => {
    expect(await pathSeenBy(fakeShell("sleep 30").bin, 300)).toBe(CHILD_PATH);
  });
});
