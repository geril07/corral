import { statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import type { Task } from "@corral/protocol/rpc";
import { SessionStore } from "../sessions/session-store.ts";
import { TaskStore } from "../tasks/task-store.ts";
import { DATABASE_FILE, MIGRATIONS, migrate, openDatabase, schemaVersion } from "./database.ts";

let dataDir: string;
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "corral-db-"));
});
afterEach(() => rm(dataDir, { recursive: true, force: true }));

test("a new database gets every migration and survives being opened again with its data", () => {
  const first = openDatabase(join(dataDir, "nested", "data"));
  expect(schemaVersion(first)).toBe(MIGRATIONS.length);
  first.exec(
    "INSERT INTO projects (id, name, path, default_base_branch) VALUES ('p', 'n', '/n', 'main')",
  );
  first.close();

  const second = openDatabase(join(dataDir, "nested", "data"));
  expect(second.prepare("SELECT id FROM projects").all()).toEqual([{ id: "p" }]);
  expect(schemaVersion(second)).toBe(MIGRATIONS.length);
  second.close();
});

test("the data directory and database are owner-only", () => {
  const directory = join(dataDir, "private");
  const db = openDatabase(directory);
  expect(statSync(directory).mode & 0o777).toBe(0o700);
  expect(statSync(join(directory, DATABASE_FILE)).mode & 0o777).toBe(0o600);
  db.close();
});

test("a session row from before launch directories keeps its task's workspace as its own", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS.slice(0, 2));
  db.exec(`
    INSERT INTO projects (id, name, path, default_base_branch) VALUES ('p', 'n', '/n', 'main');
    INSERT INTO tasks (id, project_id, title, branch, workspace_path, owns_worktree, state, created_at)
      VALUES ('t', 'p', 'title', 'branch', '/work/t', 1, 'active', 1);
    INSERT INTO sessions (id, task_id, kind, agent_session_id, state, created_at)
      VALUES ('s', 't', 'claude', 'conversation', 'running', 2);
  `);
  migrate(db, MIGRATIONS);

  expect(db.prepare("SELECT launch_cwd AS launchCwd FROM sessions WHERE id = 's'").get()).toEqual({
    launchCwd: "/work/t",
  });
  expect(
    db.prepare("SELECT workspace_revision AS revision FROM tasks WHERE id = 't'").get(),
  ).toEqual({ revision: 0 });
  db.close();
});

test("only the migrations not yet applied run", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db, ["CREATE TABLE a (x)"]);
  migrate(db, ["CREATE TABLE a (x)", "CREATE TABLE b (y)"]);

  expect(schemaVersion(db)).toBe(2);
  expect(
    db.prepare("SELECT name FROM sqlite_master WHERE name IN ('a','b') ORDER BY name").all(),
  ).toEqual([{ name: "a" }, { name: "b" }]);
});

test("a failing migration changes nothing and leaves the version where it was", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db, ["CREATE TABLE a (x)"]);

  expect(() =>
    migrate(db, ["CREATE TABLE a (x)", "CREATE TABLE b (y); INSERT INTO missing VALUES (1)"]),
  ).toThrow(/no such table/);

  expect(schemaVersion(db)).toBe(1);
  expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'b'").all()).toEqual([]);
});

test("a database from before chat choices gains their tables and keeps its rows", () => {
  const db = new DatabaseSync(":memory:");
  // The schema a released server wrote: the first two steps, with the user's data in it.
  migrate(db, MIGRATIONS.slice(0, 2));
  db.exec(
    "INSERT INTO projects (id, name, path, default_base_branch) VALUES ('p', 'n', '/n', 'main')",
  );

  migrate(db, MIGRATIONS);

  expect(schemaVersion(db)).toBe(MIGRATIONS.length);
  expect(db.prepare("SELECT id FROM projects").all()).toEqual([{ id: "p" }]);
  expect(
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'chat_%' ORDER BY name",
      )
      .all(),
  ).toEqual([
    { name: "chat_queue" },
    { name: "chat_session_selections" },
    { name: "chat_thinking_memory" },
  ]);
  db.close();
});

test("a version-3 database with launch directories gains the chat tables without moving a launch", () => {
  const db = new DatabaseSync(":memory:");
  // The shipped version 3: launch directories and workspace revisions, no chat tables yet.
  migrate(db, MIGRATIONS.slice(0, 3));
  db.exec(`
    INSERT INTO projects (id, name, path, default_base_branch) VALUES ('p', 'n', '/n', 'main');
    INSERT INTO tasks (id, project_id, title, branch, workspace_path, owns_worktree, state, created_at)
      VALUES ('t', 'p', 'title', 'branch', '/work/t', 1, 'active', 1);
    INSERT INTO sessions (id, task_id, launch_cwd, kind, agent_session_id, state, created_at)
      VALUES ('s', 't', '/attached/session', 'claude', 'conversation', 'running', 2);
  `);

  migrate(db, MIGRATIONS);

  expect(schemaVersion(db)).toBe(MIGRATIONS.length);
  expect(db.prepare("SELECT launch_cwd AS launchCwd FROM sessions WHERE id = 's'").get()).toEqual({
    launchCwd: "/attached/session",
  });
  expect(
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'chat_%' ORDER BY name",
      )
      .all(),
  ).toEqual([
    { name: "chat_queue" },
    { name: "chat_session_selections" },
    { name: "chat_thinking_memory" },
  ]);
  db.close();
});

test("a version-3 database from the chat branch gains launch data and keeps its queued turn", () => {
  const db = new DatabaseSync(":memory:");
  // The model-choice branch's version 3: the chat tables, before launch directories existed.
  const chatTables = `CREATE TABLE IF NOT EXISTS chat_session_selections (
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
    CREATE INDEX IF NOT EXISTS chat_queue_by_session ON chat_queue(session_id);`;
  migrate(db, [MIGRATIONS[0]!, MIGRATIONS[1]!, chatTables]);
  db.exec(`
    INSERT INTO projects (id, name, path, default_base_branch) VALUES ('p', 'n', '/n', 'main');
    INSERT INTO tasks (id, project_id, title, branch, workspace_path, owns_worktree, state, created_at)
      VALUES ('t', 'p', 'title', 'branch', '/work/t', 1, 'active', 1);
    INSERT INTO sessions (id, task_id, kind, agent_session_id, state, created_at)
      VALUES ('s', 't', 'pi', 'conversation', 'running', 2);
    INSERT INTO chat_queue (id, session_id, text, status, created_at)
      VALUES ('q', 's', 'queued before the upgrade', 'queued', 3);
    INSERT INTO chat_thinking_memory (scope, model, level, updated_at)
      VALUES ('s', 'm', 'high', 4);
  `);

  migrate(db, MIGRATIONS);

  expect(schemaVersion(db)).toBe(MIGRATIONS.length);
  expect(db.prepare("SELECT launch_cwd AS launchCwd FROM sessions WHERE id = 's'").get()).toEqual({
    launchCwd: "/work/t",
  });
  expect(
    db.prepare("SELECT workspace_revision AS revision FROM tasks WHERE id = 't'").get(),
  ).toEqual({ revision: 0 });
  expect(db.prepare("SELECT id, text, status FROM chat_queue WHERE id = 'q'").get()).toEqual({
    id: "q",
    text: "queued before the upgrade",
    status: "queued",
  });
  // A draft row had no native confirmation; the upgrade marks it so instead of applying it.
  expect(
    db.prepare("SELECT level, confirmed FROM chat_thinking_memory WHERE scope = 's'").get(),
  ).toEqual({ level: "high", confirmed: 0 });
  db.close();
});

test("a database from a newer server is refused", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`);

  expect(() => migrate(db, MIGRATIONS)).toThrow(/newer/);
});

test("the task insert writes the primary session instead of dropping it", () => {
  const db = openDatabase(dataDir);
  db.exec(
    "INSERT INTO projects (id, name, path, default_base_branch) VALUES ('p', 'n', '/n', 'main')",
  );
  const tasks = new TaskStore(db);
  const sessions = new SessionStore(db);
  // A caller holding both ids writes the two rows together, so the foreign key is checked at
  // commit. Task creation cannot use this order — it learns the session id only after the launch —
  // and writes the column again with `setPrimarySession`; the insert must not lose it either way.
  db.exec("BEGIN; PRAGMA defer_foreign_keys = ON;");
  sessions.insert({
    id: "primary",
    taskId: "a",
    launchCwd: "/work/a",
    kind: "claude",
    view: "terminal",
    agentSessionId: "conversation",
    state: "running",
    label: null,
    createdAt: 2,
    launch: null,
  });
  tasks.insert({ ...storedTask("a", "seed"), primarySessionId: "primary" });
  db.exec("COMMIT");

  expect(tasks.get("a")).toMatchObject({ primarySessionId: "primary" });
  db.close();
});

test("a task's primary session reference goes away with that session, not with the task", () => {
  const db = openDatabase(dataDir);
  db.exec(
    "INSERT INTO projects (id, name, path, default_base_branch) VALUES ('p', 'n', '/n', 'main')",
  );
  const tasks = new TaskStore(db);
  const sessions = new SessionStore(db);
  tasks.insert(storedTask("a", "seed"));
  sessions.insert({
    id: "primary",
    taskId: "a",
    launchCwd: "/work/a",
    kind: "claude",
    view: "terminal",
    agentSessionId: "conversation",
    state: "running",
    label: null,
    createdAt: 2,
    launch: null,
  });
  tasks.setPrimarySession("a", "primary");
  expect(tasks.get("a")).toMatchObject({ primarySessionId: "primary" });

  sessions.delete("primary");

  expect(tasks.get("a")).toMatchObject({ primarySessionId: null });

  // Removing the task takes its remaining sessions along; the reference never points at nothing.
  sessions.insert({
    id: "other",
    taskId: "a",
    launchCwd: "/work/a",
    kind: "claude",
    view: "terminal",
    agentSessionId: "conversation-2",
    state: "stopped",
    label: null,
    createdAt: 3,
    launch: null,
  });
  tasks.setPrimarySession("a", "other");
  tasks.delete("a");

  expect(sessions.list()).toEqual([]);
  db.close();
});

const storedTask = (id: string, titleSource: Task["titleSource"]): Task => ({
  id,
  projectId: "p",
  title: `${titleSource} title`,
  titleSource,
  prompt: null,
  primarySessionId: null,
  branch: `branch-${id}`,
  workspacePath: `/work/${id}`,
  workspaceRevision: 0,
  ownsWorktree: false,
  state: "active",
  seenAt: null,
  snoozedUntil: null,
  snoozedAt: null,
  createdAt: 1,
});

test("the task store keeps where a title came from, and a rename stores the user's title", () => {
  const db = openDatabase(dataDir);
  db.exec(
    "INSERT INTO projects (id, name, path, default_base_branch) VALUES ('p', 'n', '/n', 'main')",
  );
  const store = new TaskStore(db);
  store.insert(storedTask("a", "seed"));
  store.insert(storedTask("b", "user"));

  expect(store.get("a")).toEqual(storedTask("a", "seed"));
  expect(store.list().map((task) => task.titleSource)).toEqual(["seed", "user"]);

  store.rename("a", "My own name");

  expect(store.get("a")).toEqual({
    ...storedTask("a", "user"),
    title: "My own name",
  });
  expect(store.get("b")).toEqual(storedTask("b", "user"));
  db.close();
});

test("the session store writes the view of a chat session and reads it back", () => {
  const db = openDatabase(dataDir);
  db.exec(
    `INSERT INTO projects (id, name, path, default_base_branch) VALUES ('p', 'n', '/n', 'main');
     INSERT INTO tasks (id, project_id, title, branch, workspace_path, owns_worktree, state, created_at)
       VALUES ('t', 'p', 'title', 'branch', '/work/t', 0, 'active', 1);`,
  );
  const sessions = new SessionStore(db);
  sessions.insert({
    id: "s",
    taskId: "t",
    launchCwd: "/work/t",
    kind: "pi",
    view: "chat",
    agentSessionId: "agent-session",
    state: "running",
    label: null,
    createdAt: 2,
    launch: null,
  });

  expect(sessions.get("s")).toMatchObject({ id: "s", view: "chat", kind: "pi" });
  db.close();
});

test("private launch data is stored beside the session, never in its public columns, and goes with it", () => {
  const db = openDatabase(dataDir);
  db.exec(
    `INSERT INTO projects (id, name, path, default_base_branch) VALUES ('p', 'n', '/n', 'main');
     INSERT INTO tasks (id, project_id, title, branch, workspace_path, owns_worktree, state, created_at)
       VALUES ('t', 'p', 'title', 'branch', '/work/t', 0, 'active', 1);`,
  );
  const sessions = new SessionStore(db);
  const spec = {
    instanceId: "one",
    command: "/opt/pi",
    args: ["--no-skills"],
  };
  sessions.insert(
    {
      id: "s",
      taskId: "t",
      launchCwd: "/work/t",
      kind: "pi",
      view: "terminal",
      agentSessionId: "agent-session",
      state: "running",
      label: null,
      createdAt: 2,
      launch: null,
    },
    spec,
  );

  expect(sessions.privateLaunch("s")).toEqual(spec);
  expect(JSON.stringify(sessions.get("s"))).not.toContain("/opt/pi");
  expect(JSON.stringify(db.prepare("SELECT * FROM sessions").all())).not.toContain("/opt/pi");

  sessions.delete("s");
  expect(sessions.privateLaunch("s")).toBeUndefined();
  db.close();
});

test("the migration scrubs a legacy literalEnv key from stored launch specs and leaves the rest", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS.slice(0, -1));
  db.exec("PRAGMA foreign_keys = OFF;");
  db.exec(`
    INSERT INTO session_launch_specs (session_id, spec) VALUES
      ('legacy', '{"instanceId":"one","command":"/opt/pi","args":["--x"],"literalEnv":[{"targetName":"TOKEN","value":"sk-legacy-sentinel"}]}'),
      ('clean', '{"instanceId":null,"command":"/bin/pi","args":[]}'),
      ('broken', 'not json');
  `);

  migrate(db, MIGRATIONS);

  const specs = db
    .prepare("SELECT session_id, spec FROM session_launch_specs ORDER BY session_id")
    .all()
    .map((row) => [row["session_id"], row["spec"]]);
  expect(specs).toEqual([
    ["broken", "not json"],
    ["clean", '{"instanceId":null,"command":"/bin/pi","args":[]}'],
    ["legacy", '{"instanceId":"one","command":"/opt/pi","args":["--x"]}'],
  ]);
  expect(JSON.stringify(specs)).not.toContain("sk-legacy-sentinel");
  db.close();
});
