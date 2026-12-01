import { expect, test } from "bun:test";
import { waitForHelper } from "./support/helper-start.ts";

test("a helper that exits before its socket exists fails at once and says so", async () => {
  const proc = Bun.spawn(["bun", "-e", "process.exit(3)"], { stdout: "ignore", stderr: "ignore" });
  await proc.exited;
  const t0 = Date.now();
  await expect(waitForHelper(proc, "/tmp/relay-no-such/hook.sock", 5_000)).rejects.toThrow(
    /exited \(code 3\) before/,
  );
  expect(Date.now() - t0).toBeLessThan(4_000);
});

test("a helper that stays up but never answers times out saying it is still running", async () => {
  await expect(waitForHelper({ exitCode: null }, "/tmp/relay-no-such/hook.sock", 200)).rejects.toThrow(
    /still running but did not answer/,
  );
});
