import { afterAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appTargetFor, setProcsForTests, typeIntoTerminalApp } from "../src/platform/darwin.ts";
import type { Proc } from "../src/platform/foreground.ts";
import { duplicateIterms, itermFor } from "../src/platform/itermInstance.ts";

const proc = (pid: number, ppid: number, tty: string, command: string): Proc => ({
  pid,
  ppid,
  pgid: pid,
  tpgid: 0,
  tty,
  command,
});

const USER = "/Users/me/Applications/iTerm.app";
const SYSTEM = "/Applications/iTerm.app";

/** Two iTerm2 copies; the user's holds ttys003, the empty system one holds nothing. */
const twoCopies = (): Proc[] => [
  proc(1, 0, "??", "/sbin/launchd"),
  proc(100, 1, "??", `${SYSTEM}/Contents/MacOS/iTerm2`),
  proc(200, 1, "??", `${USER}/Contents/MacOS/iTerm2 -psn_0_12345`),
  proc(210, 200, "??", "/Users/me/Library/Application Support/iTerm2/iTermServer-3.7.9 /tmp/sock"),
  proc(220, 210, "ttys003", "login -pf me"),
  proc(230, 220, "ttys003", "-zsh"),
  proc(240, 230, "ttys003", "claude"),
];

test("the copy that is an ancestor of the tty gets the script, not the empty one", () => {
  expect(itermFor(twoCopies(), "/dev/ttys003")).toEqual({ app: USER });
});

test("the other copy owns its own tabs", () => {
  const procs = [...twoCopies(), proc(110, 100, "ttys009", "-zsh")];
  expect(itermFor(procs, "/dev/ttys009")).toEqual({ app: SYSTEM });
  expect(itermFor(procs, "ttys003")).toEqual({ app: USER });
});

test("an app path with spaces is read whole", () => {
  const app = "/Users/me/My Apps/iTerm.app";
  const procs = [proc(5, 1, "??", `${app}/Contents/MacOS/iTerm2`), proc(6, 5, "ttys001", "-zsh")];
  expect(itermFor(procs, "/dev/ttys001")).toEqual({ app });
});

test("a tty no copy owns goes to the only copy running, and to none of two", () => {
  const one = [proc(100, 1, "??", `${SYSTEM}/Contents/MacOS/iTerm2`), proc(300, 1, "ttys020", "-zsh")];
  expect(itermFor(one, "/dev/ttys020")).toEqual({ app: SYSTEM });
  expect(itermFor([...twoCopies(), proc(300, 1, "ttys020", "-zsh")], "/dev/ttys020")).toEqual({
    ambiguous: [SYSTEM, USER],
  });
});

test("no iTerm2 running", () => {
  expect(itermFor([proc(1, 0, "??", "/sbin/launchd")], "/dev/ttys003")).toEqual({ none: true });
});

test("two copies are reported, one is not", () => {
  expect(duplicateIterms(twoCopies())).toEqual([SYSTEM, USER]);
  expect(duplicateIterms(twoCopies().slice(0, 2))).toEqual([]);
});

test("the helper gives osascript the owning copy's path first", async () => {
  const bin = mkdtempSync(join(tmpdir(), "relay-fake-osascript-"));
  const argsFile = join(bin, "args");
  writeFileSync(join(bin, "osascript"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\nprintf ok\n`);
  chmodSync(join(bin, "osascript"), 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  setProcsForTests(async () => twoCopies());
  try {
    expect(await typeIntoTerminalApp("iterm", "/dev/ttys003", "hi")).toBe(true);
    const args = readFileSync(argsFile, "utf8").split("\n");
    expect(args.slice(-4, -1)).toEqual([USER, "/dev/ttys003", "hi"]);
    expect(await appTargetFor("/dev/ttys777", async () => twoCopies())).toBeNull();
  } finally {
    process.env.PATH = oldPath;
    setProcsForTests(null);
  }
});

beforeEach(() => setProcsForTests(null));
afterAll(() => setProcsForTests(null));
