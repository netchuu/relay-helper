import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPLY_DATA_BYTES, RpcSchemas, STEP_RESULT_UNITS, StepResult } from "../../protocol/index.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { Registry } from "../src/daemon/registry.ts";
import { createRpc, type RpcDeps } from "../src/daemon/rpc.ts";

// step.result gives back the whole result of a step the helper cut, read from Claude Code's transcript.

const TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
const oldHome = process.env.HOME;
let home = "";
let rpc: ReturnType<typeof createRpc>;

const line = (entry: object) => `${JSON.stringify(entry)}\n`;
const call = (id: string) =>
  line({
    type: "assistant",
    uuid: `a-${id}`,
    message: { content: [{ type: "tool_use", id, name: "mcp__render__list_logs", input: {} }] },
  });
const result = (id: string, content: unknown) =>
  line({
    type: "user",
    uuid: `u-${id}`,
    message: { content: [{ type: "tool_result", tool_use_id: id, content }] },
  });

beforeAll(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "relay-step-result-")));
  process.env.HOME = home;
  const dir = join(home, ".claude", "projects", "-work");
  mkdirSync(dir, { recursive: true });
  const long = `${Array.from({ length: 400 }, (_, i) => `row ${i} ${"x".repeat(40)}`).join("\n")}\nTHE-END ${TOKEN}`;
  const huge = `${"é😀".repeat(STEP_RESULT_UNITS)}\nHUGE-END`;
  const transcript = join(dir, "s-long.jsonl");
  writeFileSync(
    transcript,
    call("toolu_long") +
      result("toolu_long", [{ type: "text", text: long }]) +
      call("toolu_huge") +
      result("toolu_huge", huge) +
      call("toolu_open"),
  );
  const filler = line({ type: "user", uuid: "f", message: { content: "y".repeat(1024 * 1024) } });
  const older = join(dir, "s-old.jsonl");
  writeFileSync(
    older,
    call("toolu_old") +
      result("toolu_old", "OLD-RESULT") +
      filler.repeat(7) +
      call("toolu_new") +
      result("toolu_new", "NEW-RESULT"),
  );
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  registry.touch("s-long", { cwd: "/work", transcript });
  registry.touch("s-old", { cwd: "/work", transcript: older });
  registry.touch("s-none", { cwd: "/work" });
  rpc = createRpc({
    db,
    events,
    registry,
    broker: { hasOpen: () => false },
    config: {},
  } as unknown as RpcDeps);
});

afterAll(() => {
  process.env.HOME = oldHome;
  rmSync(home, { recursive: true, force: true });
});

const ask = async (sessionId: string, stepId: string) =>
  (await rpc("step.result", RpcSchemas["step.result"].parse({ sessionId, stepId }), "p")) as {
    result?: unknown;
    error?: { code: string };
  };

test("the whole result comes back, to its last line, with a secret redacted", async () => {
  const out = await ask("s-long", "toolu_long");
  const text = StepResult.parse(out.result).text;
  expect(text).toContain("row 399");
  expect(text).toContain("THE-END");
  expect(text).not.toContain(TOKEN);
  expect(StepResult.parse(out.result).truncated).toBeUndefined();
});

test("a step from before the last 6 MB of the transcript still comes back", async () => {
  expect(StepResult.parse((await ask("s-old", "toolu_old")).result).text).toBe("OLD-RESULT");
  expect(StepResult.parse((await ask("s-old", "toolu_new")).result).text).toBe("NEW-RESULT");
  expect((await ask("s-old", "toolu_missing")).error?.code).toBe("not_found");
});

test("an unknown step, a step without a result, an unknown session and a session without a transcript are not found", async () => {
  for (const [session, step] of [
    ["s-long", "toolu_missing"],
    ["s-long", "toolu_open"],
    ["nope", "toolu_long"],
    ["s-none", "toolu_long"],
  ] as const)
    expect((await ask(session, step)).error?.code).toBe("not_found");
});

test("a result over the cap is cut with a note saying how much was left out, and still fits a reply", async () => {
  const out = await ask("s-long", "toolu_huge");
  const res = StepResult.parse(out.result);
  expect(res.truncated).toBe(true);
  expect(res.text.length).toBeLessThanOrEqual(STEP_RESULT_UNITS);
  expect(res.total).toBeGreaterThan(STEP_RESULT_UNITS);
  expect(res.note).toContain("first");
  expect(res.text).not.toContain("HUGE-END");
  expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThan(REPLY_DATA_BYTES);
});

test("the request is refused without a step id", () => {
  expect(RpcSchemas["step.result"].safeParse({ sessionId: "s", stepId: "" }).success).toBe(false);
});
