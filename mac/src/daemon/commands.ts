import type { CommandStatus } from "../../../protocol/index.ts";
import type { DB } from "./db.ts";
import type { RpcOutcome } from "./rpc.ts";

/** How long a command's id and result are kept: longer than a phone waits to hear what became of it. */
export const COMMAND_TTL_MS = 7 * 24 * 3600_000;

/** What a call returned: the `{result}` or `{error}` the phone got, or would have got. */
export type CommandOutcome = RpcOutcome;

type Row = { state: "started" | "done" | "failed"; outcome_json: string | null };

/**
 * Phone commands by their `cmdId`, one row per id in the `commands` table. A row is written (`started`) before the
 * command runs and finished (`done` or `failed`) after, so an id is never run twice: a repeat gets the stored
 * outcome, waits for the run still on its way, or, when the helper stopped between `started` and the end, is
 * `unknown`, since the command may or may not have taken effect. A `failed` command ran into an error, so a repeat
 * (Try Again) runs it again.
 */
export class Commands {
  private readonly running = new Map<string, Promise<CommandOutcome>>();

  constructor(
    private readonly db: DB,
    private readonly now: () => number = Date.now,
  ) {}

  /** Runs `run` once per id. Returns the outcome, and whether it came from an earlier run. */
  async once(
    cmdId: string,
    method: string,
    run: () => Promise<CommandOutcome>,
  ): Promise<{ outcome: CommandOutcome; repeat: boolean } | { unknown: true }> {
    const live = this.running.get(cmdId);
    if (live) return { outcome: await live, repeat: true };
    this.prune();
    const row = this.row(cmdId);
    if (row?.state === "done" && row.outcome_json)
      return { outcome: JSON.parse(row.outcome_json) as CommandOutcome, repeat: true };
    if (row?.state === "started") return { unknown: true };
    this.write(cmdId, method, "started", null);
    const going = run().then(
      (outcome) => {
        this.write(cmdId, method, "error" in outcome ? "failed" : "done", outcome);
        return outcome;
      },
      (err) => {
        this.write(cmdId, method, "failed", null);
        throw err;
      },
    );
    this.running.set(cmdId, going);
    const finish = () => this.running.delete(cmdId);
    going.then(finish, finish);
    return { outcome: await going, repeat: false };
  }

  /** Where each id stands; an id never seen, or one cut off by a restart, is `unknown`. */
  status(cmdIds: string[]): CommandStatus[] {
    return cmdIds.map((cmdId): CommandStatus => {
      if (this.running.has(cmdId)) return { cmdId, state: "pending" };
      const row = this.row(cmdId);
      if (row?.state === "done") {
        const outcome = row.outcome_json ? (JSON.parse(row.outcome_json) as CommandOutcome) : null;
        return outcome && "result" in outcome
          ? { cmdId, state: "done", result: outcome.result }
          : { cmdId, state: "done" };
      }
      if (row?.state === "failed") {
        const outcome = row.outcome_json ? (JSON.parse(row.outcome_json) as CommandOutcome) : null;
        return outcome && "error" in outcome
          ? { cmdId, state: "failed", result: outcome.error }
          : { cmdId, state: "failed" };
      }
      return { cmdId, state: "unknown" };
    });
  }

  private row(cmdId: string): Row | null {
    return this.db
      .query("SELECT state, outcome_json FROM commands WHERE cmd_id = ?")
      .get(cmdId) as Row | null;
  }

  private write(cmdId: string, method: string, state: Row["state"], outcome: CommandOutcome | null): void {
    this.db
      .query(
        `INSERT INTO commands (cmd_id, method, state, outcome_json, at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(cmd_id) DO UPDATE SET state = excluded.state, outcome_json = excluded.outcome_json, at = excluded.at`,
      )
      .run(cmdId, method, state, outcome ? JSON.stringify(outcome) : null, this.now());
  }

  private prune(): void {
    this.db.query("DELETE FROM commands WHERE at < ?").run(this.now() - COMMAND_TTL_MS);
  }
}
