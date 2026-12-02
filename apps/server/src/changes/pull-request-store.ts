import { PullRequest } from "@corral/protocol/rpc";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

const Row = PullRequest.extend({
  checks: z
    .string()
    .nullable()
    .transform((value) => (value === null ? null : JSON.parse(value))),
  // Migration 12 added the column; a row from before it (or from a local-path remote) has none.
  repository: z
    .string()
    .nullable()
    .optional()
    .transform((value) => value ?? null),
});

const COLUMNS = `task_id AS taskId, provider, host, repository, number, url, title, branch, base,
  state, state_reason AS stateReason, checks, fetched_at AS fetchedAt`;

/**
 * The pull or merge request opened from a task's branch (C6 decision b: its own table). A refresh
 * rewrites this row and nothing of the task's, and a state that could not be read is stored as
 * `unknown` with its reason, so a link never disappears and never turns into `closed` by accident.
 */
export class PullRequestStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  get(taskId: string, workspaceRevision = 0): PullRequest | undefined {
    const row = this.#db
      .prepare(`SELECT ${COLUMNS} FROM pull_requests WHERE task_id = ? AND workspace_revision = ?`)
      .get(taskId, workspaceRevision);
    return row === undefined ? undefined : Row.parse(row);
  }

  /** Stores the task's request, replacing a previous link or state. */
  put(request: PullRequest, workspaceRevision = 0): void {
    this.#db
      .prepare(
        `INSERT INTO pull_requests (task_id, provider, host, repository, number, url, title, branch, base, state, state_reason, checks, fetched_at, workspace_revision)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(task_id) DO UPDATE SET
           provider = excluded.provider,
           host = excluded.host,
           repository = excluded.repository,
           number = excluded.number,
           url = excluded.url,
           title = excluded.title,
           branch = excluded.branch,
           base = excluded.base,
           state = excluded.state,
           state_reason = excluded.state_reason,
           checks = excluded.checks,
            fetched_at = excluded.fetched_at,
            workspace_revision = excluded.workspace_revision`,
      )
      .run(
        request.taskId,
        request.provider,
        request.host,
        request.repository ?? null,
        request.number,
        request.url,
        request.title,
        request.branch,
        request.base,
        request.state,
        request.stateReason,
        request.checks === null ? null : JSON.stringify(request.checks),
        request.fetchedAt,
        workspaceRevision,
      );
  }
}
