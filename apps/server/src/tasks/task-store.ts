import { Task, TaskSource } from "@corral/protocol/rpc";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

const Row = Task.extend({
  ownsWorktree: z.number().transform((value) => value === 1),
  source: z.string().nullable().transform(parseSource),
});

const COLUMNS = `id, project_id AS projectId, title, title_source AS titleSource, source, prompt,
  primary_session_id AS primarySessionId, branch, workspace_path AS workspacePath, workspace_revision AS workspaceRevision,
  owns_worktree AS ownsWorktree, state, seen_at AS seenAt, snoozed_until AS snoozedUntil,
  snoozed_at AS snoozedAt, created_at AS createdAt`;

export class TaskStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  list(): Task[] {
    return this.#db
      .prepare(`SELECT ${COLUMNS} FROM tasks WHERE pending_import = 0 ORDER BY rowid`)
      .all()
      .map((row) => Row.parse(row));
  }

  get(id: string): Task | undefined {
    const row = this.#db.prepare(`SELECT ${COLUMNS} FROM tasks WHERE id = ?`).get(id);
    return row && Row.parse(row);
  }

  idsOfProject(projectId: string): string[] {
    return this.#db
      .prepare("SELECT id FROM tasks WHERE project_id = ?")
      .all(projectId)
      .map((row) => z.string().parse(row["id"]));
  }

  /** Stores every field of the task, `primarySessionId` included; nothing is silently dropped. */
  insert(task: Task, creationKey?: string): void {
    this.#insert(task, creationKey, false);
  }

  /**
   * Stores the task unless another create already recorded `creationKey`; returns whether this
   * call wrote the row. The conflict is handled in SQL so concurrent creates never surface the
   * unique index as an internal error.
   */
  insertIfAbsent(task: Task, creationKey: string): boolean {
    return this.#insert(task, creationKey, true);
  }

  #insert(task: Task, creationKey: string | undefined, ignoreConflict: boolean): boolean {
    const result = this.#db
      .prepare(
        `INSERT INTO tasks (id, project_id, title, title_source, source, prompt, primary_session_id, branch, workspace_path, workspace_revision, owns_worktree, state, seen_at, snoozed_until, snoozed_at, created_at, creation_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ${ignoreConflict ? "ON CONFLICT(creation_key) WHERE creation_key IS NOT NULL DO NOTHING" : ""}`,
      )
      .run(
        task.id,
        task.projectId,
        task.title,
        task.titleSource,
        task.source === undefined ? null : JSON.stringify(task.source),
        task.prompt,
        task.primarySessionId,
        task.branch,
        task.workspacePath,
        task.workspaceRevision,
        task.ownsWorktree ? 1 : 0,
        task.state,
        task.seenAt,
        task.snoozedUntil,
        task.snoozedAt,
        task.createdAt,
        creationKey ?? null,
      );
    return result.changes > 0;
  }

  /** The task a repeated create with the same staged files already produced, if any. */
  findByCreationKey(key: string): Task | undefined {
    const row = this.#db.prepare(`SELECT ${COLUMNS} FROM tasks WHERE creation_key = ?`).get(key);
    return row === undefined ? undefined : Row.parse(row);
  }

  /**
   * Whether the row was still there; a removal racing a bind leaves nothing to update. The binding,
   * its ownership and its revision move in one statement, because a client refuses writes against a
   * revision that did not move with the path.
   */
  bindWorktree(id: string, path: string, branch: string | null, ownsWorktree: boolean): boolean {
    const result = this.#db
      .prepare(`UPDATE tasks SET workspace_path = ?, branch = ?, owns_worktree = ?,
        workspace_revision = workspace_revision + 1 WHERE id = ?`)
      .run(path, branch, ownsWorktree ? 1 : 0, id);
    return result.changes > 0;
  }

  /**
   * Records the primary session on a task that is already stored. Task creation needs this: the
   * task row exists before its session, because the session's foreign key needs it, and the id is
   * only known once the session has started.
   */
  setPrimarySession(id: string, sessionId: string): void {
    this.#db.prepare("UPDATE tasks SET primary_session_id = ? WHERE id = ?").run(sessionId, id);
  }

  setState(id: string, state: Task["state"]): void {
    this.#db.prepare("UPDATE tasks SET state = ? WHERE id = ?").run(state, id);
  }

  /** Stores a title the user chose, which is now where the title came from. */
  rename(id: string, title: string): void {
    this.#db
      .prepare("UPDATE tasks SET title = ?, title_source = 'user' WHERE id = ?")
      .run(title, id);
  }

  /**
   * Stores a generated title unless the user renamed the task first; returns whether it wrote.
   * The condition is part of the update, so a rename that lands between the naming call and this
   * write wins instead of being overwritten.
   */
  setGeneratedTitle(id: string, title: string): boolean {
    const result = this.#db
      .prepare(
        "UPDATE tasks SET title = ?, title_source = 'generated' WHERE id = ? AND title_source <> 'user'",
      )
      .run(title, id);
    return result.changes > 0;
  }

  setSeenAt(id: string, seenAt: number): void {
    this.#db.prepare("UPDATE tasks SET seen_at = ? WHERE id = ?").run(seenAt, id);
  }

  /** Both fields together: a wake without its set time could not tell a fresh failure from an old one. */
  setSnooze(id: string, snoozedUntil: number, snoozedAt: number): void {
    this.#db
      .prepare("UPDATE tasks SET snoozed_until = ?, snoozed_at = ? WHERE id = ?")
      .run(snoozedUntil, snoozedAt, id);
  }

  clearSnooze(id: string): void {
    this.#db
      .prepare("UPDATE tasks SET snoozed_until = NULL, snoozed_at = NULL WHERE id = ?")
      .run(id);
  }

  /** Hides a privately prepared import until the caller publishes it. */
  markPendingImport(id: string): void {
    this.#db.prepare("UPDATE tasks SET pending_import = 1 WHERE id = ?").run(id);
  }

  /** Makes a privately prepared import visible to every read model. */
  publishImport(id: string): boolean {
    return this.#db.prepare("UPDATE tasks SET pending_import = 0 WHERE id = ?").run(id).changes > 0;
  }

  /** Drops every import that was still preparing when the previous server stopped. */
  discardPendingImports(): number {
    return Number(this.#db.prepare("DELETE FROM tasks WHERE pending_import = 1").run().changes);
  }

  delete(id: string): void {
    this.#db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
  }
}

function parseSource(value: string | null): TaskSource | undefined {
  return value === null ? undefined : TaskSource.parse(JSON.parse(value));
}
