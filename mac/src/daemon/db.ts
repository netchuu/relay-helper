import { Database } from "bun:sqlite";
import type { TurnAgentStop } from "../../../protocol/index.ts";
import { hostIdOf } from "../shell/ptyHost.ts";
import { type ChannelAddress, kindOf } from "./channel.ts";

/** Adds the ledger columns unless the table already has them (a database replayed from an older version keeps them). */
function migrateMessageLedger(db: Database): void {
  const have = new Set(
    (db.query("PRAGMA table_info(sent_messages)").all() as { name: string }[]).map((c) => c.name),
  );
  if (!have.has("state")) db.exec("ALTER TABLE sent_messages ADD COLUMN state TEXT NOT NULL DEFAULT 'typed'");
  if (!have.has("turn_id")) db.exec("ALTER TABLE sent_messages ADD COLUMN turn_id TEXT");
  if (!have.has("reason")) db.exec("ALTER TABLE sent_messages ADD COLUMN reason TEXT");
}

/** Turns the old route columns into channel records; a terminal in Relay's own host shape keeps its host id. */
function migrateChannels(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS session_channels (
    session_id  TEXT PRIMARY KEY,
    kind        TEXT NOT NULL,
    address     TEXT NOT NULL,
    resolved_at INTEGER NOT NULL,
    moved_at    INTEGER
  );`);
  const rows = db
    .query(
      `SELECT s.id, s.terminal, s.tmux_pane, s.tmux_socket, s.socket_path, s.socket_token, s.pty_socket, s.pty_token,
              s.updated_at, p.wezterm_pane, p.wezterm_socket, p.kitty_listen_on, p.kitty_window_id, m.moved_at
       FROM sessions s LEFT JOIN session_panes p ON p.session_id = s.id LEFT JOIN moved_sessions m ON m.session_id = s.id`,
    )
    .all() as Record<string, string | number | null>[];
  const put = db.query(
    "INSERT OR IGNORE INTO session_channels (session_id, kind, address, resolved_at, moved_at) VALUES (?, ?, ?, ?, ?)",
  );
  for (const r of rows) {
    const address: ChannelAddress = {
      terminal: (r.terminal as string) ?? null,
      socket: (r.socket_path as string) ?? null,
      token: (r.socket_token as string) ?? null,
      tmuxPane: (r.tmux_pane as string) ?? null,
      tmuxSocket: (r.tmux_socket as string) ?? null,
      ptySocket: (r.pty_socket as string) ?? null,
      ptyToken: (r.pty_token as string) ?? null,
      hostId: r.pty_socket ? hostIdOf(r.pty_socket as string) : null,
      weztermPane: (r.wezterm_pane as string) ?? null,
      weztermSocket: (r.wezterm_socket as string) ?? null,
      kittyListenOn: (r.kitty_listen_on as string) ?? null,
      kittyWindowId: (r.kitty_window_id as string) ?? null,
    };
    put.run(
      r.id as string,
      kindOf(address),
      JSON.stringify(address),
      r.updated_at as number,
      (r.moved_at as number) ?? null,
    );
  }
}

/** Ordered migrations: never edit a shipped one, append (`PRAGMA user_version` counts those applied). */
const MIGRATIONS: (string | ((db: Database) => void))[] = [
  `
  CREATE TABLE sessions (
    id            TEXT PRIMARY KEY,
    name          TEXT,
    cwd           TEXT NOT NULL,
    project       TEXT NOT NULL,
    branch        TEXT,
    kind          TEXT NOT NULL DEFAULT 'unknown',
    status        TEXT NOT NULL DEFAULT 'idle',
    title         TEXT,
    pid           INTEGER,
    terminal      TEXT,
    tmux_pane     TEXT,
    tmux_socket   TEXT,
    socket_path   TEXT,
    socket_token  TEXT,
    transcript    TEXT,
    started_at    INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL,
    ended_at      INTEGER,
    last_summary  TEXT
  );
  CREATE INDEX sessions_status ON sessions(status);

  CREATE TABLE turns (
    id          TEXT PRIMARY KEY,
    session_id  TEXT NOT NULL,
    prompt      TEXT,
    full_text   TEXT,
    summary     TEXT,
    truncated   INTEGER NOT NULL DEFAULT 0,
    stats_json  TEXT,
    failed      INTEGER NOT NULL DEFAULT 0,
    started_at  INTEGER,
    ended_at    INTEGER
  );
  CREATE INDEX turns_session ON turns(session_id, started_at);

  CREATE TABLE prompts (
    id             TEXT PRIMARY KEY,
    session_id     TEXT NOT NULL,
    kind           TEXT NOT NULL,
    tool_name      TEXT NOT NULL,
    tool_input     TEXT NOT NULL,
    suggestions    TEXT,
    payload_json   TEXT NOT NULL,
    status         TEXT NOT NULL DEFAULT 'open',
    resolved_by    TEXT,
    answer_json    TEXT,
    created_at     INTEGER NOT NULL,
    resolved_at    INTEGER
  );
  CREATE INDEX prompts_open ON prompts(status, session_id);

  CREATE TABLE events (
    seq        INTEGER PRIMARY KEY AUTOINCREMENT,
    ts         INTEGER NOT NULL,
    type       TEXT NOT NULL,
    data_json  TEXT NOT NULL
  );

  CREATE TABLE devices (
    id            TEXT PRIMARY KEY,
    name          TEXT NOT NULL,
    token_hash    TEXT NOT NULL UNIQUE,
    created_at    INTEGER NOT NULL,
    last_seen_at  INTEGER,
    revoked_at    INTEGER,
    apns_token    TEXT
  );

  CREATE TABLE pairing_codes (
    code_hash   TEXT PRIMARY KEY,
    expires_at  INTEGER NOT NULL,
    used_at     INTEGER
  );

  CREATE TABLE audit (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    ts      INTEGER NOT NULL,
    actor   TEXT NOT NULL,
    action  TEXT NOT NULL,
    detail  TEXT
  );

  CREATE TABLE settings (
    key    TEXT PRIMARY KEY,
    value  TEXT NOT NULL
  );
  `,
  // 2: which APNs environment a device's token belongs to (debug builds use the sandbox).
  `ALTER TABLE devices ADD COLUMN apns_env TEXT;`,
  // 3: which push service apns_token belongs to: 'apns' (iOS, also when NULL) or 'fcm' (Android).
  `ALTER TABLE devices ADD COLUMN push_platform TEXT;`,
  // 4: per-phone key (base64, 32 bytes) that encrypts notification text so only that phone can read it.
  `ALTER TABLE devices ADD COLUMN push_key TEXT;`,
  // 5: the `relay shell` pseudo-terminal a session runs in (Zed's terminal), for typed replies.
  `ALTER TABLE sessions ADD COLUMN pty_socket TEXT; ALTER TABLE sessions ADD COLUMN pty_token TEXT;`,
  // 6: a name given from a phone (session.rename). Kept apart from `name`, which Claude Code keeps updating.
  `ALTER TABLE sessions ADD COLUMN custom_name TEXT;`,
  // 7: when the session was pinned to the top of the Sessions list from a phone (session.pin); NULL = not pinned.
  `ALTER TABLE sessions ADD COLUMN pinned_at INTEGER;`,
  // 8: a turn the user stopped (session.interrupt, or Esc at the computer).
  `ALTER TABLE turns ADD COLUMN stopped INTEGER NOT NULL DEFAULT 0;`,
  // 9: a finished turn's steps (turn-steps): {steps, stepsMore?} as JSON; NULL for turns from before.
  `ALTER TABLE turns ADD COLUMN steps_json TEXT;`,
  // replies waiting for the Mac to be unlocked (desktop-ide-delivery).
  `CREATE TABLE IF NOT EXISTS queued_replies (
     id         INTEGER PRIMARY KEY AUTOINCREMENT,
     session_id TEXT NOT NULL,
     text       TEXT NOT NULL,
     created_at INTEGER NOT NULL
   );`,
  // 11: what Claude wrote between tool calls (live-messages): {messages, messagesMore?} as JSON; NULL when none.
  `ALTER TABLE turns ADD COLUMN messages_json TEXT;`,
  // 12: photos and files sent from a phone (attachments). finished_at is NULL while uploading; path is the saved
  // file once finished; removed_at is set when the file was cleaned up (the row stays, so old prompts still show it).
  `CREATE TABLE IF NOT EXISTS attachments (
     id          TEXT PRIMARY KEY,
     session_id  TEXT NOT NULL,
     name        TEXT NOT NULL,
     mime        TEXT NOT NULL,
     size        INTEGER NOT NULL,
     sha256      TEXT NOT NULL,
     path        TEXT,
     created_at  INTEGER NOT NULL,
     finished_at INTEGER,
     removed_at  INTEGER
   );
   CREATE INDEX IF NOT EXISTS attachments_session ON attachments(session_id);`,
  // 13: what a queued reply waits for: NULL = unlock, "pause" = a pause in typing at the Mac. Rebuilt, so it
  // also runs on a database that already has the column.
  `CREATE TABLE queued_replies_13 (
     id         INTEGER PRIMARY KEY AUTOINCREMENT,
     session_id TEXT NOT NULL,
     text       TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     waits_for  TEXT
   );
   INSERT INTO queued_replies_13 (id, session_id, text, created_at)
     SELECT id, session_id, text, created_at FROM queued_replies;
   DROP TABLE queued_replies;
   ALTER TABLE queued_replies_13 RENAME TO queued_replies;`,
  // 14: the phone's ids of messages that were delivered (sentMessages.ts), so Try Again after a helper restart
  // doesn't type one twice.
  `CREATE TABLE IF NOT EXISTS sent_messages (
     session_id TEXT NOT NULL,
     send_id    TEXT NOT NULL,
     via        TEXT NOT NULL,
     at         INTEGER NOT NULL,
     PRIMARY KEY (session_id, send_id)
   );`,
  // 15: the Inbox history (newest closed prompts) reads this index instead of sorting every closed prompt.
  `CREATE INDEX IF NOT EXISTS prompts_recent ON prompts(status, resolved_at);`,
  // 16: the WezTerm pane and the kitty window a session runs in (paneTerminals.ts), to type replies there. A table of
  // its own, so it also runs on a database that was moved back to an older version.
  `CREATE TABLE IF NOT EXISTS session_panes (
     session_id      TEXT PRIMARY KEY,
     wezterm_pane    TEXT,
     wezterm_socket  TEXT,
     kitty_listen_on TEXT,
     kitty_window_id TEXT
   );`,
  // 17: attachments typed with a turn's prompt, in order ("[Image #N]" alone doesn't say which files).
  // Its own table, so it also runs on a database moved back to an older version.
  `CREATE TABLE IF NOT EXISTS turn_attachments (
     turn_id       TEXT NOT NULL,
     attachment_id TEXT NOT NULL,
     position      INTEGER NOT NULL,
     PRIMARY KEY (turn_id, position)
   );`,
  // 18: the phone's id of a queued reply, so a held one is reported under it when it is typed in later.
  // Rebuilt, so it also runs on a database that already has the column.
  `CREATE TABLE queued_replies_18 (
     id         INTEGER PRIMARY KEY AUTOINCREMENT,
     session_id TEXT NOT NULL,
     text       TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     waits_for  TEXT,
     send_id    TEXT
   );
   INSERT INTO queued_replies_18 (id, session_id, text, created_at, waits_for)
     SELECT id, session_id, text, created_at, waits_for FROM queued_replies;
   DROP TABLE queued_replies;
   ALTER TABLE queued_replies_18 RENAME TO queued_replies;`,
  // 19: when a chat from the phone's own terminal was continued in the person's terminal.
  `CREATE TABLE IF NOT EXISTS moved_sessions (session_id TEXT PRIMARY KEY, moved_at INTEGER NOT NULL);`,
  // 20: when the process behind a session's `pid` started, so a pid the system gave to something else later isn't taken
  // for the session. A table of its own, so it also runs on a database that was moved back to an older version.
  `CREATE TABLE IF NOT EXISTS session_pid_starts (session_id TEXT PRIMARY KEY, pid_start INTEGER NOT NULL);`,
  // 21: an id for this event log, made with the database, so a phone notices when the log started again.
  `INSERT OR IGNORE INTO settings (key, value) VALUES ('eventLogId', json_quote(lower(hex(randomblob(8)))));`,
  // 22: chats the helper stopped for being idle, and the pid of the process it stopped (its late hooks are not the chat's).
  `CREATE TABLE IF NOT EXISTS idle_stopped_sessions (session_id TEXT PRIMARY KEY, stopped_at INTEGER NOT NULL, stopped_pid INTEGER);`,
  // 23: why a session ended (SessionEnd's reason, or closed / stopped when no hook said). A table of its own, so it also runs on a database moved back to an older version.
  `CREATE TABLE IF NOT EXISTS session_end_reasons (session_id TEXT PRIMARY KEY, reason TEXT NOT NULL);`,
  // 24: the chat that took over after /clear or /resume, and the one a chat took over from.
  `CREATE TABLE IF NOT EXISTS session_links (session_id TEXT PRIMARY KEY, replaced_by TEXT, replaces TEXT);`,
  // 25: the terminal dialog a question prompt stands for (kind and title). A table of its own, so it also runs on a database moved back to an older version.
  `CREATE TABLE IF NOT EXISTS prompt_dialogs (prompt_id TEXT PRIMARY KEY, dialog_json TEXT NOT NULL);`,
  // 26: the slash command behind a turn Claude Code ran without the model.
  `CREATE TABLE IF NOT EXISTS turn_commands (turn_id TEXT PRIMARY KEY, name TEXT NOT NULL, args TEXT);`,
  // 27: what a `!` command printed. A table of its own, so it also runs on a database moved back to an older version.
  `CREATE TABLE IF NOT EXISTS turn_bash (turn_id TEXT PRIMARY KEY, stdout TEXT NOT NULL, stderr TEXT NOT NULL, cut INTEGER NOT NULL DEFAULT 0);`,
  // 28: the background agent a turn typed by the helper stops; the phone shows a small line for such a turn.
  // `stopped` is whether Claude's TaskStop for it went through, NULL while the turn runs.
  `CREATE TABLE IF NOT EXISTS turn_agent_stops (turn_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, name TEXT NOT NULL, stopped INTEGER);`,
  // 29: the phone's commands by their cmdId (commands.ts): started before the command runs, finished after, so an id never runs twice.
  `CREATE TABLE IF NOT EXISTS commands (cmd_id TEXT PRIMARY KEY, method TEXT NOT NULL, state TEXT NOT NULL, outcome_json TEXT, at INTEGER NOT NULL);`,
  // 30: Claude Code's id of the turn a row stands for, one row per session and id. A table of its own, so it also runs on a database moved back to an older version.
  `CREATE TABLE IF NOT EXISTS turn_prompt_ids (turn_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, prompt_id TEXT NOT NULL, UNIQUE (session_id, prompt_id));`,
  // 31: each session's change counter (`rev`), kept so it keeps rising across restarts. A table of its own, so it also runs on a database moved back to an older version.
  `CREATE TABLE IF NOT EXISTS session_revs (session_id TEXT PRIMARY KEY, rev INTEGER NOT NULL);`,
  // 32: one channel record per session (channel.ts) in place of the route columns of `sessions`, `session_panes` and
  // `moved_sessions`, which stay for a database moved back to an older version.
  migrateChannels,
  // 33: the message ledger: each phone message's state, the turn it started and why it failed (sentMessages.ts). Rows from before are delivered ones, so they read as typed.
  migrateMessageLedger,
];

/** The schema version a fully migrated database has. Tests compare with this, not a number. */
export const SCHEMA_VERSION = MIGRATIONS.length;

export type DB = Database;

export function openDb(path: string): DB {
  const db = new Database(path, { create: true, strict: true });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 3000;");
  migrate(db);
  return db;
}

function migrate(db: DB): void {
  const row = db.query("PRAGMA user_version").get() as { user_version: number };
  for (let v = row.user_version; v < MIGRATIONS.length; v++) {
    const step = MIGRATIONS[v];
    if (step === undefined) break;
    db.transaction(() => {
      if (typeof step === "string") db.exec(step);
      else step(db);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    })();
  }
}

export function getSetting<T>(db: DB, key: string, fallback: T): T {
  const row = db.query("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | null;
  if (!row) return fallback;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return fallback;
  }
}

export function setSetting(db: DB, key: string, value: unknown): void {
  db.query(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, JSON.stringify(value));
}

export function audit(db: DB, actor: string, action: string, detail?: unknown): void {
  db.query("INSERT INTO audit (ts, actor, action, detail) VALUES (?, ?, ?, ?)").run(
    Date.now(),
    actor,
    action,
    detail === undefined ? null : JSON.stringify(detail),
  );
}

/** The background agent a turn stops, when the helper typed its prompt for that. */
export function agentStopField(db: DB, turnId: string): { agentStop?: TurnAgentStop } {
  const row = db
    .query("SELECT task_id, name, stopped FROM turn_agent_stops WHERE turn_id = ?")
    .get(turnId) as {
    task_id: string;
    name: string;
    stopped: number | null;
  } | null;
  if (!row) return {};
  const stopped = row.stopped === null ? {} : { stopped: row.stopped === 1 };
  return { agentStop: { taskId: row.task_id, name: row.name, ...stopped } };
}
