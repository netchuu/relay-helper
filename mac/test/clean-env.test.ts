import { expect, test } from "bun:test";

test("tests ignore the session variables of the terminal they run in", async () => {
  const proc = Bun.spawn(["bun", "test", "mac/test/pty-wrap.test.ts", "--timeout", "120000"], {
    cwd: `${import.meta.dir}/../..`,
    env: {
      ...process.env,
      RELAY_PTY: "/tmp/outer.sock",
      RELAY_PTY_TOKEN: "outer-token",
      RELAY_INTERNAL: "1",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  expect(await proc.exited, out + err).toBe(0);
}, 150000);
