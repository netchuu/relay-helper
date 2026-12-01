import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// `relay send` against a fake daemon socket in a temp RELAY_HOME (never the real one).
const home = mkdtempSync("/tmp/rl-send-");
const calls: { method: string; params: { sessionId?: string; includeEnded?: boolean } }[] = [];
let server: ReturnType<typeof Bun.serve>;

const live = [{ id: "s_live1", name: "api" }];
const ended = [
  { id: "s_live1", name: "api" },
  { id: "s_old111", name: "docs" },
  { id: "s_old222", name: "notes" },
];

beforeAll(() => {
  server = Bun.serve({
    unix: join(home, "hook.sock"),
    async fetch(req) {
      const { method, params } = (await req.json()) as (typeof calls)[number];
      calls.push({ method, params });
      if (method === "sessions.list") return Response.json({ result: params.includeEnded ? ended : live });
      if (method === "session.send" && params.sessionId === "s_old111")
        return Response.json({ error: { code: "no_terminal", message: "ended", canResume: true } });
      if (method === "session.send") return Response.json({ result: { via: "terminal" } });
      return Response.json({ result: {} });
    },
  });
});

afterAll(() => {
  server.stop(true);
  rmSync(home, { recursive: true, force: true });
});

async function relaySend(...args: string[]) {
  calls.length = 0;
  const proc = Bun.spawn(["bun", join(import.meta.dir, "../src/cli.ts"), "send", ...args], {
    env: { ...process.env, RELAY_HOME: home },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const methods = calls.map((c) => c.method);
  return { out, err, code, methods, sent: calls.filter((c) => c.method === "session.send") };
}

test("a live session wins and ended chats are not even listed", async () => {
  const r = await relaySend("api", "hello");
  expect(r.code).toBe(0);
  expect(r.sent.map((c) => c.params.sessionId)).toEqual(["s_live1"]);
  expect(calls.some((c) => c.params.includeEnded)).toBe(false);
});

test("an ended chat is found when nothing live matches, and resumed on canResume", async () => {
  const r = await relaySend("docs", "hello");
  expect(r.code).toBe(0);
  expect(r.out).toContain("continued in a terminal");
  expect(r.methods.filter((m) => m === "session.resume")).toHaveLength(1);
});

test("two ended chats on one prefix are ambiguous and nothing is sent", async () => {
  const r = await relaySend("s_old", "hello");
  expect(r.code).not.toBe(0);
  expect(r.err).toContain("ambiguous");
  expect(r.sent).toHaveLength(0);
});

test("a target matching nothing says so and resumes nothing", async () => {
  const r = await relaySend("zzz", "hello");
  expect(r.code).not.toBe(0);
  expect(r.err).toContain("no such session");
  expect(r.methods).not.toContain("session.resume");
});

test("--attach to an ended chat is refused, not resumed", async () => {
  const file = join(home, "note.txt");
  writeFileSync(file, "x");
  const r = await relaySend("docs", "--attach", file, "hi");
  expect(r.code).not.toBe(0);
  expect(r.methods).not.toContain("session.resume");
});
