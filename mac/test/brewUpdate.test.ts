import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type BrewUpdateDeps,
  BrewUpdater,
  brewRun,
  configCommand,
  DAY_MS,
  describeUpdates,
  findBrew,
  joinOutput,
  readCheck,
  type UpdateCheck,
  UpdateLock,
  writeCheck,
} from "../src/daemon/brewUpdate.ts";

const DIR = join(process.env.RELAY_TEST_ROOT ?? "/tmp", `relay-brewupdate-${process.pid}`);
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

const CURRENT = '{"formulae":[],"casks":[]}';
const NEWER =
  '{"formulae":[{"name":"relay","installed_versions":["0.10.17"],"current_version":"0.10.18"}],"casks":[]}';

function setup(
  over: Partial<BrewUpdateDeps> & {
    outdated?: string;
    outdatedCode?: number;
    outdatedErr?: string;
    upgradeCode?: number;
  } = {},
) {
  const cmds: string[][] = [];
  let saved: UpdateCheck | null = null;
  const deps: BrewUpdateDeps = {
    enabled: () => true,
    brew: () => "/opt/homebrew/bin/brew",
    run: async (cmd) => {
      cmds.push(cmd);
      if (cmd[1] === "outdated")
        return { code: over.outdatedCode ?? 0, out: over.outdated ?? CURRENT, err: over.outdatedErr };
      return { code: over.upgradeCode ?? 0, out: "" };
    },
    busy: () => false,
    working: () => false,
    last: () => saved,
    save: (c) => {
      saved = c;
    },
    now: () => 10 * DAY_MS,
    ...over,
  };
  return { u: new BrewUpdater(deps), cmds, saved: () => saved };
}

describe("daily Homebrew update", () => {
  test("brew's notice on stderr doesn't break the JSON on stdout", async () => {
    const fakeBrew = join(DIR, "fake-brew.sh");
    mkdirSync(DIR, { recursive: true });
    writeFileSync(
      fakeBrew,
      `#!/bin/sh\nif [ "$1" = outdated ]; then echo '==> Auto-updated Homebrew!' >&2; echo '${NEWER}'; exit 1; fi\nexit 0\n`,
      { mode: 0o755 },
    );
    const t = setup({
      brew: () => fakeBrew,
      run: brewRun(async (cmd) => {
        const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
        const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
        return { code: await p.exited, out, err };
      }),
    });
    expect(await t.u.check()).toBe("newer");
    expect(t.saved()?.latest).toBe("0.10.18");
  });

  test("brewRun passes stdout and stderr on separately", async () => {
    const run = brewRun(async () => ({ code: 1, out: "{}", err: "notice" }));
    expect(await run(["brew"])).toEqual({ code: 1, out: "{}", err: "notice" });
  });

  test("a newer release is upgraded", async () => {
    const t = setup({ outdated: NEWER, outdatedCode: 1 });
    expect(await t.u.check()).toBe("newer");
    expect(t.cmds.map((c) => c.slice(1).join(" "))).toEqual([
      "outdated --formula --json=v2 netchuu/tap/relay",
      "upgrade netchuu/tap/relay",
    ]);
    expect(t.saved()).toEqual({ at: 10 * DAY_MS, outcome: "newer", latest: "0.10.18" });
  });

  test("already the latest: no upgrade", async () => {
    const t = setup({ outdated: CURRENT });
    expect(await t.u.check()).toBe("latest");
    expect(t.cmds).toHaveLength(1);
  });

  test("a prompt or a working session holds the upgrade back and the next poll retries", async () => {
    let busy = true;
    const t = setup({ outdated: NEWER, outdatedCode: 1, busy: () => busy });
    expect(await t.u.check()).toBe("busy");
    expect(t.cmds).toHaveLength(1);
    busy = false;
    expect(await t.u.check()).toBe("newer");

    const w = setup({ outdated: NEWER, outdatedCode: 1, working: () => true });
    expect(await w.u.check()).toBe("busy");
    expect(w.cmds.some((c) => c[1] === "upgrade")).toBe(false);
  });

  test("a failed brew is noted and not retried until tomorrow", async () => {
    const t = setup({ outdated: NEWER, outdatedCode: 1, upgradeCode: 1 });
    expect(await t.u.check()).toBe("failed");
    expect(await t.u.check()).toBeNull();
    const o = setup({ outdatedCode: 1 });
    expect(await o.u.check()).toBe("failed");
  });

  test("an untrusted tap is named, not called a failure", async () => {
    const err =
      "Error: Refusing to load formula netchuu/tap/relay from untrusted tap netchuu/tap.\nRun brew trust --formula netchuu/tap/relay";
    const t = setup({ outdated: "", outdatedCode: 1, outdatedErr: err });
    expect(await t.u.check()).toBe("untrusted");
    expect(t.saved()?.outcome).toBe("untrusted");
    expect(await t.u.check()).toBeNull();
    const text = describeUpdates(true, true, { at: 0, outcome: "untrusted" }, 3_600_000);
    expect(text.level).toBe("warn");
    expect(text.text).toContain("brew trust --formula netchuu/tap/relay");
    expect(text.text).not.toContain("failed");
  });

  test("an untrusted refusal from brew upgrade is named too", async () => {
    const t = setup({
      outdated: NEWER,
      outdatedCode: 1,
      run: async (cmd) =>
        cmd[1] === "outdated"
          ? { code: 1, out: NEWER }
          : { code: 1, out: "", err: "Error: Refusing to load formula x from untrusted tap y." },
    });
    expect(await t.u.check()).toBe("untrusted");
  });

  test("an answer that isn't brew's JSON counts as failed", async () => {
    const t = setup({ outdated: "relay\n" });
    expect(await t.u.check()).toBe("failed");
    expect(t.cmds).toHaveLength(1);
  });

  test("the latest release is saved, even when a prompt holds the upgrade back", async () => {
    const t = setup({ outdated: NEWER, outdatedCode: 1, busy: () => true });
    expect(await t.u.check()).toBe("busy");
    expect(t.saved()?.latest).toBe("0.10.18");
  });

  test("turned off: brew only looks, the newest release is saved and nothing is upgraded", async () => {
    let on = false;
    const t = setup({ enabled: () => on, outdated: NEWER, outdatedCode: 1 });
    expect(await t.u.check()).toBe("off");
    expect(t.cmds.map((c) => c[1])).toEqual(["outdated"]);
    expect(t.saved()).toEqual({ at: 10 * DAY_MS, outcome: "off", latest: "0.10.18" });
    expect(await t.u.check()).toBeNull();
    on = true;
    expect(await t.u.check()).toBe("newer");
  });

  test("a held lock skips the look, and it is released afterwards", async () => {
    const lock = new UpdateLock();
    const t = setup({ outdated: NEWER, outdatedCode: 1, lock });
    lock.take();
    expect(await t.u.check()).toBeNull();
    expect(t.cmds).toHaveLength(0);
    lock.release();
    expect(await t.u.check()).toBe("newer");
    expect(lock.take()).toBe(true);
  });

  test("brew's stdout and stderr both reach the fixing chat", () => {
    expect(joinOutput({ out: "==> Upgrading", err: "Error: locked" })).toBe("==> Upgrading\nError: locked");
    expect(joinOutput({ out: "", err: "Error: locked" })).toBe("Error: locked");
  });

  test("not a Homebrew install: skipped", async () => {
    const t = setup({ brew: () => null });
    expect(await t.u.check()).toBe("not-homebrew");
    expect(t.cmds).toHaveLength(0);
  });

  test("looks again only after a day", async () => {
    let now = 10 * DAY_MS;
    const t = setup({ now: () => now });
    expect(await t.u.check()).toBe("latest");
    now += DAY_MS - 1;
    expect(await t.u.check()).toBeNull();
    now += 1;
    expect(await t.u.check()).toBe("latest");
    expect(t.cmds).toHaveLength(2);
  });
});

describe("Homebrew detection", () => {
  test("finds brew beside a relay that lives in the Cellar, and skips other installs", () => {
    const cellar = join(DIR, "prefix", "Cellar", "relay", "1.0", "bin");
    const bin = join(DIR, "prefix", "bin");
    mkdirSync(cellar, { recursive: true });
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(cellar, "relay"), "");
    writeFileSync(join(bin, "brew"), "");
    symlinkSync(join(cellar, "relay"), join(bin, "relay"));
    expect(findBrew([join(bin, "relay")])).toBe(join(bin, "brew"));

    const other = join(DIR, "other");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "relay"), "");
    writeFileSync(join(other, "brew"), "");
    expect(findBrew([join(other, "relay"), join(DIR, "none", "relay")])).toBeNull();
  });
});

describe("relay config and doctor", () => {
  test("config shows and sets auto-update", () => {
    expect(configCommand([], true).lines).toEqual(["auto-update: on"]);
    expect(configCommand(["auto-update", "off"], true)).toEqual({
      lines: ["auto-update: off"],
      autoUpdate: false,
    });
    expect(configCommand(["auto-update", "maybe"], true).error).toBeDefined();
    expect(configCommand(["nope"], true).error).toBeDefined();
  });

  test("doctor says whether updates are on and when they last looked", () => {
    const now = 100 * 3_600_000;
    expect(describeUpdates(false, true, null, now).text).toContain("off");
    expect(describeUpdates(true, false, null, now).text).toContain("Homebrew installs");
    expect(describeUpdates(true, true, null, now).text).toContain("not checked yet");
    expect(describeUpdates(true, true, { at: now - 5 * 3_600_000, outcome: "latest" }, now).text).toContain(
      "5 h ago: already the latest",
    );
    expect(describeUpdates(true, true, { at: now, outcome: "failed" }, now).level).toBe("warn");
  });

  test("the last check survives a restart", () => {
    mkdirSync(DIR, { recursive: true });
    const p = join(DIR, "update-check.json");
    expect(readCheck(p)).toBeNull();
    writeCheck(p, { at: 5, outcome: "latest" });
    expect(readCheck(p)).toEqual({ at: 5, outcome: "latest" });
  });
});
