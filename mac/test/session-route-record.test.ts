import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RelayConfig } from "../src/config.ts";
import { Broker } from "../src/daemon/broker.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { HookHandler } from "../src/daemon/hooks.ts";
import type { PresenceMonitor } from "../src/daemon/presence.ts";
import { type HookEnv, publicSession, Registry } from "../src/daemon/registry.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** What the hook client sends: every field, null when Claude Code's environment doesn't have it. */
const hookEnv = (over: HookEnv): HookEnv => ({
  socket: null,
  token: null,
  termProgram: null,
  tmux: null,
  tmuxPane: null,
  pty: null,
  ptyToken: null,
  weztermPane: null,
  weztermSocket: null,
  kittyListenOn: null,
  kittyWindowId: null,
  ...over,
});

function setup() {
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  const hooks = new HookHandler({
    db,
    events,
    registry,
    broker: new Broker(db, events),
    presence: { noteLocalActivity() {} } as unknown as PresenceMonitor,
    config: { previewChars: 600 } as RelayConfig,
  });
  const hook = (event: string, fields: Record<string, unknown>, id: string, env: HookEnv) =>
    hooks.handle(
      { payload: { hook_event_name: event, session_id: id, cwd: "/p", ...fields }, env },
      new AbortController().signal,
    );
  return { db, registry, hook };
}

test("a resume from iTerm into Ghostty drops everything the iTerm hook reported", () => {
  const { registry } = setup();
  registry.touch("s", {
    env: hookEnv({
      termProgram: "iTerm.app",
      socket: "/tmp/cc-socks/10.sock",
      token: "old",
      weztermPane: "4",
      claudePid: 10,
    }),
  });
  expect(registry.get("s")).toMatchObject({ terminal: "iTerm.app", socketToken: "old", weztermPane: "4" });
  registry.touch("s", { env: hookEnv({ termProgram: "ghostty", claudePid: 20 }) });
  expect(registry.get("s")).toMatchObject({
    terminal: "ghostty",
    socketToken: null,
    weztermPane: null,
    pid: 20,
  });
  expect(registry.channel("s")?.kind).toBe("none");
});

test("a resume outside a wrap drops the stale wrap socket", () => {
  const { registry } = setup();
  registry.touch("s", { env: hookEnv({ pty: "/h/pty/w-1a2b3c4d.sock", ptyToken: "t", claudePid: 10 }) });
  expect(registry.get("s")).toMatchObject({ ptySocket: "/h/pty/w-1a2b3c4d.sock", canReceive: true });
  expect(registry.channel("s")?.kind).toBe("pty");
  registry.touch("s", { env: hookEnv({ termProgram: "iTerm.app", claudePid: 20 }) });
  expect(registry.get("s")).toMatchObject({ ptySocket: null, ptyToken: null });
  expect(registry.channel("s")?.kind).toBe("none");
});

test("a touch that reports no terminal, like the process list's, keeps the route", () => {
  const { registry } = setup();
  registry.touch("s", { env: hookEnv({ tmux: "/tmp/tmux-1/default,1,0", tmuxPane: "%3", claudePid: 10 }) });
  registry.touch("s", { env: { claudePid: 10 } }, false);
  expect(registry.get("s")).toMatchObject({ tmuxPane: "%3", tmuxSocket: "/tmp/tmux-1/default" });
  expect(registry.channel("s")?.kind).toBe("tmux");
});

test("the phone sees the kind of route, never its address", () => {
  const { registry } = setup();
  registry.touch("s", { env: hookEnv({ pty: "/h/pty/w-1a2b3c4d.sock", ptyToken: "secret", claudePid: 10 }) });
  const wire = publicSession(registry.get("s") as never);
  expect(wire.channel).toEqual({ kind: "pty" });
  expect(JSON.stringify(wire)).not.toContain("secret");
});

test("a chat in Relay's terminal that a hook reports elsewhere is moved, with its own route dropped", () => {
  const { registry } = setup();
  registry.touch("s", {
    env: { pty: "/h/pty/h-abc12345.sock", ptyToken: "t", hostId: "abc12345", claudePid: 10 },
  });
  expect(registry.channel("s")?.kind).toBe("host");
  // The host's own hook names the socket and keeps its id.
  registry.touch("s", { env: hookEnv({ pty: "/h/pty/h-abc12345.sock", ptyToken: "t", claudePid: 10 }) });
  expect(registry.channel("s")?.address.hostId).toBe("abc12345");
  expect(registry.get("s")?.movedAt).toBeNull();
  registry.touch("s", { env: hookEnv({ termProgram: "ghostty", claudePid: 20 }) });
  expect(registry.get("s")).toMatchObject({ ptySocket: null });
  expect(registry.get("s")?.movedAt).not.toBeNull();
});

test("a host's first hook, naming only its socket, still makes the chat moved when resumed elsewhere", () => {
  const { registry } = setup();
  registry.touch("s", { env: hookEnv({ pty: "/h/pty/h-abc12345.sock", ptyToken: "t", claudePid: 10 }) });
  expect(registry.channel("s")?.kind).toBe("host");
  registry.touch("s", { env: hookEnv({ termProgram: "iTerm.app", claudePid: 20 }) });
  expect(registry.channel("s")?.movedAt).not.toBeNull();
});

test("a new chat after /clear in Relay's terminal still counts as moved when resumed elsewhere", () => {
  const { registry } = setup();
  const pty = { pty: "/h/pty/h-abc12345.sock", ptyToken: "t", claudePid: 10 };
  registry.touch("a", { env: { ...pty, hostId: "abc12345" } });
  registry.touch("b", { env: hookEnv(pty) });
  expect(registry.channel("b")?.address.hostId).toBe("abc12345");
  expect(registry.channel("b")?.kind).toBe("host");
  registry.touch("b", { env: hookEnv({ termProgram: "iTerm.app", claudePid: 20 }) });
  expect(registry.get("b")?.movedAt).not.toBeNull();
});

test("/clear links the old and new chat by the terminal their records name, in a terminal Relay doesn't own", async () => {
  const t = setup();
  const iterm = hookEnv({ termProgram: "iTerm.app", claudePid: 10 });
  await t.hook("SessionStart", {}, "a", iterm);
  await t.hook("SessionEnd", { reason: "clear" }, "a", iterm);
  await t.hook("SessionStart", { source: "clear" }, "b", iterm);
  expect(t.registry.get("a")?.replacedBy).toBe("b");
  expect(t.registry.get("b")?.replaces).toBe("a");
});

test("/clear doesn't link chats of the same pid that sit in different tmux panes", async () => {
  const t = setup();
  const pane = (p: string) => hookEnv({ tmux: "/tmp/tmux-1/default,1,0", tmuxPane: p, claudePid: 10 });
  await t.hook("SessionStart", {}, "a", pane("%1"));
  await t.hook("SessionEnd", { reason: "clear" }, "a", pane("%1"));
  await t.hook("SessionStart", { source: "clear" }, "b", pane("%2"));
  expect(t.registry.get("a")?.replacedBy).toBeUndefined();
});

test("old route columns become one record per session", () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-channel-"));
  dirs.push(dir);
  const path = join(dir, "relay.db");
  const first = openDb(path);
  first.run("DROP TABLE session_channels");
  first.run("PRAGMA user_version = 30");
  const row = (id: string, cols: string, values: string[]) =>
    first.run(
      `INSERT INTO sessions (id, cwd, project, status, started_at, updated_at, ${cols}) VALUES (?, '/p', 'p', 'idle', 1, 7, ${values.map(() => "?").join(", ")})`,
      [id, ...values],
    );
  row("tm", "terminal, tmux_pane, tmux_socket", ["tmux", "%3", "/tmp/tmux-1/default"]);
  row("host", "pty_socket, pty_token", ["/h/pty/h-abc12345.sock", "tok"]);
  row("wrap", "pty_socket, pty_token", ["/h/pty/w-1a2b3c4d.sock", "tok"]);
  row("inbox", "socket_path, socket_token", ["/tmp/cc-socks/9.sock", "t9"]);
  row("none", "terminal", ["iTerm.app"]);
  first.run(
    "INSERT INTO session_panes (session_id, wezterm_pane, wezterm_socket) VALUES ('none', '5', '/w.sock')",
  );
  first.run("INSERT INTO moved_sessions (session_id, moved_at) VALUES ('none', 99)");
  first.close();

  const registry = new Registry(openDb(path), new EventLog(openDb(path)));
  const kinds = Object.fromEntries(
    ["tm", "host", "wrap", "inbox", "none"].map((id) => [id, registry.channel(id)?.kind]),
  );
  expect(kinds).toEqual({ tm: "tmux", host: "host", wrap: "pty", inbox: "inbox", none: "wezterm" });
  expect(registry.channel("host")?.address).toMatchObject({ hostId: "abc12345", ptyToken: "tok" });
  expect(registry.get("none")).toMatchObject({ terminal: "iTerm.app", weztermPane: "5", movedAt: 99 });
  expect(registry.get("inbox")).toMatchObject({ socketPath: "/tmp/cc-socks/9.sock", socketToken: "t9" });
});

test("a terminal route is published as limited, an owned one is not", () => {
  const { registry } = setup();
  registry.touch("t", { env: hookEnv({ tmux: "/tmp/tmux-1/default,1,0", tmuxPane: "%3", claudePid: 10 }) });
  registry.touch("w", { env: hookEnv({ weztermPane: "4", claudePid: 11 }) });
  registry.touch("p", { env: hookEnv({ pty: "/h/pty/w-1a2b3c4d.sock", ptyToken: "x", claudePid: 12 }) });
  expect(publicSession(registry.get("t") as never).channel).toEqual({
    kind: "tmux",
    limited: true,
    canBackground: true,
  });
  expect(publicSession(registry.get("w") as never).channel).toEqual({
    kind: "wezterm",
    limited: true,
    canBackground: true,
  });
  expect(publicSession(registry.get("p") as never).channel).toEqual({ kind: "pty" });
});
