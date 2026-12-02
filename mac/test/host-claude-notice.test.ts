import { expect, test } from "bun:test";
import { hostInfo, setClaudeNotice } from "../src/platform/index.ts";

test("the host info carries the Claude Code notice only while one is set", async () => {
  expect((await hostInfo()).claudeNotice).toBeUndefined();
  setClaudeNotice("Claude Code 2.1.200 is too old for Relay.");
  expect((await hostInfo()).claudeNotice).toBe("Claude Code 2.1.200 is too old for Relay.");
  setClaudeNotice(null);
  expect("claudeNotice" in (await hostInfo())).toBe(false);
});
