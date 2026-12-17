/** A hook for a recording session: logs what fired and how long the transcript was then. */
import { appendFileSync, existsSync, readFileSync } from "node:fs";

const [log, mode] = process.argv.slice(2) as [string, string?];
const payload = JSON.parse(await Bun.stdin.text()) as Record<string, unknown>;
const path = String(payload.transcript_path ?? "");
const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).length : 0;
appendFileSync(log, `${JSON.stringify({ at: Date.now(), lines, payload })}\n`);
if (mode === "block" && payload.hook_event_name === "PreCompact") {
  console.error("Compaction is blocked by a hook.");
  process.exit(2);
}
