/** Wraps an installed hook command for a recording: logs what fired, what it replied, and whether it was killed. */
import { appendFileSync, existsSync, readFileSync } from "node:fs";

const [log, ...command] = process.argv.slice(2) as [string, ...string[]];
const input = await Bun.stdin.text();
const payload = JSON.parse(input) as Record<string, unknown>;
const path = String(payload.transcript_path ?? "");
const lines = () => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).length : 0);
const id = crypto.randomUUID();
const write = (entry: object) => appendFileSync(log, `${JSON.stringify({ at: Date.now(), ...entry })}\n`);

write({ kind: "hook", id, lines: lines(), payload });
const child = Bun.spawn(["sh", "-c", command.join(" ")], {
  stdin: new Blob([input]),
  stdout: "pipe",
  // The helper takes its parent for Claude Code, which here would be this wrapper.
  env: { ...process.env, CLAUDE_PID: process.env.CLAUDE_PID ?? String(process.ppid) },
});
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
  process.on(signal, () => {
    write({ kind: "killed", id, lines: lines() });
    child.kill();
    process.exit(0);
  });
const stdout = await new Response(child.stdout).text();
await child.exited;
if (payload.hook_event_name === "PermissionRequest") write({ kind: "reply", id, lines: lines(), stdout });
process.stdout.write(stdout);
