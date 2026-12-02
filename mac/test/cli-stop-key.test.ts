import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

// `relay stop` and `relay key` against a fake daemon socket in a temp RELAY_HOME (never the real one).
const home = mkdtempSync("/tmp/rl-stopkey-");
const calls: { method: string; params: Record<string, unknown> }[] = [];
let server: ReturnType<typeof Bun.serve>;
let interrupt: unknown = { result: { via: "tmux", turnId: "t_1" } };

beforeAll(() => {
  server = Bun.serve({
    unix: join(home, "hook.sock"),
    async fetch(req) {
      const { method, params } = (await req.json()) as (typeof calls)[number];
      calls.push({ method, params });
      if (method === "sessions.list")
        return Response.json({
          result: [
            { id: "s_aaa111", name: "api" },
            { id: "s_aaa222", name: "web" },
          ],
        });
      if (method === "session.interrupt") return Response.json(interrupt);
      if (method === "session.key") return Response.json({ result: { via: "pty" } });
      return Response.json({ result: {} });
    },
  });
});

afterAll(() => {
  server.stop(true);
  rmSync(home, { recursive: true, force: true });
});

async function relay(...args: string[]) {
  calls.length = 0;
  const proc = Bun.spawn(["bun", join(import.meta.dir, "../src/cli.ts"), ...args], {
    env: { ...process.env, RELAY_HOME: home },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { out, err, code, methods: calls.map((c) => c.method) };
}

test("stop sends session.interrupt and prints the route and the turn", async () => {
  const r = await relay("stop", "api");
  expect(r.code).toBe(0);
  expect(r.out).toBe("stopped via tmux, turn t_1 ended\n");
  expect(calls.find((c) => c.method === "session.interrupt")?.params).toEqual({ sessionId: "s_aaa111" });
});

test("stop says when the answer is only a request", async () => {
  interrupt = { result: { via: "message", turnId: null } };
  const r = await relay("stop", "web");
  expect(r.out).toContain("asked via message");
  expect(r.out).not.toContain("stopped");
  interrupt = { result: { via: "tmux", turnId: "t_1" } };
});

test("a daemon refusal is printed and the exit code is not 0", async () => {
  interrupt = { error: { code: "conflict", message: "nothing to stop: the session isn't working" } };
  const r = await relay("stop", "api");
  expect(r.code).not.toBe(0);
  expect(r.err).toContain("conflict: nothing to stop");
  interrupt = { result: { via: "tmux", turnId: "t_1" } };
});

test("stop with an ambiguous or unknown session sends nothing", async () => {
  for (const [target, text] of [
    ["s_aaa", "ambiguous"],
    ["zzz", "no such session"],
  ] as const) {
    const r = await relay("stop", target);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain(text);
    expect(r.methods).not.toContain("session.interrupt");
  }
});

test("key presses the named key and prints the route", async () => {
  const r = await relay("key", "api", "shiftTab");
  expect(r.code).toBe(0);
  expect(r.out).toBe("pressed shiftTab via pty\n");
  expect(calls.find((c) => c.method === "session.key")?.params).toEqual({
    sessionId: "s_aaa111",
    key: "shiftTab",
  });
});

test("key refuses an unknown key before asking the daemon", async () => {
  const r = await relay("key", "api", "f13");
  expect(r.code).not.toBe(0);
  expect(r.err).toContain("usage: relay key");
  expect(r.methods).toEqual([]);
});
