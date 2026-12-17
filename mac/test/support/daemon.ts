// Every HookHandler a test builds is wired as the daemon wires it, with a session ledger and a stopper: without
// the ledger a test runs a helper nobody runs. Preloaded (bunfig.toml), so a new test can't leave it out.
import { mock } from "bun:test";
import * as hooks from "../../src/daemon/hooks.ts";
import { SessionLedger } from "../../src/daemon/ledger.ts";
import { MessageTracker } from "../../src/daemon/messages.ts";
import type { Registry } from "../../src/daemon/registry.ts";
import { SentMessages } from "../../src/daemon/sentMessages.ts";
import { StepTracker } from "../../src/daemon/steps.ts";
import { TurnStopper } from "../../src/daemon/stop.ts";

const wiredDeps = new WeakMap<Registry, hooks.HookDeps>();

function wire(deps: hooks.HookDeps): hooks.HookDeps {
  const { db, events, registry, broker, config } = deps;
  if (!deps.ledger) {
    deps.ledger = new SessionLedger();
    registry.useLedger(deps.ledger);
  }
  deps.steps ??= new StepTracker(events);
  deps.messages ??= new MessageTracker(events);
  deps.sent ??= new SentMessages(undefined, undefined, undefined, db);
  const { steps, messages, held, sent } = deps;
  deps.stopper ??= new TurnStopper({ db, events, registry, broker, config, steps, messages, held, sent });
  wiredDeps.set(registry, deps);
  return deps;
}

// Read before the mock: it replaces what the module's names point to.
const real = { ...hooks };

class WiredHookHandler extends real.HookHandler {
  constructor(deps: hooks.HookDeps) {
    super(wire(deps));
  }
}

mock.module("../../src/daemon/hooks.ts", () => ({ ...real, HookHandler: WiredHookHandler }));

/** The next `claude agents` snapshot reports this session so. */
export function agentsReport(
  registry: Registry,
  sessionId: string,
  status: "idle" | "busy" | "waiting",
): void {
  const deps = wiredDeps.get(registry);
  if (!deps?.ledger || !deps.stopper) throw new Error("no HookHandler was built on this registry");
  const { ledger } = deps;
  const listed = { idle: "idle", working: "busy", waiting: "waiting" } as const;
  // The other live sessions are listed as they are: one the list misses twice has ended.
  const rows = [...new Set([...ledger.ids(), sessionId])].flatMap((id) => {
    const entry = ledger.get(id);
    const said = id === sessionId ? status : listed[entry?.status as keyof typeof listed];
    return said ? [{ sessionId: id, kind: "interactive", pid: entry?.pid ?? 4242, status: said }] : [];
  });
  // Later than every fact so far, or the ledger takes it for an older look.
  const at = Math.max(Date.now(), ...ledger.ids().map((id) => ledger.get(id)?.observedAt ?? 0)) + 1;
  ledger.snapshot(rows, at);
  deps.stopper.followSnapshot(ledger);
}
