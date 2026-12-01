import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lockDaemon } from "../src/daemon/lock.ts";

test("the second daemon to ask for the lock is refused, before any socket exists", () => {
  const dir = mkdtempSync(join(process.env.RELAY_TEST_ROOT ?? tmpdir(), "relay-lock-"));
  try {
    const path = join(dir, "daemon.lock");
    expect(lockDaemon(path)).toBe("held");
    expect(lockDaemon(path)).toBe("other");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
