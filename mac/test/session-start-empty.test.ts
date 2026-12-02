import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostInfo, RpcSchemas, type Session, SessionStarted } from "../../protocol/index.ts";
import { type DB, openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { Registry } from "../src/daemon/registry.ts";
import { createRpc, type RpcDeps } from "../src/daemon/rpc.ts";
import { hostInfo, setCanStartSessions } from "../src/platform/index.ts";
import { fakeLauncher } from "./support/terminals.ts";

const root = mkdtempSync(join(tmpdir(), "relay-start-empty-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let db: DB;
let rpc: ReturnType<typeof createRpc>;
let term: ReturnType<typeof fakeLauncher>;
let dir: string;
let upserts: Session[];

beforeEach(() => {
  db = openDb(":memory:");
  const events = new EventLog(db);
  upserts = [];
  events.subscribe((e) => {
    if (e.type === "session.upsert") upserts.push(e.session);
  });
  term = fakeLauncher();
  dir = mkdtempSync(join(root, "work-"));
  db.query(
    "INSERT INTO sessions (id, cwd, project, status, started_at, updated_at, ended_at) VALUES ('old', ?, 'proj', 'ended', 1, 2, 2)",
  ).run(dir);
  rpc = createRpc({
    db,
    events,
    registry: new Registry(db, events),
    claudeBin: "/bin/claude",
    terminal: term.launcher,
  } as unknown as RpcDeps);
});

const call = (params: unknown) => rpc("session.start", params, "device:test");
const argv = () => (term.ran[0]?.cmd ?? []).slice(1);
const listed = async (id: string) =>
  ((await rpc("sessions.list", {}, "device:test")) as { result: Session[] }).result.find((s) => s.id === id);
const started = async (params: unknown) =>
  SessionStarted.parse(((await call(params)) as { result: unknown }).result);

describe("session.start without a first message", () => {
  test("starts an empty session: no prompt on the command line", async () => {
    const { sessionId } = await started({ directory: dir });
    expect(argv()).toEqual(["--session-id", sessionId]);
    const s = await listed(sessionId);
    expect(s?.kind).toBe("interactive");
    expect(s?.cwd).toBe(dir);
  });

  test("a name from the phone shows as the session's name", async () => {
    const { sessionId } = await started({ directory: dir, name: "  Coupon fix  " });
    expect(argv()).toEqual(["--session-id", sessionId]);
    expect((await listed(sessionId))?.name).toBe("Coupon fix");
    expect(upserts.at(-1)?.name).toBe("Coupon fix");
  });

  test("a name works with a first message too", async () => {
    const { sessionId } = await started({ directory: dir, text: "hi", name: "Coupon fix" });
    expect(argv()).toEqual(["--session-id", sessionId, "--", "hi"]);
    expect((await listed(sessionId))?.name).toBe("Coupon fix");
  });

  test("a name that shows nothing is no name", async () => {
    const { sessionId } = await started({ directory: dir, name: " \u200b " });
    expect((await listed(sessionId))?.name ?? "").toBe("");
  });

  test("a name over one line or too long is refused by the schema", () => {
    const schema = RpcSchemas["session.start"];
    expect(schema.safeParse({ directory: dir, name: "a\nb" }).success).toBe(false);
    expect(schema.safeParse({ directory: dir, name: "x".repeat(61) }).success).toBe(false);
    expect(schema.safeParse({ directory: dir, name: null }).success).toBe(true);
  });

  test("a blank message is still refused, and an unknown folder too", async () => {
    const code = async (params: unknown) => ((await call(params)) as { error: { code: string } }).error.code;
    expect(await code({ directory: dir, text: "  " })).toBe("bad_request");
    expect(await code({ directory: join(dir, "nope") })).toBe("not_found");
    expect(term.ran).toEqual([]);
  });
});

describe("the command and the capability", () => {
  test("HostInfo says canStartEmpty with canStartSessions, and an older host leaves it out", async () => {
    setCanStartSessions(false);
    expect("canStartEmpty" in (await hostInfo())).toBe(false);
    setCanStartSessions(true);
    expect(HostInfo.parse(await hostInfo()).canStartEmpty).toBe(true);
    setCanStartSessions(false);
    const f = JSON.parse(readFileSync(join(import.meta.dir, "../../protocol/fixtures/start.json"), "utf8"));
    expect(HostInfo.parse(f.host).canStartEmpty).toBe(true);
    expect("canStartEmpty" in HostInfo.parse(f.hostOlder)).toBe(false);
    expect(RpcSchemas["session.start"].parse(f.paramsEmpty)).toEqual({
      directory: "/Users/me/Projects/web-shop",
      name: "Coupon fix",
    });
    expect(RpcSchemas["session.start"].parse(f.paramsEmptyUnnamed).name).toBeUndefined();
  });
});
