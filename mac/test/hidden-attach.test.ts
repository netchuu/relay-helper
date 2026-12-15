import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/daemon/db.ts";
import { detectDialog } from "../src/daemon/dialogs.ts";
import { EventLog } from "../src/daemon/events.ts";
import { HiddenAttach, sizeToMatch } from "../src/daemon/hiddenAttach.ts";
import {
  answerScreenDialog,
  type DeliverOptions,
  DeliveryError,
  defaultKeyOps,
  defaultTypeOps,
  deliver,
  pressEscape,
  readScreen,
  setHiddenAttach,
  type TypeOps,
} from "../src/daemon/inject.ts";
import { PtyBindings } from "../src/daemon/ptyBindings.ts";
import { publicSession, Registry } from "../src/daemon/registry.ts";
import { parseProcs } from "../src/platform/foreground.ts";

// A session Claude Code's daemon holds and no wrap shows: the helper attaches its own hidden client to type.

const UUID = "7c5dcf5d-0000-4000-8000-000000000001";
const ROW = { id: "7c5dcf5d", sessionId: UUID, kind: "background", pid: 300, state: "working" };

const dirs: string[] = [];
const hiddens: HiddenAttach[] = [];
const saved = { LOG: process.env.FAKE_LOG, ROWS: process.env.FAKE_ROWS };
afterEach(() => {
  for (const h of hiddens.splice(0)) h.closeAll();
  setHiddenAttach(null);
  process.env.FAKE_LOG = saved.LOG;
  process.env.FAKE_ROWS = saved.ROWS;
  delete process.env.FAKE_SLOW;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A `claude` that lists the rows in FAKE_ROWS, and as `attach` logs its size and every byte it is typed. */
function setup(rows: object[], opts: Partial<ConstructorParameters<typeof HiddenAttach>[0]> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "relay-hid-"));
  dirs.push(dir);
  const log = join(dir, "log");
  const rowsFile = join(dir, "rows.json");
  writeFileSync(log, "");
  writeFileSync(rowsFile, JSON.stringify(rows));
  const bin = join(dir, "claude");
  writeFileSync(
    bin,
    `#!/bin/sh
case "$1" in
  agents) cat "$FAKE_ROWS" ;;
  attach)
    [ "$2" = "7c5dcf5d" ] || { echo "No session matching '$2'"; exit 1; }
    echo "attach $2 pid $$" >> "$FAKE_LOG"
    (last=; while true; do now=$(stty size < /dev/tty) || exit; [ "$now" != "$last" ] && echo "$now" >> "$FAKE_LOG"; last=$now; sleep 0.05; done) &
    if [ -n "$FAKE_SLOW" ]; then printf 'SessionStart hook running\n'; sleep "$FAKE_SLOW"; fi
    if [ -n "$FAKE_DIALOG" ]; then printf '%s\n' "$FAKE_DIALOG"; else
    printf '\\342\\217\\272 Done.\n%s\n\\342\\235\\257 \n%s\n  \\342\\217\\265\\342\\217\\265 bypass permissions on (shift+tab to cycle)\n' "$RULE" "$RULE"; fi
    stty raw -echo
    while true; do
      b=$(dd bs=1 count=1 2>/dev/null | od -An -c | tr -d ' ')
      [ -z "$b" ] && exit
      echo "key $b" >> "$FAKE_LOG"
    done ;;
esac
`,
  );
  chmodSync(bin, 0o755);
  process.env.RULE = "─".repeat(100);
  process.env.FAKE_LOG = log;
  process.env.FAKE_ROWS = rowsFile;
  const db = openDb(join(dir, "relay.db"));
  const registry = new Registry(db, new EventLog(db));
  const ptys = new PtyBindings(registry, undefined, undefined);
  const hidden = new HiddenAttach({
    registry,
    ptys,
    claudeBin: () => bin,
    dir,
    list: async () => readFileSync(rowsFile, "utf8"),
    procs: async () => [],
    followMs: 20,
    ...opts,
  });
  hiddens.push(hidden);
  setHiddenAttach(hidden);
  registry.touch(UUID, { cwd: "/work", kind: "background", env: { claudePid: 300 } });
  const session = () => registry.get(UUID) as NonNullable<ReturnType<typeof registry.get>>;
  const read = () => readFileSync(log, "utf8");
  return { dir, bin, registry, ptys, hidden, session, read, rowsFile };
}

// Returns as soon as the check holds; the budget only ends a real hang, however busy the machine is.
async function until(check: () => boolean, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(20);
  }
}

/** A clock the test advances by hand, so an idle window never depends on how fast the machine runs. */
function fakeClock() {
  let now = 0;
  const pending = new Set<{ at: number; fn: () => void }>();
  return {
    schedule(fn: () => void, ms: number) {
      const t = { at: now + ms, fn };
      pending.add(t);
      return () => void pending.delete(t);
    },
    advance(ms: number) {
      now += ms;
      for (const t of [...pending]) if (t.at <= now && pending.delete(t)) t.fn();
    },
  };
}

const opts: DeliverOptions = { userTypingNow: false, preferTyping: true };
const typeOps: TypeOps = { ...defaultTypeOps, routes: () => [], sleep: async () => {} };

describe("a hidden attach for a daemon session with no viewer", () => {
  // One real attach: a shell script is typed into byte by byte, which is slow on a busy machine.
  test("the reply is typed before anything is open, and arrives as keys at the attach client", async () => {
    const { session, read, hidden } = setup([ROW]);
    expect(publicSession(session()).replyRoute).toBe("typed");
    expect(hidden.has(UUID)).toBe(false);
    expect(await deliver(session(), "hi", opts, typeOps)).toEqual({ via: "pty" });
    await until(() => read().includes("key i"), 30_000);
    const log = read();
    expect(log).toContain(`attach ${ROW.id}`);
    expect(log).toContain("key h");
    expect(session().ptySocket).not.toBeNull();
  }, 40_000);

  test("the first reply waits for a prompt that start-up output delays", async () => {
    process.env.FAKE_SLOW = "1";
    const { session, read } = setup([ROW]);
    expect(await deliver(session(), "hello", opts, typeOps)).toEqual({ via: "pty" });
    await until(() => read().includes("key o"));
    expect(read()).toContain("key h");
  });

  test("a client that never shows a prompt does not hold the message back for good", async () => {
    process.env.FAKE_SLOW = "30";
    const { hidden } = setup([ROW], { readyMaxMs: 200 });
    expect(await hidden.open(UUID)).not.toBeNull();
  });

  test("Esc is pressed in the hidden client", async () => {
    const { session, read } = setup([ROW]);
    expect(await pressEscape(session(), { ...defaultKeyOps, routes: () => [] })).toBe("pty");
    await until(() => read().includes("key 033"));
  });

  test("a dialog on the hidden client's screen is answered with Enter", async () => {
    const screen = [
      "─".repeat(80),
      " Choose a theme",
      "",
      " ❯ 1. Dark mode",
      "   2. Light mode",
      "",
      " Enter to confirm",
    ].join("\n");
    process.env.FAKE_DIALOG = screen;
    const { session, read } = setup([ROW]);
    const dialog = detectDialog(screen);
    expect(dialog).not.toBeNull();
    const ok = await answerScreenDialog(session(), dialog?.id ?? "", dialog?.options[0] ?? "", {
      ...defaultTypeOps,
      routes: () => [],
      sleep: async () => {},
    });
    delete process.env.FAKE_DIALOG;
    expect(ok).toBe(true);
    await until(() => read().includes("key \r"));
  });

  test("a session the person stopped is not woken", async () => {
    const { session, read, hidden } = setup([{ ...ROW, pid: undefined, state: "stopped" }]);
    await deliver(session(), "hello", opts, typeOps).catch(() => null);
    expect(await hidden.open(UUID)).toBeNull();
    expect(read()).not.toContain("attach");
    expect(hidden.has(UUID)).toBe(false);
  });

  test("a session whose task is done keeps its process and is typed into", async () => {
    const done = { ...ROW, status: "idle", state: "done" };
    const { session, read, registry, bin } = setup([done]);
    await registry.reconcile(bin);
    expect(session().status).toBe("idle");
    expect(publicSession(session()).replyRoute).toBe("typed");
    expect(await deliver(session(), "hello", opts, typeOps)).toEqual({ via: "pty" });
    await until(() => read().includes("key o"));
    expect(read()).toContain("attach 7c5dcf5d");
  });

  test("a stopped session is ended by the check, and a background session never gets the inbox", async () => {
    const { session, registry, bin } = setup([{ ...ROW, pid: undefined, state: "stopped" }]);
    await registry.reconcile(bin);
    expect(session().status).toBe("ended");
    const live = setup([]);
    live.registry.setStatus(UUID, "idle");
    setHiddenAttach(null);
    const s = { ...live.session(), socketPath: "/tmp/relay-no-such.sock" };
    expect(publicSession(s).replyRoute).toBeUndefined();
    await expect(deliver(s, "hello", opts, typeOps)).rejects.toBeInstanceOf(DeliveryError);
  });

  test("a session without a row is not attached", async () => {
    const { hidden, read } = setup([]);
    expect(await hidden.open(UUID)).toBeNull();
    expect(read()).toBe("");
  });

  test("a session that has a wrap's terminal needs no hidden client", () => {
    const { registry, session, hidden } = setup([ROW]);
    registry.setPty(UUID, "/p/w-1.sock", "t");
    expect(hidden.can(session())).toBe(false);
  });

  test("the client is closed when idle, and the route says typed again afterwards", async () => {
    const clock = fakeClock();
    const { session, hidden, registry } = setup([ROW], { idleMs: 1000, schedule: clock.schedule });
    await hidden.open(UUID);
    expect(registry.get(UUID)?.ptySocket).not.toBeNull();
    clock.advance(999);
    expect(hidden.has(UUID)).toBe(true);
    clock.advance(1);
    expect(hidden.has(UUID)).toBe(false);
    expect(registry.get(UUID)?.ptySocket).toBeNull();
    expect(publicSession(session()).replyRoute).toBe("typed");
  });

  test("messages within the idle window keep the client open", async () => {
    const clock = fakeClock();
    const { session, hidden, read } = setup([ROW], { idleMs: 1000, schedule: clock.schedule });
    expect(await deliver(session(), "one", opts, typeOps)).toEqual({ via: "pty" });
    for (let i = 0; i < 5; i++) {
      clock.advance(900);
      expect(await deliver(session(), "again", opts, typeOps)).toEqual({ via: "pty" });
    }
    expect(hidden.has(UUID)).toBe(true);
    expect(read().match(/^attach /gm)).toHaveLength(1);
    clock.advance(1000);
    expect(hidden.has(UUID)).toBe(false);
  });

  test("the session ending while attached closes the client and forgets the route", async () => {
    const { hidden, registry, dir } = setup([ROW]);
    const target = await hidden.open(UUID);
    expect(target).not.toBeNull();
    // The daemon ends the client's process when the session ends: simulate with a hangup.
    process.kill(Number(/pid (\d+)/.exec(readFileSync(join(dir, "log"), "utf8"))?.[1]), "SIGHUP");
    await until(() => !hidden.has(UUID));
    expect(registry.get(UUID)?.ptySocket).toBeNull();
    expect(existsSync(target?.socket ?? "")).toBe(false);
  });

  test("a helper that restarted removes the sockets left behind", async () => {
    const { hidden, dir } = setup([ROW]);
    const stale = join(dir, "a-deadbeef.sock");
    writeFileSync(stale, "");
    hidden.sweep();
    expect(existsSync(stale)).toBe(false);
  });

  test("a helper killed with a view open delivers again after it restarts", async () => {
    const { hidden, registry, session, dir, read } = setup([ROW]);
    const target = await hidden.open(UUID);
    expect(target).not.toBeNull();
    // A crash leaves the row and the socket; a new helper has no view for them.
    const reborn = new HiddenAttach({
      registry,
      ptys: new PtyBindings(registry, undefined, undefined),
      claudeBin: () => join(dir, "claude"),
      dir,
      procs: async () => [],
    });
    hiddens.push(reborn);
    setHiddenAttach(reborn);
    hidden.closeAll();
    writeFileSync(target?.socket ?? "", "");
    registry.setPty(UUID, target?.socket ?? "", target?.token ?? "");
    expect(reborn.can(session())).toBe(false);
    reborn.sweep();
    expect(session().ptySocket).toBeNull();
    expect(publicSession(session()).replyRoute).toBe("typed");
    expect(await deliver(session(), "again", opts, typeOps)).toEqual({ via: "pty" });
    await until(() => read().includes("key n"));
  });

  test("reading the screen opens nothing, and does not keep an open client alive", async () => {
    const clock = fakeClock();
    const { session, hidden, read } = setup([ROW], { idleMs: 300, schedule: clock.schedule });
    const ops: TypeOps = { ...defaultTypeOps, ptyScreen: async () => "screen" };
    expect(await readScreen(session(), ops)).toBeUndefined();
    expect(hidden.has(UUID)).toBe(false);
    expect(read()).not.toContain("attach");
    await hidden.open(UUID);
    for (let i = 0; i < 5; i++) {
      clock.advance(50);
      await readScreen(session(), ops);
    }
    clock.advance(50);
    expect(hidden.has(UUID)).toBe(false);
  });
});

describe("the hidden client takes the size of the visible one", () => {
  const procs = async () =>
    parseProcs(
      ["  600   590   600  600 ttys021  claude attach 7c5dcf5d", " 601 590 601 601 ttys022 vim"].join("\n"),
      true,
    );

  test("it starts at the visible size and follows a resize", async () => {
    let size = { cols: 100, rows: 30 };
    const { hidden, read } = setup([ROW], { procs, sizeOf: async () => size });
    await hidden.open(UUID);
    await until(() => read().includes("30 100"));
    size = { cols: 90, rows: 25 };
    await until(() => read().includes("25 90"));
  });

  test("with no visible client it uses its own size", async () => {
    const { hidden, read } = setup([ROW]);
    await hidden.open(UUID);
    await until(() => read().includes("40 120"));
  });

  test("the smallest visible size wins in each dimension", () => {
    expect(
      sizeToMatch([
        { cols: 100, rows: 40 },
        { cols: 120, rows: 30 },
      ]),
    ).toEqual({ cols: 100, rows: 30 });
    expect(sizeToMatch([])).toBeNull();
  });
});
