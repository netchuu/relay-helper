import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import {
  type DeliverOptions,
  defaultTypeOps,
  deliver,
  type KeyOps,
  pressEscape,
  type TypeOps,
  viewerTtyOf,
} from "../src/daemon/inject.ts";
import { listAgents } from "../src/daemon/ledger.ts";
import { attachTarget, PtyBindings, resolveAttach } from "../src/daemon/ptyBindings.ts";
import { publicSession, Registry } from "../src/daemon/registry.ts";
import { parseProcs } from "../src/platform/foreground.ts";

// A `relay wrap` terminal offers itself to the helper; sessions held by Claude Code's daemon get its route.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(dead: Set<number> = new Set(), list?: () => Promise<string>) {
  const dir = mkdtempSync(join(tmpdir(), "relay-ptyb-"));
  dirs.push(dir);
  const db = openDb(join(dir, "relay.db"));
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  const ptys = new PtyBindings(registry, (b) => !dead.has(b.pid), list);
  /** What a hook of that session does: the helper fills the terminal in, then records the session. */
  const hook = (id: string, claudePid: number | null, pty: string | null = null) =>
    registry.touch(id, {
      cwd: "/work",
      kind: "background",
      env: ptys.fill(id, { claudePid, ...(pty ? { pty, ptyToken: "env-token" } : {}) }),
    }).session;
  return { registry, events, ptys, hook };
}

const UUID = "7c5dcf5d-0000-4000-8000-000000000001";

/** A `claude` that serves `agents --json --all` the way the real one does. */
function fakeClaude(rows: object[]): string {
  const dir = mkdtempSync(join(tmpdir(), "relay-ptyb-bin-"));
  dirs.push(dir);
  const bin = join(dir, "claude");
  writeFileSync(bin, `#!/bin/sh\ncat <<'EOF'\n${JSON.stringify(rows)}\nEOF\n`);
  chmodSync(bin, 0o755);
  return bin;
}

/** The list answers from memory, so this ends in a few ticks; a hang is the test's own timeout. */
async function until(check: () => boolean): Promise<void> {
  while (!check()) await Bun.sleep(0);
}

/** What `claude agents --json --all` says, handed over without starting a process. */
const listOf = (rows: object[]) => async () => JSON.stringify(rows);

const ATTACH = ["/bin/claude", "attach", "sess-1"];

describe("attachTarget", () => {
  test("reads the session of an attach command line", () => {
    expect(attachTarget(ATTACH)).toBe("sess-1");
    expect(attachTarget(["claude", "--debug", "attach", "abc", "--x"])).toBe("abc");
  });
  test("other commands have none", () => {
    expect(attachTarget(["claude"])).toBeNull();
    expect(attachTarget(["claude", "-p", "attach"])).toBeNull();
    expect(attachTarget(["claude", "--resume", "sess-1"])).toBeNull();
    expect(attachTarget([])).toBeNull();
  });
});

describe("PtyBindings", () => {
  test("a direct claude child is joined by the process id the hook reports", () => {
    const { ptys, hook } = setup();
    ptys.register({ socket: "/p/w-1.sock", token: "t1", pid: 500, argv: ["/bin/claude"] });
    const s = hook("s1", 500);
    expect([s.ptySocket, s.ptyToken]).toEqual(["/p/w-1.sock", "t1"]);
    expect(hook("s2", 501).ptySocket).toBeNull();
  });

  test("an attach child gives its terminal to the daemon session it shows, which has another pid", () => {
    const { ptys, registry, hook } = setup();
    ptys.register({ socket: "/p/w-2.sock", token: "t2", pid: 600, argv: ATTACH });
    const s = hook("sess-1", 9000);
    expect(s.ptySocket).toBe("/p/w-2.sock");
    expect(s.pid).toBe(9000);
    expect(publicSession(s).replyRoute).toBe("typed");
    expect(registry.get("sess-1")?.status).not.toBe("ended");
  });

  test("a session already known gets the route the moment the terminal registers", () => {
    const { ptys, registry, events, hook } = setup();
    hook("sess-1", 9000);
    expect(registry.get("sess-1")?.ptySocket).toBeNull();
    const seen: string[] = [];
    events.subscribe((e) => seen.push(e.type));
    ptys.register({ socket: "/p/w-2.sock", token: "t2", pid: 600, argv: ATTACH });
    expect(registry.get("sess-1")?.ptySocket).toBe("/p/w-2.sock");
    expect(seen).toContain("session.upsert");
  });

  test("when the child exits the route goes, and a new registration brings it back", () => {
    const { ptys, registry, hook } = setup();
    ptys.register({ socket: "/p/w-2.sock", token: "t2", pid: 600, argv: ATTACH });
    hook("sess-1", 9000);
    ptys.unregister("/p/w-2.sock");
    expect(registry.get("sess-1")?.ptySocket).toBeNull();
    expect(hook("sess-1", 9000).ptySocket).toBeNull();
    ptys.register({ socket: "/p/w-2.sock", token: "t3", pid: 601, argv: ATTACH });
    expect([registry.get("sess-1")?.ptySocket, registry.get("sess-1")?.ptyToken]).toEqual([
      "/p/w-2.sock",
      "t3",
    ]);
  });

  test("another viewer of the session takes over when the first leaves", () => {
    const { ptys, registry, hook } = setup();
    hook("sess-1", 9000);
    ptys.register({ socket: "/p/a.sock", token: "ta", pid: 600, argv: ATTACH });
    ptys.register({ socket: "/p/b.sock", token: "tb", pid: 601, argv: ATTACH });
    expect(registry.get("sess-1")?.ptySocket).toBe("/p/b.sock");
    ptys.unregister("/p/b.sock");
    expect(registry.get("sess-1")?.ptySocket).toBe("/p/a.sock");
  });

  test("a process id that was reused is not the terminal's child", () => {
    const dead = new Set<number>();
    const { ptys, registry, hook } = setup(dead);
    ptys.register({ socket: "/p/w-1.sock", token: "t1", pid: 500, argv: ["/bin/claude"] });
    dead.add(500);
    expect(hook("s1", 500).ptySocket).toBeNull();
    ptys.register({ socket: "/p/w-9.sock", token: "t9", pid: 700, argv: ATTACH });
    dead.add(700);
    expect(hook("sess-1", 9000).ptySocket).toBeNull();
    expect(registry.get("s1")?.ptySocket).toBeNull();
  });

  test("a route the hook brought itself is kept", () => {
    const { ptys, hook } = setup();
    ptys.register({ socket: "/p/w-2.sock", token: "t2", pid: 600, argv: ATTACH });
    const s = hook("sess-1", 9000, "/p/shell.sock");
    expect([s.ptySocket, s.ptyToken]).toEqual(["/p/shell.sock", "env-token"]);
  });
});

describe("an attach argument that is not the session id", () => {
  const rows = [
    { id: "7c5dcf5d", name: "fix-login", sessionId: UUID, kind: "background" },
    { id: "9a1b2c3d", name: "other", sessionId: "9a1b2c3d-0000-4000-8000-000000000002" },
  ];

  test("resolveAttach takes an id, a name or a unique start, and refuses a vague one", () => {
    expect(
      resolveAttach(
        "7c5dcf5d",
        rows.map(({ id, name, sessionId }) => ({ id, name, sessionId })),
      ),
    ).toBe(UUID);
    expect(resolveAttach("fix-login", rows)).toBe(UUID);
    expect(resolveAttach("fix", rows)).toBe(UUID);
    expect(resolveAttach("7c5d", rows)).toBe(UUID);
    expect(resolveAttach(UUID, rows)).toBe(UUID);
    expect(resolveAttach("", rows)).toBeNull();
    expect(resolveAttach("zzz", rows)).toBeNull();
    expect(resolveAttach("o", [...rows, { name: "other2", sessionId: "x" }])).toBeNull();
  });

  test("the short id claude prints reaches the session of that UUID", async () => {
    const { ptys, registry, hook } = setup(new Set(), listOf(rows));
    ptys.register({ socket: "/p/a.sock", token: "ta", pid: 600, argv: ["claude", "attach", "7c5dcf5d"] });
    await until(() => hook(UUID, 9000).ptySocket !== null);
    expect(registry.get(UUID)?.ptySocket).toBe("/p/a.sock");
    expect(publicSession(registry.get(UUID) as never).replyRoute).toBe("typed");
  });

  test("a session name works, and a session that registered first is bound when the answer comes", async () => {
    const { ptys, registry, hook } = setup(new Set(), listOf(rows));
    hook(UUID, 9000);
    ptys.register({ socket: "/p/a.sock", token: "ta", pid: 600, argv: ["claude", "attach", "fix-login"] });
    await until(() => registry.get(UUID)?.ptySocket === "/p/a.sock");
    expect(registry.get(UUID)?.ptySocket).toBe("/p/a.sock");
    expect(registry.get("9a1b2c3d-0000-4000-8000-000000000002")).toBeNull();
  });

  test("listAgents reads the rows of the claude it runs", async () => {
    expect(JSON.parse(await listAgents(fakeClaude(rows)))).toEqual(rows);
  });

  test("a lookup that fails binds nothing and is tried again later", async () => {
    let fail = true;
    let at = 0;
    const list = async () => {
      if (fail) throw new Error("claude is busy");
      return JSON.stringify(rows);
    };
    const dir = mkdtempSync(join(tmpdir(), "relay-ptyb-"));
    dirs.push(dir);
    const db = openDb(join(dir, "relay.db"));
    const registry = new Registry(db, new EventLog(db));
    const ptys = new PtyBindings(
      registry,
      () => true,
      list,
      () => at,
    );
    const hook = () =>
      registry.touch(UUID, { cwd: "/w", kind: "background", env: ptys.fill(UUID, { claudePid: 9000 }) })
        .session;
    at = 10_000;
    ptys.register({ socket: "/p/a.sock", token: "ta", pid: 600, argv: ["claude", "attach", "7c5dcf5d"] });
    await Bun.sleep(30);
    expect(hook().ptySocket).toBeNull();
    fail = false;
    at = 20_000;
    ptys.register({ socket: "/p/a.sock", token: "ta", pid: 600, argv: ["claude", "attach", "7c5dcf5d"] });
    await until(() => registry.get(UUID)?.ptySocket === "/p/a.sock");
    expect(registry.get(UUID)?.ptySocket).toBe("/p/a.sock");
  });
});

describe("routes that stay put", () => {
  test("the repeat every 20 s keeps a route the hook brought itself", () => {
    const { ptys, registry, hook } = setup();
    const reg = (s: string, t: string, pid: number) =>
      ptys.register({ socket: s, token: t, pid, argv: ATTACH });
    reg("/p/a.sock", "ta", 600);
    const seen: string[] = [];
    for (let i = 0; i < 3; i++) {
      seen.push(hook("sess-1", 9000, "/p/shell.sock").ptySocket as string);
      reg("/p/a.sock", "ta", 600);
      seen.push(registry.get("sess-1")?.ptySocket as string);
    }
    expect(new Set(seen)).toEqual(new Set(["/p/shell.sock"]));
  });

  test("with two viewers the repeats move nothing and send nothing", () => {
    const { ptys, registry, events, hook } = setup();
    hook("sess-1", 9000);
    const reg = (s: string, t: string, pid: number) =>
      ptys.register({ socket: s, token: t, pid, argv: ATTACH });
    reg("/p/a.sock", "ta", 600);
    reg("/p/b.sock", "tb", 601);
    expect(registry.get("sess-1")?.ptySocket).toBe("/p/b.sock");
    const seen: string[] = [];
    events.subscribe((e) => seen.push(e.type));
    reg("/p/a.sock", "ta", 600);
    reg("/p/b.sock", "tb", 601);
    reg("/p/a.sock", "ta", 600);
    expect(registry.get("sess-1")?.ptySocket).toBe("/p/b.sock");
    expect(hook("sess-1", 9000).ptySocket).toBe("/p/b.sock");
    expect(seen).toEqual([]);
  });

  test("a wrap that died without withdrawing loses its route at the next hook", () => {
    const dead = new Set<number>();
    const { ptys, hook } = setup(dead);
    ptys.register({ socket: "/p/d.sock", token: "td", pid: 600, argv: ATTACH });
    expect(hook("sess-1", 9000).ptySocket).toBe("/p/d.sock");
    dead.add(600);
    const s = hook("sess-1", 9000);
    expect([s.ptySocket, s.ptyToken]).toEqual([null, null]);
    expect(publicSession(s).replyRoute).not.toBe("typed");
  });

  test("a dead wrap's other sessions go to a viewer that is still there", () => {
    const dead = new Set<number>();
    const { ptys, registry, hook } = setup(dead);
    ptys.register({ socket: "/p/a.sock", token: "ta", pid: 600, argv: ATTACH });
    ptys.register({ socket: "/p/b.sock", token: "tb", pid: 601, argv: ATTACH });
    hook("sess-1", 9000);
    hook("sess-2", 9001);
    dead.add(601);
    hook("sess-2", 9001);
    expect(registry.get("sess-1")?.ptySocket).toBe("/p/a.sock");
  });
});

describe("a daemon session reached through a registered viewer", () => {
  // daemon -> bg-pty-host -> bg-spare runs the session (the hook's pid); the viewer under relay wrap is another tree.
  const TREE = [
    "  100     1   100   -1 ??       claude daemon",
    "  200   100   200   -1 ??       claude --bg-pty-host",
    "  300   200   300   -1 ??       claude --bg-spare",
    "  600   590   600  600 ttys021  claude attach 7c5dcf5d",
  ].join("\n");
  const procs = async () => parseProcs(TREE, true);

  test("the session's pid is the bg-spare, the viewer is not in its tree, and the route is still typed", async () => {
    const rows = [{ id: "7c5dcf5d", name: "fix-login", sessionId: UUID }];
    const { ptys, registry, hook } = setup(new Set(), listOf(rows));
    ptys.register({ socket: "/p/a.sock", token: "ta", pid: 600, argv: ["claude", "attach", "7c5dcf5d"] });
    await until(() => hook(UUID, 300).ptySocket !== null);
    const s = registry.get(UUID) as NonNullable<ReturnType<typeof registry.get>>;
    expect(s.pid).toBe(300);
    expect(publicSession(s).replyRoute).toBe("typed");
    // the process tree says the pid is a host's session, and the viewer there is not in the session's folder
    expect(await viewerTtyOf(300, "/work", [], procs)).toBeNull();
    expect(await viewerTtyOf(300, "/work", [600], procs)).toBeNull();
  });

  test("a reply and an Esc arrive at the viewer's socket as typed input", async () => {
    const rows = [{ id: "7c5dcf5d", name: "fix-login", sessionId: UUID }];
    const { ptys, registry, hook } = setup(new Set(), listOf(rows));
    ptys.register({ socket: "/p/a.sock", token: "ta", pid: 600, argv: ["claude", "attach", "7c5dcf5d"] });
    await until(() => hook(UUID, 300).ptySocket !== null);
    const sent: string[] = [];
    const rule = "─".repeat(100);
    const screen = ["⏺ Done.", rule, "❯ ", rule, "  ⏵⏵ bypass permissions on (shift+tab to cycle)"].join(
      "\n",
    );
    const ops: TypeOps = {
      ...defaultTypeOps,
      routes: () => [],
      viewerTtyOf: (pid, cwd) => viewerTtyOf(pid, cwd, [], procs),
      sleep: async () => {},
      inFront: async () => true,
      ptyScreen: async () => screen,
      pty: async (socket, token, pid, text) => {
        sent.push(`${socket}|${token}|${pid}|${text}`);
        return { ok: true };
      },
    };
    const keys: KeyOps = {
      pty: async (socket, token, pid) => {
        sent.push(`${socket}|${token}|${pid}|esc`);
        return { ok: true };
      },
      tmux: async () => {
        sent.push("tmux");
      },
      inFront: async () => true,
      routes: () => [],
      app: async () => {
        sent.push("app");
        return true;
      },
      ttyOf: async () => "/dev/ttys021",
      viewerTtyOf: (pid, cwd) => viewerTtyOf(pid, cwd, [], procs),
    };
    const opts: DeliverOptions = { userTypingNow: false, preferTyping: true };
    const session = registry.get(UUID) as NonNullable<ReturnType<typeof registry.get>>;
    expect(await deliver(session, "go on", opts, ops)).toEqual({ via: "pty" });
    expect(await pressEscape(session, keys)).toBe("pty");
    expect(sent).toEqual(["/p/a.sock|ta|300|go on", "/p/a.sock|ta|300|esc"]);
  });
});

describe("the helper's local socket", () => {
  test("a wrap's offer and withdrawal reach the bindings", async () => {
    const { startLocalServer } = await import("../src/daemon/api.ts");
    const { registry, ptys, hook } = setup();
    hook("sess-1", 9000);
    const dir = mkdtempSync(join(tmpdir(), "relay-ptyb-sock-"));
    dirs.push(dir);
    const unix = join(dir, "h.sock");
    const server = startLocalServer({ socketPath: unix, ptys } as unknown as Parameters<
      typeof startLocalServer
    >[0]);
    const post = (path: string, body: object) =>
      fetch(`http://relay${path}`, {
        method: "POST",
        body: JSON.stringify(body),
        unix,
      } as BunFetchRequestInit);
    try {
      const bad = await post("/pty/register", { socket: 1 });
      expect(bad.status).toBe(400);
      await post("/pty/register", { socket: "/p/w-2.sock", token: "t2", pid: 600, argv: ATTACH });
      expect(registry.get("sess-1")?.ptySocket).toBe("/p/w-2.sock");
      await post("/pty/unregister", { socket: "/p/w-2.sock" });
      expect(registry.get("sess-1")?.ptySocket).toBeNull();
    } finally {
      server.stop(true);
    }
  });
});
