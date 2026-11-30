/** Claude Code's background agent manager: the rows under the prompt that the Down key moves into. */
import { styledLine } from "./promptLine.ts";
import { sameCommand } from "./tasksPanel.ts";

export interface ManagerRow {
  text: string;
  /** The text split at two spaces and at " · ": type, title, status, time. */
  parts: string[];
}

export interface AgentManager {
  /** `footer`: the plain prompt with its hint; `pill`: the shell count is selected; `list`: a row is selected. */
  mode: "footer" | "pill" | "list";
  rows: ManagerRow[];
  /** Index in `rows` of the selected row, -1 when none. */
  cursor: number;
  /** What `x` does on the selected row. */
  action: "stop" | "clear" | null;
}

const HINT = /↓ to (?:manage|resume)|enter to view tasks|↑\/↓ to select|enter to view · x to (?:stop|clear)/;
const ROW = /^\s*(❯\s+)?(\S)\s+(\S.*?)\s*$/;
const ENDED = /^(?:stopped|completed|failed|killed|done|cancelled|error)\b/i;

/** The manager as the screen shows it now, or null when no hint line of it is on screen. */
export function readAgentManager(screen: string): AgentManager | null {
  const lines = screen
    .replace(/\r/g, "")
    .split("\n")
    .map((l) => styledLine(l).text.replace(/\s+$/, ""));
  let at = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (HINT.test(lines[i] as string)) {
      at = i;
      break;
    }
  }
  if (at < 0) return null;
  const hint = lines[at] as string;
  const rows: ManagerRow[] = [];
  let cursor = -1;
  for (const line of lines.slice(at + 1)) {
    if (!line.trim()) continue;
    const m = ROW.exec(line);
    if (!m) return null;
    if (m[1]) cursor = rows.length;
    const text = (m[3] as string).trim();
    rows.push({ text, parts: text.split(/\s{2,}|\s·\s/).map((p) => p.trim()) });
  }
  const mode = /enter to view tasks/.test(hint)
    ? "pill"
    : /↑\/↓ to select|enter to view · x to/.test(hint)
      ? "list"
      : "footer";
  const action = /x to stop/.test(hint) ? "stop" : /x to clear/.test(hint) ? "clear" : null;
  if (mode === "list" && cursor < 0) return null;
  return { mode, rows, cursor, action };
}

const isMain = (row: ManagerRow) => row.text === "main";

/** Whether the row is an agent that has ended (stopped, finished, failed). */
export function rowEnded(row: ManagerRow): boolean {
  return row.parts.some((p) => ENDED.test(p));
}

/** Indexes of the live agent rows whose title is `title` as a whole part (the type and status parts never count). */
export function rowsTitled(manager: AgentManager, title: string): number[] {
  return manager.rows.flatMap((row, i) =>
    !isMain(row) && !rowEnded(row) && row.parts.slice(1).some((p) => sameCommand(p, title)) ? [i] : [],
  );
}

/** Whether a row titled `title` exists at all, ended or not. */
export function rowsEverTitled(manager: AgentManager, title: string): number[] {
  return manager.rows.flatMap((row, i) =>
    !isMain(row) && row.parts.slice(1).some((p) => sameCommand(p, title)) ? [i] : [],
  );
}
