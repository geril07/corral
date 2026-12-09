import { chmodSync, mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

/**
 * One schema step: SQL, or a function for a step that must look before it writes (`ALTER TABLE`
 * has no `IF NOT EXISTS`, and a development database can already be shaped like the target).
 */
export type Migration = string | ((db: DatabaseSync) => void);

/** The current fresh database schema. Older schemas are not upgraded by this rebuild. */
export const MIGRATIONS: readonly Migration[] = [
  `CREATE TABLE projects (
     id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE,
     default_base_branch TEXT NOT NULL, pinned_at INTEGER
   ) STRICT;
   CREATE TABLE tasks (
     id TEXT PRIMARY KEY, project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
     title TEXT NOT NULL, title_source TEXT NOT NULL DEFAULT 'user', source TEXT, prompt TEXT,
     primary_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
     branch TEXT, workspace_path TEXT NOT NULL, owns_worktree INTEGER NOT NULL,
     state TEXT NOT NULL, seen_at INTEGER, created_at INTEGER NOT NULL
   ) STRICT;
   CREATE INDEX tasks_by_project ON tasks(project_id);
   CREATE TABLE sessions (
     id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     kind TEXT NOT NULL, agent_session_id TEXT, state TEXT NOT NULL, created_at INTEGER NOT NULL,
     label TEXT, launch_spec TEXT,
     view TEXT NOT NULL DEFAULT 'terminal'
   ) STRICT;
   CREATE INDEX sessions_by_task ON sessions(task_id);
   CREATE TABLE session_launch_specs (
     session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
     spec TEXT NOT NULL
   ) STRICT;
   CREATE TABLE pull_requests (
     task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
     provider TEXT NOT NULL, host TEXT NOT NULL, number INTEGER NOT NULL, url TEXT NOT NULL,
     title TEXT NOT NULL, branch TEXT, base TEXT, state TEXT NOT NULL, state_reason TEXT,
     checks TEXT, fetched_at INTEGER, repository TEXT
   ) STRICT;`,
  // A development database can already carry the columns, so each step looks before it writes.
  (db) => {
    if (!tableHasColumn(db, "tasks", "snoozed_until"))
      db.exec("ALTER TABLE tasks ADD COLUMN snoozed_until INTEGER");
    if (!tableHasColumn(db, "tasks", "snoozed_at"))
      db.exec("ALTER TABLE tasks ADD COLUMN snoozed_at INTEGER");
  },
  (db) => {
    if (!tableHasColumn(db, "sessions", "launch_cwd"))
      db.exec("ALTER TABLE sessions ADD COLUMN launch_cwd TEXT");
    // Before attachment existed, the task binding was the cwd of every session.
    db.exec(`UPDATE sessions SET launch_cwd = (
      SELECT workspace_path FROM tasks WHERE tasks.id = sessions.task_id
    ) WHERE launch_cwd IS NULL`);
    if (!tableHasColumn(db, "tasks", "workspace_revision"))
      db.exec("ALTER TABLE tasks ADD COLUMN workspace_revision INTEGER NOT NULL DEFAULT 0");
    if (!tableHasColumn(db, "pull_requests", "workspace_revision"))
      db.exec("ALTER TABLE pull_requests ADD COLUMN workspace_revision INTEGER NOT NULL DEFAULT 0");
  },
  // Version 3 has two shipped shapes: this branch's launch directory and workspace revision, and
  // the model-choice branch's chat tables. A database from either must gain what it lacks. The
  // chat tables are created only when absent, so a model-choice database keeps its queued turns;
  // launch directories already backfilled by version 3 are left alone.
  (db) => {
    if (!tableHasColumn(db, "sessions", "launch_cwd")) {
      db.exec("ALTER TABLE sessions ADD COLUMN launch_cwd TEXT");
      db.exec(`UPDATE sessions SET launch_cwd = (
        SELECT workspace_path FROM tasks WHERE tasks.id = sessions.task_id
      ) WHERE launch_cwd IS NULL`);
    }
    if (!tableHasColumn(db, "tasks", "workspace_revision"))
      db.exec("ALTER TABLE tasks ADD COLUMN workspace_revision INTEGER NOT NULL DEFAULT 0");
    if (!tableHasColumn(db, "pull_requests", "workspace_revision"))
      db.exec("ALTER TABLE pull_requests ADD COLUMN workspace_revision INTEGER NOT NULL DEFAULT 0");
    // A chat's own choices are server state, not part of the immutable launch snapshot: the snapshot
    // says how the conversation was opened, these rows say what its next turn should run and what is
    // queued for it. The queue outlives a client and a server crash; its status, not a client's
    // optimism, decides whether it may be sent again.
    db.exec(`CREATE TABLE IF NOT EXISTS chat_session_selections (
       session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
       selection TEXT NOT NULL,
       updated_at INTEGER NOT NULL
     ) STRICT;
     CREATE TABLE IF NOT EXISTS chat_thinking_memory (
       scope TEXT NOT NULL,
       model TEXT NOT NULL,
       level TEXT NOT NULL,
       updated_at INTEGER NOT NULL,
       PRIMARY KEY (scope, model)
     ) STRICT;
     CREATE TABLE IF NOT EXISTS chat_queue (
       id TEXT PRIMARY KEY,
       session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
       text TEXT NOT NULL,
       selection TEXT,
       status TEXT NOT NULL,
       created_at INTEGER NOT NULL
     ) STRICT;
     CREATE INDEX IF NOT EXISTS chat_queue_by_session ON chat_queue(session_id);`);
  },
  // A thinking level is only usable if the live agent confirmed the explicit choice. Rows the
  // draft persisted from a catalog check (or from an earlier build) have no such evidence, so the
  // default marks them unconfirmed and they stay as data without being applied.
  (db) => {
    if (!tableHasColumn(db, "chat_thinking_memory", "confirmed"))
      db.exec("ALTER TABLE chat_thinking_memory ADD COLUMN confirmed INTEGER NOT NULL DEFAULT 0");
  },
  // OpenCode's remembered setting is a named variant or its explicit Default, not a thinking
  // level. A row carries one or the other; the empty level marks a variant row.
  (db) => {
    if (!tableHasColumn(db, "chat_thinking_memory", "variant"))
      db.exec("ALTER TABLE chat_thinking_memory ADD COLUMN variant TEXT");
  },
  `CREATE TABLE server_meta (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL
   ) STRICT;`,
  // A paired device's secret is stored only as a digest; `scopes` is a JSON array of AuthScope.
  `CREATE TABLE paired_devices (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     secret_hash TEXT NOT NULL UNIQUE,
     scopes TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     last_used_at INTEGER,
     revoked_at INTEGER
   ) STRICT;`,
  // Saved HTTPS origins are operator data, not configuration: they survive a restart and are
  // managed from the device list.
  `CREATE TABLE IF NOT EXISTS public_domains (
     origin TEXT PRIMARY KEY,
     created_at INTEGER NOT NULL
   ) STRICT;`,
  // Literal values lived only in this private table before profiles referenced secrets by name.
  // The column stays (STRICT tables reject a dropped one), so the leftover key is removed here;
  // a restart resolves the snapshot's remaining references fresh.
  (db) => {
    const rows = db.prepare("SELECT session_id, spec FROM session_launch_specs").all();
    const update = db.prepare("UPDATE session_launch_specs SET spec = ? WHERE session_id = ?");
    for (const row of rows) {
      const sessionId = row["session_id"];
      const text = row["spec"];
      if (typeof sessionId !== "string" || typeof text !== "string") continue;
      let spec: unknown;
      try {
        spec = JSON.parse(text);
      } catch {
        continue;
      }
      if (typeof spec !== "object" || spec === null || Array.isArray(spec)) continue;
      if (!("literalEnv" in spec)) continue;
      Reflect.deleteProperty(spec, "literalEnv");
      update.run(JSON.stringify(spec), sessionId);
    }
  },
];

/** Whether `table` already has `column`; the guard a conditional schema step writes. */
export function tableHasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all();
  return rows.some((row) => row["name"] === column);
}

export const DATABASE_FILE = "corral.db";

/** Opens `<dataDir>/corral.db`, creating the directory and bringing the schema up to date. */
export function openDatabase(dataDir: string): DatabaseSync {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  // `mode` on mkdir is filtered by the umask and ignored for an existing directory; the fixed mode
  // is what keeps a later file private even when the directory was created world-readable.
  chmodSync(dataDir, 0o700);
  const db = new DatabaseSync(join(dataDir, DATABASE_FILE));
  try {
    db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    migrate(db, MIGRATIONS);
  } catch (error) {
    db.close();
    throw error;
  }
  // The database carries tasks, prompts and private launch data. SQLite creates the main and WAL
  // files with the umask, so set the owner-only mode after they exist; a file SQLite did not
  // create (no `-shm` yet) is simply absent.
  for (const suffix of ["", "-wal", "-shm"]) {
    const file = join(dataDir, DATABASE_FILE + suffix);
    try {
      chmodSync(file, 0o600);
    } catch (error) {
      if (!isErrno(error, "ENOENT")) throw error;
    }
  }
  return db;
}

/** Whether `error` is the named filesystem errno, without asserting its shape. */
function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

export function migrate(db: DatabaseSync, migrations: readonly Migration[]): void {
  const applied = schemaVersion(db);
  if (applied > migrations.length)
    throw new Error(
      `database schema version ${applied} is newer than this server knows (${migrations.length})`,
    );
  for (let version = applied; version < migrations.length; version++) {
    db.exec("BEGIN");
    try {
      const step = migrations[version]!;
      if (typeof step === "string") db.exec(step);
      else step(db);
      db.exec(`PRAGMA user_version = ${version + 1}`);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}

export function schemaVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get();
  return Number(row?.["user_version"] ?? 0);
}
