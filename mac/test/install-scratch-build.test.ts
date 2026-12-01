import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isScratchBuild, realHomeDir, scratchBuildRefusal } from "../src/install.ts";

const base = {
  command: "install" as const,
  scratch: true,
  home: "/Users/someone",
  realHome: "/Users/someone",
  touchesService: false,
  allowed: false,
};

describe("a build that isn't the installed one", () => {
  test("is refused on the real home", () => {
    expect(scratchBuildRefusal(base)).toContain("--allow-real-home");
    expect(scratchBuildRefusal({ ...base, command: "uninstall" })).toContain("relay uninstall");
  });

  test("is allowed on a temporary home without the service", () => {
    expect(scratchBuildRefusal({ ...base, home: "/tmp/scratch" })).toBeNull();
  });

  test("is refused when it would change the login item, even on a temporary home", () => {
    expect(scratchBuildRefusal({ ...base, home: "/tmp/scratch", touchesService: true })).toContain(
      "login item",
    );
  });

  test("an unknown real home counts as the real one", () => {
    expect(scratchBuildRefusal({ ...base, home: "/tmp/scratch", realHome: "" })).not.toBeNull();
  });

  test("runs with --allow-real-home", () => {
    expect(scratchBuildRefusal({ ...base, allowed: true })).toBeNull();
  });

  test("the installed release binary is never refused", () => {
    expect(scratchBuildRefusal({ ...base, scratch: false, touchesService: true })).toBeNull();
  });
});

describe("telling a scratch build from the installed one", () => {
  test("bun running the source is a scratch build", () => {
    expect(isScratchBuild("/opt/homebrew/bin/bun")).toBe(true);
  });

  test("a binary in a checkout's mac/bin is, one elsewhere isn't", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-scratch-")));
    mkdirSync(join(root, "mac/bin"), { recursive: true });
    mkdirSync(join(root, "mac/src/hook"), { recursive: true });
    writeFileSync(join(root, "mac/src/hook/client.ts"), "");
    writeFileSync(join(root, "mac/bin/relay"), "");
    mkdirSync(join(root, "elsewhere/bin"), { recursive: true });
    writeFileSync(join(root, "elsewhere/bin/relay"), "");
    expect(isScratchBuild(resolve(root, "mac/bin/relay"))).toBe(true);
    expect(isScratchBuild(resolve(root, "elsewhere/bin/relay"))).toBe(false);
  });
});

describe("the command", () => {
  test("the real home ignores HOME", () => {
    const saved = process.env.HOME;
    process.env.HOME = "/tmp/not-the-real-home";
    try {
      expect(realHomeDir()).not.toBe("/tmp/not-the-real-home");
    } finally {
      process.env.HOME = saved;
    }
  });

  const run = (home: string, args: string[]) =>
    Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli.ts"), ...args], {
      env: { ...process.env, HOME: home, RELAY_HOME: join(home, ".relay") },
    });

  test("on a temporary home it runs without --allow-real-home", () => {
    const home = mkdtempSync(join(tmpdir(), "relay-scratch-home-"));
    const r = run(home, ["uninstall", "--no-service"]);
    expect(r.stderr.toString()).not.toContain("--allow-real-home");
  });
});
