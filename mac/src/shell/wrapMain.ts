// The `claude` program in ~/.relay/bin: a small entry that starts faster than the whole `relay`, since it
// loads only the wrapper.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { relayHome } from "../home.ts";
import { passThrough, runWrap } from "./ptyWrap.ts";
import { findRealClaude } from "./realClaude.ts";

const bin = join(relayHome(), "bin");
const claude = findRealClaude(process.env, [bin, dirname(process.execPath)]);
if (!claude) {
  console.error("claude: Claude Code isn't installed (no `claude` on PATH).");
  process.exit(127);
}
const args = process.argv.slice(2);
// Relay must never be the reason `claude` doesn't start. The helper may start later: the wrap offers itself until it hears.
const wrapped = !process.env.RELAY_NO_WRAP && existsSync(join(bin, "relay"));
process.exit(
  wrapped ? await runWrap(["--claude", claude, "--", ...args]) : await passThrough([claude, ...args]),
);
