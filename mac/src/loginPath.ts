import { delimiter } from "node:path";
import { CHILD_PATH } from "./config.ts";

const START = "__relay_path_start__";
const END = "__relay_path_end__";
const TIMEOUT_MS = 4000;

type Shell = { bin: string; args: string[] };

function shellCommand(shell: string): Shell {
  const name = shell.split("/").pop() ?? "";
  // -i also reads .zshrc and config.fish, where bun, nvm and cargo add themselves; a bash login shell skips .bashrc, so it is sourced.
  // fish joins a quoted $PATH with colons; startup files may print, so the value sits between markers.
  const print =
    name === "fish"
      ? `echo ${START}(string join : $PATH)${END}`
      : name === "bash"
        ? `[ -f ~/.bashrc ] && . ~/.bashrc; printf '%s' "${START}${"$"}{PATH}${END}"`
        : `printf '%s' "${START}${"$"}{PATH}${END}"`;
  return { bin: shell, args: ["-i", "-l", "-c", print] };
}

/** The PATH the person's login shell builds, or null when it can't be read in time. */
export async function readLoginPath(
  shell: string | undefined = process.env.SHELL,
  timeoutMs = TIMEOUT_MS,
): Promise<string | null> {
  if (!shell || process.platform === "win32") return null;
  const { bin, args } = shellCommand(shell);
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn([bin, ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      env: { ...process.env, PATH: CHILD_PATH },
    });
  } catch {
    return null;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      proc.kill("SIGKILL");
      resolve(null);
    }, timeoutMs);
  });
  const read = (async () => {
    const out = await new Response(proc.stdout as ReadableStream).text();
    if ((await proc.exited) !== 0) return null;
    const from = out.lastIndexOf(START);
    const to = out.indexOf(END, from);
    if (from === -1 || to === -1) return null;
    const value = out.slice(from + START.length, to).trim();
    return value.includes("/") ? value : null;
  })().catch(() => null);
  try {
    return await Promise.race([read, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/** Login-shell directories first, then any of the helper's own that the shell left out. */
export function mergePath(login: string | null): string {
  if (!login) return CHILD_PATH;
  return [...new Set([...login.split(delimiter), ...CHILD_PATH.split(delimiter)])]
    .filter(Boolean)
    .join(delimiter);
}

let cached: Promise<string> | null = null;

/** PATH for a chat's Claude Code, read from the login shell once per daemon run. */
export function sessionPath(): Promise<string> {
  cached ??= readLoginPath().then(mergePath);
  return cached;
}
