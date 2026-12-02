import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RelayEvent } from "../../protocol/index.ts";
import { openDb, setSetting } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { HookHandler } from "../src/daemon/hooks.ts";
import { PresenceMonitor } from "../src/daemon/presence.ts";
import { Registry } from "../src/daemon/registry.ts";
import { createRpc, type RpcDeps } from "../src/daemon/rpc.ts";
import { SentMessages } from "../src/daemon/sentMessages.ts";
import { fakeLauncher, PROMPT } from "./support/terminals.ts";

const root = mkdtempSync(join(tmpdir(), "relay-start-presence-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function setup(delay = 0, launchError?: Error) {
  const term = fakeLauncher([{ screen: PROMPT }], { launchDelayMs: delay, launchError });
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  const work = join(mkdtempSync(join(root, "work-")), "a");
  mkdirSync(work, { recursive: true });
  db.query(
    "INSERT INTO sessions (id, cwd, project, status, started_at, updated_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run("old", work, "proj", "ended", 0, 1000, 1000);
  // Presence mode "auto", Mac idle past idleAwaySeconds: the user is away with the phone.
  setSetting(db, "presence.mode", "auto");
  const presence = new PresenceMonitor(db, events, 120);
  (presence as unknown as { state: unknown }).state = {
    mode: "auto",
    present: false,
    idleSeconds: 600,
    locked: false,
  };
  let calls = 0;
  const real = presence.noteLocalActivity.bind(presence);
  presence.noteLocalActivity = () => {
    calls++;
    real();
  };
  const sent = new SentMessages(undefined, undefined, undefined, db);
  const rpc = createRpc({
    db,
    sent,
    events,
    registry,
    claudeBin: "/bin/claude",
    terminal: term.launcher,
  } as unknown as RpcDeps);
  const hooks = new HookHandler({
    sent,
    db,
    events,
    registry,
    broker: { settleFromSessionEvent() {}, hasOpen: () => false, listOpen: () => [] },
    presence,
    config: { previewChars: 600 },
  } as unknown as ConstructorParameters<typeof HookHandler>[0]);
  const seen: RelayEvent[] = [];
  events.subscribe((e) => seen.push(e));
  const cmd = () => term.ran[0]?.cmd ?? [];
  const startedId = () => cmd()[cmd().indexOf("--session-id") + 1] ?? "";
  const submit = (prompt: string, session = startedId()) =>
    hooks.handle(
      {
        env: {},
        payload: { hook_event_name: "UserPromptSubmit", session_id: session, cwd: work, prompt },
      } as never,
      new AbortController().signal,
    );
  return { rpc, work, startedId, presence, seen, submit, calls: () => calls };
}

const changed = (seen: RelayEvent[]) => seen.filter((e) => e.type === "presence.changed");

test("the first message of a phone-started session is not Mac activity", async () => {
  const s = setup();
  const text = "Fix the cart";
  const res = (await s.rpc("session.start", { directory: s.work, text }, "device:test")) as {
    result: { sessionId: string };
  };
  expect(res.result.sessionId).toBe(s.startedId());
  await s.submit(text);
  expect(s.calls()).toBe(0);
  expect(s.presence.get().present).toBe(false);
  expect(changed(s.seen)).toEqual([]);
});

test("the same holds when the hook arrives before session.start returns", async () => {
  const s = setup(1000);
  const text = "Fix the cart";
  const started = s.rpc("session.start", { directory: s.work, text }, "device:test");
  await Bun.sleep(300);
  await s.submit(text);
  await started;
  expect(s.calls()).toBe(0);
  expect(s.presence.get().present).toBe(false);
  expect(changed(s.seen)).toEqual([]);
  // The first message was used up: the next prompt in that session is typed at the Mac.
  await s.submit("Now something else");
  expect(s.calls()).toBe(1);
});

test("a prompt typed at the Mac afterwards still counts as Mac activity", async () => {
  const s = setup();
  await s.rpc("session.start", { directory: s.work, text: "Fix the cart" }, "device:test");
  await s.submit("Fix the cart");
  expect(s.calls()).toBe(0);
  await s.submit("Also the header");
  expect(s.calls()).toBe(1);
  expect(s.presence.get().present).toBe(true);
  expect(changed(s.seen).length).toBe(1);
});

test("a launch that failed drops its entry at once", async () => {
  const s = setup(0, new Error("no host"));
  const text = "Fix the cart";
  const res = (await s.rpc("session.start", { directory: s.work, text }, "device:test")) as {
    error?: { code: string };
  };
  expect(res.error?.code).toBe("unavailable");
  await s.submit(text, "other-session");
  expect(s.calls()).toBe(1);
});
