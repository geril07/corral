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

test("a new database initializes the baseline schema and survives being opened again with its data", () => {
  const first = openDatabase(join(dataDir, "nested", "data"));
  expect(MIGRATIONS).toHaveLength(16);
  expect(schemaVersion(first)).toBe(16);
  expect(
    first
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((row) => row["name"]),
  ).toEqual([
    "chat_attachment_staging",
    "chat_attachments",
    "chat_items",
    "chat_items_fts",
    "chat_items_fts_config",
    "chat_items_fts_content",
    "chat_items_fts_data",
    "chat_items_fts_docsize",
    "chat_items_fts_idx",
    "chat_pending_first_turns",
    "chat_queue",
    "chat_runs",
    "chat_scopes",
    "chat_session_selections",
    "chat_staged_switches",
    "chat_subagent_runs",
    "chat_thinking_memory",
    "import_bindings",
    "model_selection_memory",
    "paired_devices",
    "projects",
    "public_domains",
    "pull_requests",
    "server_meta",
    "session_launch_specs",
    "sessions",
    "tasks",
  ]);
  expect(
    first
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all()
      .map((row) => row["name"]),
  ).toEqual([
    "chat_attachment_staging_by_draft",
    "chat_attachment_staging_unclaimed",
    "chat_attachments_by_session",
    "chat_items_active",
    "chat_queue_by_session",
    "chat_runs_by_session",
    "chat_scopes_child",
    "chat_scopes_root",
    "chat_subagent_runs_by_session",
    "import_bindings_by_task",
    "import_bindings_source",
    "sessions_by_task",
    "tasks_by_creation_key",
    "tasks_by_project",
  ]);
  first.exec(
    "INSERT INTO projects (id, name, path, default_base_branch) VALUES ('p', 'n', '/n', 'main')",
  );
  first.close();

  const second = openDatabase(join(dataDir, "nested", "data"));
  expect(second.prepare("SELECT id FROM projects").all()).toEqual([{ id: "p" }]);
  expect(schemaVersion(second)).toBe(16);
  second.close();
});

test("the data directory and database are owner-only", () => {
  const directory = join(dataDir, "private");
  const db = openDatabase(directory);
  expect(statSync(directory).mode & 0o777).toBe(0o700);
  expect(statSync(join(directory, DATABASE_FILE)).mode & 0o777).toBe(0o600);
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
    acpAgentId: null,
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
    acpAgentId: null,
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
    acpAgentId: null,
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

test("the chat-only migration drops terminal agent sessions, keeps their tasks and removes the view column", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, MIGRATIONS.slice(0, 11));
  db.exec(`
    INSERT INTO tasks (id, title, workspace_path, owns_worktree, state, created_at)
      VALUES ('t-agent', 'old terminal agent', '/work/t', 0, 'active', 1),
             ('t-chat', 'chat', '/work/t', 0, 'active', 1),
             ('t-shell', 'shell', '/work/t', 0, 'active', 1);
    INSERT INTO sessions (id, task_id, launch_cwd, kind, agent_session_id, state, created_at, view)
      VALUES ('s-terminal', 't-agent', '/work/t', 'claude', 'conversation', 'running', 2, 'terminal'),
             ('s-chat', 't-chat', '/work/t', 'pi', 'conversation-2', 'running', 3, 'chat'),
             ('s-shell', 't-shell', '/work/t', 'shell', NULL, 'running', 4, 'terminal');
    UPDATE tasks SET primary_session_id = 's-terminal' WHERE id = 't-agent';
    UPDATE tasks SET primary_session_id = 's-chat' WHERE id = 't-chat';
    UPDATE tasks SET primary_session_id = 's-shell' WHERE id = 't-shell';
  `);

  migrate(db, MIGRATIONS);

  expect(
    db
      .prepare("SELECT id FROM sessions ORDER BY id")
      .all()
      .map((row) => row["id"]),
  ).toEqual(["s-chat"]);
  // The task survives its session; the reference clears through the foreign key, so it opens
  // without a session instead of pointing at a row that is gone.
  expect(
    db.prepare("SELECT primary_session_id AS id FROM tasks WHERE id = 't-agent'").get(),
  ).toEqual({ id: null });
  expect(
    db.prepare("SELECT primary_session_id AS id FROM tasks WHERE id = 't-shell'").get(),
  ).toEqual({ id: null });
  expect(
    db.prepare("SELECT primary_session_id AS id FROM tasks WHERE id = 't-chat'").get(),
  ).toEqual({ id: "s-chat" });
  expect(
    db
      .prepare("PRAGMA table_info(sessions)")
      .all()
      .some((row) => row["name"] === "view"),
  ).toBe(false);
  db.close();
});

test("the terminal-unification migration deletes legacy shell sessions and keeps chat sessions and tasks", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, MIGRATIONS.slice(0, 14));
  db.exec(`
    INSERT INTO tasks (id, title, workspace_path, owns_worktree, state, created_at)
      VALUES ('t1', 'task with shell and chat', '/work/t1', 0, 'active', 1);
    INSERT INTO sessions (id, task_id, launch_cwd, kind, agent_session_id, state, created_at)
      VALUES ('s-chat', 't1', '/work/t1', 'claude', 'conv-1', 'running', 2),
             ('s-shell', 't1', '/work/t1', 'shell', NULL, 'running', 3);
    UPDATE tasks SET primary_session_id = 's-chat' WHERE id = 't1';
  `);

  migrate(db, MIGRATIONS);

  expect(
    db
      .prepare("SELECT id, kind FROM sessions ORDER BY id")
      .all()
      .map((row) => [row["id"], row["kind"]]),
  ).toEqual([["s-chat", "claude"]]);
  expect(db.prepare("SELECT id, primary_session_id FROM tasks WHERE id = 't1'").get()).toEqual({
    id: "t1",
    primary_session_id: "s-chat",
  });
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
      acpAgentId: null,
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
