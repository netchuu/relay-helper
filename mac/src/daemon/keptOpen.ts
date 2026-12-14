import type { Broker } from "./broker.ts";
import type { DB } from "./db.ts";
import type { Registry } from "./registry.ts";
import type { TurnStopper } from "./stop.ts";

/** A chat kept open after the computer went down: the turn that was running ended with it, and so did its prompts. */
export function closeOnKeptOpen(d: {
  db: DB;
  registry: Registry;
  broker: Broker;
  stopper: TurnStopper;
  dialogs?: { hookCleared(id: string): void };
}): void {
  d.registry.onKeptOpen = (id) => {
    d.broker.settleFromSessionEvent(id, { hookEventName: "SessionEnd" });
    d.dialogs?.hookCleared(id);
    const open = d.db
      .query<{ id: string }, [string]>(
        "SELECT id FROM turns WHERE session_id = ? AND ended_at IS NULL AND full_text IS NULL AND started_at IS NOT NULL",
      )
      .all(id);
    for (const turn of open) d.stopper.endFailed(turn.id);
  };
}
