import { chmodSync, mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

/** One schema step: SQL, or a function for migrations that need programmatic logic. */
export type Migration = string | ((db: DatabaseSync) => void);

/**
 * The v1 baseline schema. All tables are STRICT; foreign keys are enforced on open.
 *
 * `chat_session_selections`, `chat_thinking_memory`, and `chat_queue` are server-owned chat state
 * kept apart from the immutable launch snapshot (`sessions.launch_spec` / `session_launch_specs`).
 * A paired device's secret is stored only as a digest (`secret_hash`); `scopes` is a JSON array of
 * `AuthScope`. Saved HTTPS origins (`public_domains`) are operator data, not configuration.
 */
/**
 * The text one chat row contributes to the full-text index. A tool call indexes the fields a user
 * searches by (name, changed path, arguments), never its whole result, so an output blob cannot
 * dominate the index.
 */
function searchableFrom(prefix: string): string {
  return `CASE ${prefix}.kind
      WHEN 'user-message' THEN COALESCE(json_extract(${prefix}.payload, '$.text'), '')
      WHEN 'assistant-message' THEN COALESCE(json_extract(${prefix}.payload, '$.text'), '')
      WHEN 'tool-call' THEN
        COALESCE(json_extract(${prefix}.payload, '$.name'), '') || ' ' ||
        COALESCE(json_extract(${prefix}.payload, '$.diff.path'), '') || ' ' ||
        COALESCE(substr(json_extract(${prefix}.payload, '$.arguments'), 1, 2000), '')
      ELSE ''
    END`;
}

export const MIGRATIONS: readonly Migration[] = [
  `CREATE TABLE projects (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     path TEXT NOT NULL UNIQUE,
     default_base_branch TEXT NOT NULL,
     pinned_at INTEGER
   ) STRICT;
   CREATE TABLE tasks (
     id TEXT PRIMARY KEY,
     project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
     title TEXT NOT NULL,
     title_source TEXT NOT NULL DEFAULT 'user',
     source TEXT,
     prompt TEXT,
     primary_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
     branch TEXT,
     workspace_path TEXT NOT NULL,
     workspace_revision INTEGER NOT NULL DEFAULT 0,
     owns_worktree INTEGER NOT NULL,
     state TEXT NOT NULL,
     seen_at INTEGER,
     snoozed_until INTEGER,
     snoozed_at INTEGER,
     created_at INTEGER NOT NULL
   ) STRICT;
   CREATE INDEX tasks_by_project ON tasks(project_id);
   CREATE TABLE sessions (
     id TEXT PRIMARY KEY,
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     launch_cwd TEXT,
     kind TEXT NOT NULL,
     agent_session_id TEXT,
     state TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     label TEXT,
     launch_spec TEXT,
     view TEXT NOT NULL DEFAULT 'terminal'
   ) STRICT;
   CREATE INDEX sessions_by_task ON sessions(task_id);
   CREATE TABLE session_launch_specs (
     session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
     spec TEXT NOT NULL
   ) STRICT;
   CREATE TABLE pull_requests (
     task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
     provider TEXT NOT NULL,
     host TEXT NOT NULL,
     number INTEGER NOT NULL,
     url TEXT NOT NULL,
     title TEXT NOT NULL,
     branch TEXT,
     base TEXT,
     state TEXT NOT NULL,
     state_reason TEXT,
     checks TEXT,
     fetched_at INTEGER,
     repository TEXT,
     workspace_revision INTEGER NOT NULL DEFAULT 0
   ) STRICT;
   CREATE TABLE chat_session_selections (
     session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
     selection TEXT NOT NULL,
     updated_at INTEGER NOT NULL
   ) STRICT;
   CREATE TABLE chat_staged_switches (
     session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
     target TEXT NOT NULL,
     updated_at INTEGER NOT NULL
   ) STRICT;
   CREATE TABLE chat_thinking_memory (
     scope TEXT NOT NULL,
     model TEXT NOT NULL,
     level TEXT NOT NULL,
     updated_at INTEGER NOT NULL,
     confirmed INTEGER NOT NULL DEFAULT 0,
     variant TEXT,
     PRIMARY KEY (scope, model)
   ) STRICT;
   CREATE TABLE chat_queue (
     id TEXT PRIMARY KEY,
     session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
     text TEXT NOT NULL,
     selection TEXT,
     switch_target TEXT,
     status TEXT NOT NULL,
     created_at INTEGER NOT NULL
   ) STRICT;
   CREATE INDEX chat_queue_by_session ON chat_queue(session_id);
   CREATE TABLE chat_runs (
     id TEXT PRIMARY KEY,
     session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
     ordinal INTEGER NOT NULL,
     kind TEXT NOT NULL,
     profile_id TEXT,
     model TEXT,
     provider TEXT,
     agent_session_id TEXT,
     launch_spec TEXT NOT NULL,
     status TEXT NOT NULL,
     handoff_meta TEXT,
     created_at INTEGER NOT NULL,
     ended_at INTEGER,
     UNIQUE (session_id, ordinal)
   ) STRICT;
   CREATE INDEX chat_runs_by_session ON chat_runs(session_id, ordinal);
   CREATE TABLE chat_scopes (
     id INTEGER PRIMARY KEY,
     session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
     subagent_id TEXT,
     origin TEXT,
     epoch TEXT NOT NULL,
     next_seq INTEGER NOT NULL,
     descriptor TEXT,
     updated_at INTEGER NOT NULL
   ) STRICT;
   CREATE UNIQUE INDEX chat_scopes_root
     ON chat_scopes(session_id) WHERE subagent_id IS NULL;
   CREATE UNIQUE INDEX chat_scopes_child
     ON chat_scopes(session_id, subagent_id) WHERE subagent_id IS NOT NULL;
   CREATE TABLE chat_items (
     scope_id INTEGER NOT NULL REFERENCES chat_scopes(id) ON DELETE CASCADE,
     seq INTEGER NOT NULL,
     item_id TEXT NOT NULL,
     run_id TEXT,
     kind TEXT NOT NULL,
     native_id TEXT,
     retired_by INTEGER,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     payload TEXT NOT NULL,
     PRIMARY KEY (scope_id, seq),
     UNIQUE (scope_id, item_id)
   ) STRICT;
   CREATE INDEX chat_items_active
     ON chat_items(scope_id, seq) WHERE retired_by IS NULL;
   CREATE TABLE chat_attachments (
     id TEXT PRIMARY KEY,
     session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
     mime_type TEXT NOT NULL,
     filename TEXT,
     byte_size INTEGER NOT NULL,
     sha256 TEXT NOT NULL,
     rel_path TEXT NOT NULL,
     created_at INTEGER NOT NULL
   ) STRICT;
   CREATE INDEX chat_attachments_by_session
     ON chat_attachments(session_id);
   CREATE TABLE server_meta (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL
   ) STRICT;
   CREATE TABLE paired_devices (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     secret_hash TEXT NOT NULL UNIQUE,
     scopes TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     last_used_at INTEGER,
     revoked_at INTEGER
   ) STRICT;
   CREATE TABLE public_domains (
     origin TEXT PRIMARY KEY,
     created_at INTEGER NOT NULL
   ) STRICT;`,
  /**
   * A configured `acpAgents` entry is identified per session and per chat run. Added as a
   * separate step because earlier builds already wrote the baseline schema.
   */
  (db) => {
    addColumn(db, "sessions", "acp_agent_id", "TEXT");
    addColumn(db, "chat_runs", "acp_agent_id", "TEXT");
  },
  /** Corral-managed subagent runs: launch metadata, worktree binding and auto-delivery state. */
  `CREATE TABLE IF NOT EXISTS chat_subagent_runs (
     subagent_id TEXT PRIMARY KEY,
     session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
     kind TEXT NOT NULL,
     profile_id TEXT,
     acp_agent_id TEXT,
     model TEXT,
     provider TEXT,
     agent_session_id TEXT,
     launch_spec TEXT NOT NULL,
     cwd TEXT NOT NULL,
     worktree_path TEXT,
     branch TEXT,
     notify_on_finish INTEGER NOT NULL DEFAULT 1,
     created_at INTEGER NOT NULL,
     ended_at INTEGER
   ) STRICT;
   CREATE INDEX IF NOT EXISTS chat_subagent_runs_by_session ON chat_subagent_runs(session_id);`,
  /**
   * Full-text index over the searchable text of active chat rows. FTS5 has no foreign keys and
   * foreign-key cascades do not fire triggers unless `recursive_triggers` is on, which
   * `openDatabase` sets: without it a deleted scope would leave its tokens behind.
   */
  (db) => {
    db.exec(`
      CREATE VIRTUAL TABLE chat_items_fts USING fts5(text, tokenize = 'unicode61');
      INSERT INTO chat_items_fts(rowid, text)
        SELECT rowid, ${searchableFrom("chat_items")} FROM chat_items
         WHERE retired_by IS NULL
           AND kind IN ('user-message', 'assistant-message', 'tool-call');
      CREATE TRIGGER chat_items_fts_insert AFTER INSERT ON chat_items
      BEGIN
        INSERT INTO chat_items_fts(rowid, text)
          SELECT new.rowid, ${searchableFrom("new")}
           WHERE new.retired_by IS NULL
             AND new.kind IN ('user-message', 'assistant-message', 'tool-call');
      END;
      CREATE TRIGGER chat_items_fts_update AFTER UPDATE ON chat_items
      BEGIN
        DELETE FROM chat_items_fts WHERE rowid = old.rowid;
        INSERT INTO chat_items_fts(rowid, text)
          SELECT new.rowid, ${searchableFrom("new")}
           WHERE new.retired_by IS NULL
             AND new.kind IN ('user-message', 'assistant-message', 'tool-call');
      END;
      CREATE TRIGGER chat_items_fts_delete AFTER DELETE ON chat_items
      BEGIN
        DELETE FROM chat_items_fts WHERE rowid = old.rowid;
      END;
    `);
  },
  /**
   * A queued chat message keeps the ids of its uploaded attachments, not the bytes or paths:
   * dispatch resolves them again from `chat_attachments`.
   */
  (db) => {
    addColumn(db, "chat_queue", "attachment_ids", "TEXT");
  },
  /**
  /**
   * The composer's staged provider target is server-owned state, so a reload or another client
   * sees the same next-message target instead of losing it with a component's local state.
   */
  `CREATE TABLE IF NOT EXISTS chat_staged_switches (
     session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
     target TEXT NOT NULL,
     updated_at INTEGER NOT NULL
   ) STRICT;`,
  /**
   * Uploads for a task that has no session yet. They carry the owner principal and the staging
   * token the client used, are claimed by the created session, and never store bytes here.
   */
  `CREATE TABLE chat_attachment_staging (
     id TEXT PRIMARY KEY,
     draft_id TEXT NOT NULL,
     owner_id TEXT NOT NULL,
     mime_type TEXT NOT NULL,
     filename TEXT,
     byte_size INTEGER NOT NULL,
     sha256 TEXT NOT NULL,
     rel_path TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     claimed_session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE
   ) STRICT;
   CREATE INDEX chat_attachment_staging_by_draft
     ON chat_attachment_staging(draft_id);
   CREATE INDEX chat_attachment_staging_unclaimed
     ON chat_attachment_staging(created_at) WHERE claimed_session_id IS NULL;`,
  /**
   * A create retried after its response was lost returns the task the first attempt recorded
   * instead of creating a duplicate. The key is derived from its staged attachments.
   */
  (db) => {
    addColumn(db, "tasks", "creation_key", "TEXT");
    db.exec(
      "CREATE UNIQUE INDEX tasks_by_creation_key ON tasks(creation_key) WHERE creation_key IS NOT NULL",
    );
  },
  /**
   * Native-session import. A task/session being prepared is hidden from every read model until
   * the whole import commits, and a chat scope is hidden from global search until then too.
   * The binding table is the atomic source reservation: one row per family, ACP identity, store
   * and native id. Nullable ACP identity is folded into one empty value so the unique index also
   * covers built-ins. Removing the session or task cascades the binding; settling or switching
   * does not.
   */
  (db) => {
    addColumn(db, "tasks", "pending_import", "INTEGER NOT NULL DEFAULT 0");
    addColumn(db, "sessions", "pending_import", "INTEGER NOT NULL DEFAULT 0");
    addColumn(db, "chat_scopes", "published", "INTEGER NOT NULL DEFAULT 1");
    addColumn(db, "chat_runs", "imported", "INTEGER NOT NULL DEFAULT 0");
    db.exec(`
      CREATE TABLE import_bindings (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        run_id TEXT,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        acp_agent_id TEXT NOT NULL DEFAULT '',
        store_key TEXT NOT NULL,
        agent_session_id TEXT NOT NULL,
        launch_cwd TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        view TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id)
      ) STRICT;
      CREATE UNIQUE INDEX import_bindings_source
        ON import_bindings(kind, acp_agent_id, store_key, agent_session_id);
      CREATE INDEX import_bindings_by_task ON import_bindings(task_id);
    `);
  },
  /**
   * The first turn of a structured chat launch that definitely never reached its agent. Kept on
   * the session, with the exact text, file ids and target, so one explicit retry can send it once;
   * a successful launch of any kind clears it.
   */
  `CREATE TABLE chat_pending_first_turns (
     session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
     text TEXT NOT NULL,
     attachment_ids TEXT NOT NULL,
     target TEXT NOT NULL,
     error TEXT NOT NULL,
     remembered INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL
   ) STRICT;`,
  /**
   * A development database from the first revision of the pending-first-turn table lacks the
   * persisted failure reason. New databases already have it; this keeps an old one readable.
   */
  (db) => {
    addColumn(db, "chat_pending_first_turns", "error", "TEXT NOT NULL DEFAULT ''");
  },
  /**
   * A task's agent always opens as chat, so a stored terminal agent session has no surface left.
   * Those rows are deleted rather than converted: the task keeps its title, prompt and worktree,
   * and its `primary_session_id` clears through the foreign key, so it opens without a session.
   */
  (db) => {
    db.exec("DELETE FROM sessions WHERE kind <> 'shell' AND view = 'terminal'");
    dropColumn(db, "sessions", "view");
    dropColumn(db, "import_bindings", "view");
  },
  /**
   * Explicit queue ordering (`position`) and per-row optimistic-concurrency `revision` so
   * `sendQueuedNow` can move a row to the front and `editQueued` can catch concurrent races.
   */
  (db) => {
    addColumn(db, "chat_queue", "position", "INTEGER");
    addColumn(db, "chat_queue", "revision", "INTEGER NOT NULL DEFAULT 1");
    db.exec("UPDATE chat_queue SET position = rowid WHERE position IS NULL");
  },
  /**
   * The last explicitly selected model, shared across projects and clients of this server. One row
   * holds the complete agent/profile/provider/model identity and its durable selection sequence;
   * a reserved sequence let a slow older selection never overwrite a newer one. Thinking
   * preferences stay per model in `chat_thinking_memory`.
   */
  (db) => {
    db.exec(
      `CREATE TABLE IF NOT EXISTS model_selection_memory (
         id INTEGER PRIMARY KEY CHECK (id = 1),
         target TEXT,
         sequence INTEGER NOT NULL DEFAULT 0,
         reserved_sequence INTEGER NOT NULL DEFAULT 0,
         updated_at INTEGER NOT NULL
       ) STRICT;`,
    );
    addColumn(db, "model_selection_memory", "sequence", "INTEGER NOT NULL DEFAULT 0");
    addColumn(db, "model_selection_memory", "reserved_sequence", "INTEGER NOT NULL DEFAULT 0");
  },
  /**
   * Plain terminals are in-memory `Terminal` entities rather than persisted `sessions` rows.
   * Delete any leftover `shell` rows from earlier builds so `sessions` holds only chat agents.
   */
  `DELETE FROM sessions WHERE kind = 'shell';`,
  /**
   * Queued messages may carry structured review-comment context alongside their text and
   * attachments so follow-ups preserve review feedback across restarts and edits.
   */
  (db) => {
    addColumn(db, "chat_queue", "context_json", "TEXT");
  },
];

/** Adds a column only when the table does not have it yet; a development database may. */
function addColumn(db: DatabaseSync, table: string, column: string, definition: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (columns.some((row) => row["name"] === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

/** Drops a column only when the table still has it; a database may have skipped the migration. */
function dropColumn(db: DatabaseSync, table: string, column: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some((row) => row["name"] === column)) return;
  db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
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
    db.exec(
      "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA recursive_triggers = ON; PRAGMA busy_timeout = 5000;",
    );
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
