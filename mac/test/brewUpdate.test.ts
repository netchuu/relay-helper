import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type BrewUpdateDeps,
  BrewUpdater,
  configCommand,
  DAY_MS,
  describeUpdates,
  findBrew,
  readCheck,
  type UpdateCheck,
  writeCheck,
} from "../src/daemon/brewUpdate.ts";

const DIR = join(process.env.RELAY_TEST_ROOT ?? "/tmp", `relay-brewupdate-${process.pid}`);
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

function setup(
  over: Partial<BrewUpdateDeps> & { outdated?: string; outdatedCode?: number; upgradeCode?: number } = {},
) {
  const cmds: string[][] = [];
  let saved: UpdateCheck | null = null;
  const deps: BrewUpdateDeps = {
    enabled: () => true,
    brew: () => "/opt/homebrew/bin/brew",
    run: async (cmd) => {
      cmds.push(cmd);
      if (cmd[1] === "outdated") return { code: over.outdatedCode ?? 0, out: over.outdated ?? "" };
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
  test("a newer release is upgraded", async () => {
    const t = setup({ outdated: "relay\n" });
    expect(await t.u.check()).toBe("newer");
    expect(t.cmds.map((c) => c.slice(1).join(" "))).toEqual([
      "outdated --formula --quiet netchuu/tap/relay",
      "upgrade netchuu/tap/relay",
    ]);
    expect(t.saved()?.outcome).toBe("newer");
  });

  test("already the latest: no upgrade", async () => {
    const t = setup({ outdated: "" });
    expect(await t.u.check()).toBe("latest");
    expect(t.cmds).toHaveLength(1);
  });

  test("a prompt or a working session holds the upgrade back and the next poll retries", async () => {
    let busy = true;
    const t = setup({ outdated: "relay\n", busy: () => busy });
    expect(await t.u.check()).toBe("busy");
    expect(t.cmds).toHaveLength(1);
    busy = false;
    expect(await t.u.check()).toBe("newer");

    const w = setup({ outdated: "relay\n", working: () => true });
    expect(await w.u.check()).toBe("busy");
    expect(w.cmds.some((c) => c[1] === "upgrade")).toBe(false);
  });

  test("a failed brew is noted and not retried until tomorrow", async () => {
    const t = setup({ outdated: "relay\n", upgradeCode: 1 });
    expect(await t.u.check()).toBe("failed");
    expect(await t.u.check()).toBeNull();
    const o = setup({ outdatedCode: 1 });
    expect(await o.u.check()).toBe("failed");
  });

  test("turned off: brew isn't run and nothing is recorded", async () => {
    const t = setup({ enabled: () => false });
    expect(await t.u.check()).toBe("off");
    expect(t.cmds).toHaveLength(0);
    expect(t.saved()).toBeNull();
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
