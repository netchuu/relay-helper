import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatList, ChatOpened, RpcSchemas } from "../../protocol/index.ts";
import type { RelayConfig } from "../src/config.ts";
import { Broker } from "../src/daemon/broker.ts";
import { chatFile } from "../src/daemon/chats.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { HookHandler } from "../src/daemon/hooks.ts";
import type { PresenceMonitor } from "../src/daemon/presence.ts";
import { Registry } from "../src/daemon/registry.ts";
import { createRpc, type RpcDeps } from "../src/daemon/rpc.ts";
import { resumeCommand } from "../src/daemon/startSession.ts";
import type { TerminalLauncher, TerminalPane } from "../src/daemon/terminalHost.ts";
import { PROMPT } from "./support/terminals.ts";

// `/resume` from the phone: the past chats of the open session's folder (read from Claude Code's transcripts), and continuing one.

const root = mkdtempSync(join(tmpdir(), "relay-chats-"));
const realHome = process.env.HOME;
afterAll(() => {
  process.env.HOME = realHome;
  rmSync(root, { recursive: true, force: true });
});

const PANE: TerminalPane = { id: "abc12345", socket: "/tmp/relay-test.sock", token: "tok", pid: 4242 };
const id = (n: number) => `${String(n).padStart(8, "0")}-1111-2222-3333-444455556666`;

let home: string;
let cwd: string;
let folder: string;
let registry: Registry;
let hooks: HookHandler;
let ran: { cmd: string[]; cwd: string }[];
let screen: string;
let rpc: ReturnType<typeof createRpc>;

const launcher: TerminalLauncher = {
  launch: async (cmd, where) => {
    ran.push({ cmd, cwd: where });
    return PANE;
  },
  look: async () => ({ screen, exited: false }),
  close: async () => {},
  release: async () => {},
};

beforeEach(() => {
  home = mkdtempSync(join(root, "home-"));
  process.env.HOME = home;
  cwd = join(root, `project-${Math.random().toString(36).slice(2)}`);
  mkdirSync(cwd, { recursive: true });
  folder = join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9-]/g, "-"));
  mkdirSync(folder, { recursive: true });
  const db = openDb(":memory:");
  const events = new EventLog(db);
  registry = new Registry(db, events);
  registry.touch("current", { cwd });
  hooks = new HookHandler({
    db,
    events,
    registry,
    broker: new Broker(db, events),
    presence: { noteLocalActivity() {} } as unknown as PresenceMonitor,
    config: { previewChars: 600 } as RelayConfig,
  });
  ran = [];
  screen = PROMPT;
  rpc = createRpc({
    db,
    events,
    registry,
    claudeBin: "/bin/claude",
    terminal: launcher,
  } as unknown as RpcDeps);
});

const user = (text: string, at: string, extra: object = {}) =>
  JSON.stringify({ type: "user", timestamp: at, message: { role: "user", content: text }, ...extra });
const assistant = (text: string, at: string) =>
  JSON.stringify({
    type: "assistant",
    timestamp: at,
    message: { role: "assistant", content: [{ type: "text", text }] },
  });

/** A chat file: `lines` are its entries; `at` is the time of its last one. */
function chat(n: number, lines: string[], at: string) {
  const path = join(folder, `${id(n)}.jsonl`);
  writeFileSync(path, `${lines.join("\n")}\n`);
  return path;
}

const at = (day: number) => `2026-11-${String(day).padStart(2, "0")}T10:00:00.000Z`;
const call = (method: string, params: unknown) => rpc(method, params, "device:test") as Promise<any>;
const list = async (extra: object = {}) =>
  ChatList.parse((await call("session.chats", { sessionId: "current", ...extra })).result);

describe("session.chats", () => {
  test("lists the newest first, with a title, a time and a message count", async () => {
    chat(1, [user("Fix the cart total", at(1)), assistant("Done.", at(1))], at(1));
    chat(
      2,
      [
        user("Add a dark mode", at(3)),
        JSON.stringify({ type: "ai-title", aiTitle: "Dark mode for the cart" }),
        assistant("Added.", at(3)),
        user("Thanks", at(3)),
      ],
      at(3),
    );
    chat(3, [user("Rename the button", at(2)), assistant("Renamed.", at(2))], at(2));
    const { chats, more } = await list();
    expect(chats.map((c) => c.id)).toEqual([id(2), id(3), id(1)]);
    expect(chats[0]).toEqual({
      id: id(2),
      title: "Dark mode for the cart",
      updatedAt: Date.parse(at(3)),
      messages: 3,
    });
    expect(chats[2]?.title).toBe("Fix the cart total");
    expect(more).toBeUndefined();
  });

  test("a name given with /rename wins over the generated one, and the last of each counts", async () => {
    chat(
      1,
      [
        user("Start", at(1)),
        JSON.stringify({ type: "ai-title", aiTitle: "Old generated" }),
        JSON.stringify({ type: "custom-title", customTitle: "Checkout work" }),
        JSON.stringify({ type: "ai-title", aiTitle: "Newer generated" }),
      ],
      at(1),
    );
    expect((await list()).chats[0]?.title).toBe("Checkout work");
  });

  test("leaves out what Claude Code inserted itself, and chats with nothing said", async () => {
    chat(
      1,
      [
        user("<command-name>/clear</command-name>", at(1)),
        user("Real question", at(1)),
        user("hook text", at(1), { isMeta: true }),
        user("agent chatter", at(1), { isSidechain: true }),
        assistant("Answer", at(1)),
      ],
      at(1),
    );
    chat(2, [JSON.stringify({ type: "mode", mode: "normal" })], at(2));
    const { chats } = await list();
    expect(chats.map((c) => [c.title, c.messages])).toEqual([["Real question", 2]]);
  });

  test("a first prompt of only IDE context doesn't name the chat; the next prompt does", async () => {
    chat(
      1,
      [user("<ide_opened_file>The user opened a.ts</ide_opened_file>", at(1)), user("Fix the bug", at(1))],
      at(1),
    );
    expect((await list()).chats.map((c) => c.title)).toEqual(["Fix the bug"]);
  });

  test("an empty folder, and a folder Claude Code never wrote, give an empty list", async () => {
    expect((await list()).chats).toEqual([]);
    rmSync(folder, { recursive: true });
    expect((await list()).chats).toEqual([]);
  });

  test("a broken line is skipped, a file with nothing readable is left out", async () => {
    chat(1, ["{not json", user("Still here", at(1)), "null", "[1]", assistant("Yes", at(1))], at(1));
    chat(2, ["{broken", "also broken"], at(2));
    writeFileSync(join(folder, "notes.txt"), "not a chat");
    writeFileSync(join(folder, "not-a-uuid.jsonl"), user("x", at(1)));
    const { chats } = await list();
    expect(chats.map((c) => [c.id, c.messages])).toEqual([[id(1), 2]]);
  });

  test("search keeps chats whose title or first message holds the text, in any case", async () => {
    chat(1, [user("Fix the CART total", at(1)), assistant("ok", at(1))], at(1));
    chat(
      2,
      [user("Something else", at(2)), JSON.stringify({ type: "ai-title", aiTitle: "Dark mode" })],
      at(2),
    );
    chat(3, [user("Unrelated", at(3)), assistant("ok", at(3))], at(3));
    expect((await list({ query: "cart" })).chats.map((c) => c.id)).toEqual([id(1)]);
    expect((await list({ query: "DARK" })).chats.map((c) => c.id)).toEqual([id(2)]);
    expect((await list({ query: "something" })).chats.map((c) => c.id)).toEqual([id(2)]);
    expect((await list({ query: "nothing like it" })).chats).toEqual([]);
  });

  test("pages with offset and limit, and says when another page follows", async () => {
    for (let n = 1; n <= 5; n++) chat(n, [user(`Chat ${n}`, at(n))], at(n));
    const first = await list({ limit: 2 });
    expect(first.chats.map((c) => c.title)).toEqual(["Chat 5", "Chat 4"]);
    expect(first.more).toBe(true);
    const last = await list({ limit: 2, offset: 4 });
    expect(last.chats.map((c) => c.title)).toEqual(["Chat 1"]);
    expect(last.more).toBeUndefined();
    expect((await list({ limit: 2, offset: 2 })).more).toBe(true);
  });

  test("marks the chats that are open", async () => {
    chat(1, [user("Open one", at(1))], at(1));
    chat(2, [user("Closed one", at(2))], at(2));
    registry.touch(id(1), { cwd });
    registry.touch(id(2), { cwd });
    registry.setStatus(id(2), "ended");
    expect((await list()).chats.map((c) => c.open)).toEqual([undefined, true]);
  });

  test("redacts a secret in a title and cuts a long one to a line", async () => {
    chat(1, [user(`Use key sk-ant-api03-${"a".repeat(40)}\n${"word ".repeat(100)}`, at(1))], at(1));
    const title = (await list()).chats[0]?.title ?? "";
    expect(title).not.toContain("sk-ant-api03");
    expect(title).not.toContain("\n");
    expect(title.length).toBeLessThanOrEqual(200);
  });

  test("an unknown session is not found; an old chat's file time doesn't reorder the list", async () => {
    expect((await call("session.chats", { sessionId: "nope" })).error.code).toBe("not_found");
    const old = chat(1, [user("Old", at(1))], at(1));
    chat(2, [user("New", at(5))], at(5));
    utimesSync(old, new Date(), new Date());
    expect((await list()).chats.map((c) => c.title)).toEqual(["New", "Old"]);
  });
});

describe("session.openChat", () => {
  test("runs claude --resume with the chat's id in the session's folder, and answers with that id", async () => {
    chat(1, [user("Past", at(1)), assistant("ok", at(1))], at(1));
    const res = await call("session.openChat", { sessionId: "current", chatId: id(1) });
    expect(ChatOpened.parse(res.result)).toEqual({ sessionId: id(1) });
    expect(ran).toEqual([{ cmd: ["/bin/claude", "--resume", id(1)], cwd }]);
    expect(resumeCommand("/bin/claude", id(1))).toEqual(["/bin/claude", "--resume", id(1)]);
    const session = registry.get(id(1));
    expect(session?.status).toBe("idle");
    expect(session?.ptySocket).toBe(PANE.socket);
  });

  test("the opened chat knows its file before any hook, so its history can be read", async () => {
    chat(1, [user("Past", at(1)), assistant("ok", at(1))], at(1));
    await call("session.openChat", { sessionId: "current", chatId: id(1) });
    expect(registry.get(id(1))?.transcript).toBe(chatFile(cwd, id(1)));
    expect(registry.get(id(1))?.transcript).toContain(`${id(1)}.jsonl`);
  });

  test("a chat that ended comes back as idle", async () => {
    chat(1, [user("Past", at(1))], at(1));
    registry.touch(id(1), { cwd });
    registry.setStatus(id(1), "ended");
    await call("session.openChat", { sessionId: "current", chatId: id(1) });
    expect(registry.get(id(1))?.status).toBe("idle");
  });

  test.each([
    ["the chat its process went on to", 2],
    ["itself", 1],
  ])("a chat left with /resume opens again from %s", async (_from, from) => {
    const hook = (event: string, n: number, fields: object) =>
      hooks.handle(
        {
          payload: { hook_event_name: event, session_id: id(n), cwd, ...fields },
          env: { claudePid: process.pid },
        },
        new AbortController().signal,
      );
    chat(1, [user("Past", at(1))], at(1));
    chat(2, [user("Now", at(2))], at(2));
    await hook("SessionStart", 1, {});
    await hook("SessionEnd", 1, { reason: "resume" });
    await hook("SessionStart", 2, { source: "resume" });
    const res = await call("session.openChat", { sessionId: id(from as number), chatId: id(1) });
    expect(res.result).toEqual({ sessionId: id(1) });
    expect(ran).toHaveLength(1);
  });

  test("a chat that is open already is opened, not started again", async () => {
    chat(1, [user("Past", at(1))], at(1));
    registry.touch(id(1), { cwd });
    const res = await call("session.openChat", { sessionId: "current", chatId: id(1) });
    expect(ChatOpened.parse(res.result)).toEqual({ sessionId: id(1), alreadyOpen: true });
    expect(ran).toEqual([]);
  });

  test("two calls for one chat start one terminal", async () => {
    chat(1, [user("Past", at(1))], at(1));
    const [a, b] = await Promise.all([
      call("session.openChat", { sessionId: "current", chatId: id(1) }),
      call("session.openChat", { sessionId: "current", chatId: id(1) }),
    ]);
    expect(a.result.sessionId).toBe(id(1));
    expect(b.result.sessionId).toBe(id(1));
    expect(ran).toHaveLength(1);
  });

  test("a chat that isn't in the folder is not found and nothing runs", async () => {
    const res = await call("session.openChat", { sessionId: "current", chatId: id(7) });
    expect(res.error).toEqual({ code: "not_found", message: "That chat isn't in this folder any more." });
    expect(ran).toEqual([]);
  });

  test("an id that is not a chat id never reaches the command", async () => {
    chat(1, [user("Past", at(1))], at(1));
    for (const chatId of ["--dangerously-skip-permissions", "../../etc/passwd", `${id(1)} --x`, ""]) {
      const res = await call("session.openChat", { sessionId: "current", chatId });
      expect(res.error.code).toBe("not_found");
    }
    expect(ran).toEqual([]);
  });

  test("a chat file that links outside the folder is not opened", async () => {
    const outside = join(root, "outside.jsonl");
    writeFileSync(outside, user("secret", at(1)));
    symlinkSync(outside, join(folder, `${id(9)}.jsonl`));
    const res = await call("session.openChat", { sessionId: "current", chatId: id(9) });
    expect(res.error.code).toBe("not_found");
    expect(ran).toEqual([]);
  });

  test("Claude Code exiting at once is an error with its words, and the chat isn't registered", async () => {
    chat(1, [user("Past", at(1))], at(1));
    const exited: TerminalLauncher = {
      ...launcher,
      look: async () => ({ screen: "No conversation found with session ID", exited: true }),
    };
    const failing = createRpc({
      db: openDb(":memory:"),
      events: new EventLog(openDb(":memory:")),
      registry,
      claudeBin: "/bin/claude",
      terminal: exited,
    } as unknown as RpcDeps);
    const res = (await failing(
      "session.openChat",
      { sessionId: "current", chatId: id(1) },
      "device:test",
    )) as any;
    expect(res.error.code).toBe("unavailable");
    expect(res.error.message).toContain("No conversation found");
    expect(registry.get(id(1))).toBeNull();
  });

  test("without Claude Code or a terminal it is unavailable", async () => {
    chat(1, [user("Past", at(1))], at(1));
    const bare = createRpc({
      db: openDb(":memory:"),
      events: new EventLog(openDb(":memory:")),
      registry,
    } as unknown as RpcDeps);
    const res = (await bare(
      "session.openChat",
      { sessionId: "current", chatId: id(1) },
      "device:test",
    )) as any;
    expect(res.error.code).toBe("unavailable");
  });
});

describe("the fixture in protocol/fixtures/chats.json", () => {
  test("holds parts the schemas accept", async () => {
    const fixture = JSON.parse(
      readFileSync(join(import.meta.dir, "../../protocol/fixtures/chats.json"), "utf8"),
    );
    expect(ChatList.parse(fixture.result).chats).toHaveLength(2);
    expect(ChatList.parse(fixture.resultEmpty).chats).toEqual([]);
    expect(ChatOpened.parse(fixture.openedAlready).alreadyOpen).toBe(true);
    expect(RpcSchemas["session.chats"].parse(fixture.paramsSearch).query).toBe("dark");
    expect(RpcSchemas["session.openChat"].parse(fixture.openParams).chatId).toBe(fixture.opened.sessionId);
  });
});
