import { expect, test } from "bun:test";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { type KeyOps, pressEscape } from "../src/daemon/inject.ts";
import { type HookEnv, Registry, type SessionRecord } from "../src/daemon/registry.ts";
import { inFront, parseProcs } from "../src/platform/foreground.ts";

const ITERM: HookEnv = { termProgram: "iTerm.app", claudePid: 4242 };

function registry() {
  const db = openDb(":memory:");
  return new Registry(db, new EventLog(db));
}

/** Key transports over a fake iTerm2 whose tabs are `tabs`; `ps` decides who is in front. */
function keys(tabs: string[], own: string, ps: string, sent: string[]): KeyOps {
  return {
    pty: async () => ({ ok: false, reason: "not_foreground" }),
    tmux: async () => {},
    routes: () => ["iterm"],
    ttyOf: async () => own,
    inFront: (pid, tty) => Promise.resolve(inFront(parseProcs(ps), pid, tty)),
    app: async (_r, tty) => {
      if (!tabs.includes(tty)) return false;
      sent.push(tty);
      return true;
    },
  };
}

test("Stop: no Esc into the session's own tab while Claude Code is suspended there", async () => {
  const r = registry();
  r.touch("z", { cwd: "/p", env: { termProgram: "iTerm.app", claudePid: 7000 } });
  const z = r.get("z") as SessionRecord;
  // Ctrl-Z: vim (pgid 7100) holds the foreground of ttys020, claude (pgid 7000) is in the background.
  const ps = [" 7000  7000  7100 ttys020  claude", " 7100  7100  7100 ttys020  vim notes.txt"].join("\n");
  expect(inFront(parseProcs(ps), 7000, null)).toBe(false);
  const sent: string[] = [];
  const route = await pressEscape(z, keys(["/dev/ttys020"], "/dev/ttys020", ps, sent));
  expect({ route, sent }).toEqual({ route: null, sent: [] });
});
