import { describe, expect, test } from "bun:test";
import type { RelayConfig } from "../src/config.ts";
import { Broker } from "../src/daemon/broker.ts";
import { openDb } from "../src/daemon/db.ts";
import { EventLog } from "../src/daemon/events.ts";
import { HookHandler } from "../src/daemon/hooks.ts";
import { type DeliverOptions, deliver, type TypeOps } from "../src/daemon/inject.ts";
import type { PresenceMonitor } from "../src/daemon/presence.ts";
import { promptDraft } from "../src/daemon/promptLine.ts";
import { type HookEnv, Registry, type SessionRecord } from "../src/daemon/registry.ts";

const RULE = "─".repeat(100);
const MSG = "deploy to staging";

/** A terminal running Claude Code whose Enter is lost until `enterWorks` is set. */
function terminal() {
  const state = {
    prompt: "",
    enterWorks: false,
    submitted: [] as string[],
    typed: [] as string[],
    enters: 0,
  };
  const screen = () => ["⏺ Done.", RULE, `❯ ${state.prompt}`, RULE, "  ⏵⏵ bypass permissions on"].join("\n");
  const submit = () => {
    state.enters++;
    if (state.enterWorks && state.prompt) {
      state.submitted.push(state.prompt);
      state.prompt = "";
    }
  };
  const type = (text: string) => {
    state.typed.push(text);
    state.prompt += text;
  };
  const ops: TypeOps = {
    pty: async () => ({ ok: true }),
    tmuxScreen: async () => screen(),
    tmux: async (_s, _p, text) => type(text),
    tmuxEnter: async () => submit(),
    routes: (t) => (t === "iTerm.app" ? ["iterm"] : []),
    ttyOf: async () => "/dev/ttys004",
    peek: async () => ({ front: false, screen: screen() }),
    type: async (_r, _t, text) => {
      type(text);
      return true;
    },
    enter: async () => {
      submit();
      return true;
    },
    inFront: async () => true,
    sleep: async () => {},
  };
  return { ops, state, draft: () => promptDraft(screen()) };
}

function rig(env: HookEnv) {
  const db = openDb(":memory:");
  const events = new EventLog(db);
  const registry = new Registry(db, events);
  registry.touch("s1", { cwd: "/Users/me/Projects/web-shop", env });
  const handler = new HookHandler({
    db,
    events,
    registry,
    broker: new Broker(db, events),
    presence: { noteLocalActivity() {} } as unknown as PresenceMonitor,
    config: { previewChars: 600 } as RelayConfig,
  });
  const submitPrompt = (prompt: string) =>
    handler.handle(
      { payload: { hook_event_name: "UserPromptSubmit", session_id: "s1", cwd: "/x", prompt }, env: {} },
      new AbortController().signal,
    );
  return { session: registry.get("s1") as SessionRecord, submitPrompt };
}

function session(env: HookEnv): SessionRecord {
  return rig(env).session;
}

const opts = (more: Partial<DeliverOptions> = {}): DeliverOptions => ({
  userTypingNow: false,
  preferTyping: true,
  submitted: () => false,
  submitWaitMs: 10,
  ...more,
});

const TMUX: HookEnv = { tmux: "/tmp/resend-tmux.sock,1,0", tmuxPane: "%1", claudePid: 4242 };
const ITERM: HookEnv = { termProgram: "iTerm.app", claudePid: 4242 };

for (const [name, env, route] of [
  ["tmux", TMUX, "tmux"],
  ["iTerm2", ITERM, "iterm"],
] as const) {
  describe(`sending an unsent message again (${name})`, () => {
    test("presses Enter for the copy in the prompt instead of typing it twice", async () => {
      const t = terminal();
      const s = session(env);
      expect(await deliver(s, MSG, opts(), t.ops)).toEqual({ via: route, submitted: false });
      expect(t.draft()).toBe(MSG);

      t.state.enterWorks = true;
      const again = await deliver(s, MSG, opts({ submitted: () => t.state.submitted.length > 0 }), t.ops);
      expect(again).toEqual({ via: route });
      expect(t.state.typed).toEqual([MSG]);
      expect(t.state.submitted).toEqual([MSG]);
    });

    test("a different draft is stashed, and the message typed after it", async () => {
      const t = terminal();
      t.state.prompt = "fix the login bug";
      t.ops.tabKey = async (_route, _tty, key) => {
        if (key !== "stash") return false;
        t.state.prompt = "";
        return true;
      };
      t.ops.tmuxKey = async (_s, _p, key) => {
        if (key !== "stash") return;
        t.state.prompt = "";
      };
      expect(await deliver(session(env), MSG, opts(), t.ops)).toMatchObject({ via: route });
      expect(t.state.typed).toEqual([MSG]);
    });

    test("a draft that only starts like the message is a different draft: stashed, not sent with Enter", async () => {
      const t = terminal();
      t.state.prompt = `${MSG} and then roll back`;
      t.ops.tabKey = async (_route, _tty, key) => {
        if (key !== "stash") return false;
        t.state.prompt = "";
        return true;
      };
      t.ops.tmuxKey = async (_s, _p, key) => {
        if (key !== "stash") return;
        t.state.prompt = "";
      };
      await deliver(session(env), MSG, opts({ submitted: () => true }), t.ops);
      expect(t.state.enters).toBe(0);
      expect(t.state.typed).toEqual([MSG]);
    });
  });
}

describe("Claude's own suggestion on iTerm2", () => {
  test("a suggestion equal to the message is sent with Enter, as typing it would", async () => {
    const t = terminal();
    t.state.prompt = MSG;
    const enters: number[] = [];
    t.ops.enter = async () => {
      enters.push(1);
      t.state.submitted.push(t.state.prompt);
      return true;
    };
    const done = await deliver(
      session(ITERM),
      MSG,
      opts({ submitted: () => t.state.submitted.length > 0 }),
      t.ops,
    );
    expect(done).toEqual({ via: "iterm" });
    expect(t.state.typed).toEqual([]);
    expect(enters).toHaveLength(1);
  });
});

describe("an unsent copy on iTerm2 with no key pressed at the Mac", () => {
  test("a second send presses Enter for the copy and types nothing", async () => {
    const t = terminal();
    t.ops.noKeySincePrompt = () => true;
    const s = session(ITERM);
    expect(await deliver(s, MSG, opts(), t.ops)).toEqual({ via: "iterm", submitted: false });
    t.state.typed = [];
    t.state.enterWorks = true;
    await deliver(s, MSG, opts({ submitted: () => t.state.submitted.length > 0 }), t.ops);
    expect(t.state.typed).toEqual([]);
    expect(t.state.submitted).toEqual([MSG]);
  });
});

describe("an unsent message submitted at the Mac", () => {
  test("a task notification leaves the unsent message in the prompt", async () => {
    const t = terminal();
    const { session: s, submitPrompt } = rig(ITERM);
    expect(await deliver(s, MSG, opts(), t.ops)).toEqual({ via: "iterm", submitted: false });

    await submitPrompt("<task-notification>done</task-notification>");
    t.state.typed = [];
    const done = await deliver(s, MSG, opts(), t.ops);
    expect(done).toEqual({ via: "iterm", submitted: false });
    expect(t.state.typed).toEqual([]);
  });
});

describe("a pasted-text stub in the prompt after typing", () => {
  const LONG = "check the build\nand the tests\nthen report";

  test("the person's own stub with more text is not this message: no second Enter", async () => {
    const t = terminal();
    t.ops.tmuxScreen = async () =>
      ["⏺ Done.", RULE, "❯ [Pasted text #1 +40 lines] and also this", RULE].join("\n");
    t.ops.tmux = async () => {};
    await deliver(session(TMUX), "check the build", opts(), t.ops);
    expect(t.state.enters).toBe(0);
  });

  test("a stub alone stands for a multi-line message: Enter is pressed again", async () => {
    const t = terminal();
    t.ops.tmuxScreen = async () => ["⏺ Done.", RULE, "❯ [Pasted text #1 +2 lines]", RULE].join("\n");
    t.ops.tmux = async () => {};
    await deliver(session(TMUX), LONG, opts(), t.ops);
    expect(t.state.enters).toBe(1);
  });

  test("a stub alone is not a short single-line message", async () => {
    const t = terminal();
    t.ops.tmuxScreen = async () => ["⏺ Done.", RULE, "❯ [Pasted text #1 +40 lines]", RULE].join("\n");
    t.ops.tmux = async () => {};
    await deliver(session(TMUX), "check the build", opts(), t.ops);
    expect(t.state.enters).toBe(0);
  });

  test("another message with the same first 30 characters is not this one", async () => {
    const t = terminal();
    const other = "check the build on staging now and roll back";
    t.ops.tmuxScreen = async () => ["⏺ Done.", RULE, `❯ ${other}`, RULE].join("\n");
    t.ops.tmux = async () => {};
    await deliver(session(TMUX), "check the build on staging now, then deploy", opts(), t.ops);
    expect(t.state.enters).toBe(0);
  });
});
