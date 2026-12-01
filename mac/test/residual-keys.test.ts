import { expect, test } from "bun:test";
import { tmuxKeyArgs } from "../src/daemon/inject.ts";
import { paneKeySteps } from "../src/daemon/paneTerminals.ts";
import { itermKeyScript } from "../src/platform/darwin.ts";
import { KEY_BYTES, type KeyName } from "../src/shell/ptyKeys.ts";

// The residual terminals (tmux, WezTerm, kitty, iTerm) press every key as its bytes in the one shared table.
const keys = Object.keys(KEY_BYTES) as KeyName[];
const hex = (key: KeyName) => [...Buffer.from(KEY_BYTES[key])].map((b) => b.toString(16).padStart(2, "0"));

test("tmux sends the table's bytes as hex keys, nothing else", () => {
  for (const key of keys)
    expect(tmuxKeyArgs("/tmp/s", "%1", key)).toEqual([
      "tmux",
      "-S",
      "/tmp/s",
      "send-keys",
      "-t",
      "%1",
      "-H",
      ...hex(key),
    ]);
});

test("WezTerm and kitty send the table's bytes unpasted", () => {
  for (const key of keys) {
    const wez = paneKeySteps({ kind: "wezterm", pane: "3", socket: null }, key);
    expect(wez).toHaveLength(1);
    expect(wez[0]?.stdin).toBe(KEY_BYTES[key]);
    expect(wez[0]?.args).toContain("--no-paste");
    const kitty = paneKeySteps({ kind: "kitty", listenOn: "unix:/tmp/kitty", windowId: "7" }, key);
    expect(kitty).toHaveLength(1);
    expect(kitty[0]?.stdin).toBe(KEY_BYTES[key]);
    expect(kitty[0]?.args).not.toContain("--bracketed-paste");
  }
});

test("iTerm writes the table's bytes with no Enter after", () => {
  for (const key of keys) {
    const script = itermKeyScript(key);
    const ids = [...KEY_BYTES[key]].map((c) => `(character id ${c.charCodeAt(0)})`).join(" & ");
    expect(script).toContain(`write text (${ids}) newline no`);
  }
});

test("the table has what stop-by-keys, the tasks panel and the mode switch need", () => {
  expect(keys.sort()).toEqual(["clear", "down", "enter", "escape", "shiftTab", "stash", "up", "x"]);
});
