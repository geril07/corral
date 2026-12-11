import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

export interface ImportIdentity {
  kind: string;
  acpAgentId: string;
  storeKey: string;
  agentSessionId: string;
}

export interface ImportBinding extends ImportIdentity {
  taskId: string;
  sessionId: string;
  runId: string | null;
  projectId: string;
  launchCwd: string;
  workspacePath: string;
  view: "chat" | "terminal";
  createdAt: number;
}

const Row = z.object({
  task_id: z.string(),
  session_id: z.string(),
  run_id: z.string().nullable(),
  project_id: z.string(),
  kind: z.string(),
  acp_agent_id: z.string(),
  store_key: z.string(),
  agent_session_id: z.string(),
  launch_cwd: z.string(),
  workspace_path: z.string(),
  view: z.enum(["chat", "terminal"]),
  created_at: z.number(),
});

function fromRow(row: Record<string, unknown>): ImportBinding {
  const parsed = Row.parse(row);
  return {
    taskId: parsed.task_id,
    sessionId: parsed.session_id,
    runId: parsed.run_id,
    projectId: parsed.project_id,
    kind: parsed.kind,
    acpAgentId: parsed.acp_agent_id,
    storeKey: parsed.store_key,
    agentSessionId: parsed.agent_session_id,
    launchCwd: parsed.launch_cwd,
    workspacePath: parsed.workspace_path,
    view: parsed.view,
    createdAt: parsed.created_at,
  };
}

const COLUMNS = `task_id, session_id, run_id, project_id, kind, acp_agent_id, store_key,
  agent_session_id, launch_cwd, workspace_path, view, created_at`;

/** The atomic source reservation and its eventual owners. Unique per family/ACP/store/native id. */
export class ImportBindingStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  find(identity: ImportIdentity): ImportBinding | undefined {
    const row = this.#db
      .prepare(
        `SELECT ${COLUMNS} FROM import_bindings
          WHERE kind = ? AND acp_agent_id = ? AND store_key = ? AND agent_session_id = ?`,
      )
      .get(identity.kind, identity.acpAgentId, identity.storeKey, identity.agentSessionId);
    return row === undefined ? undefined : fromRow(row);
  }

  bySession(sessionId: string): ImportBinding | undefined {
    const row = this.#db
      .prepare(`SELECT ${COLUMNS} FROM import_bindings WHERE session_id = ?`)
      .get(sessionId);
    return row === undefined ? undefined : fromRow(row);
  }

  insert(binding: ImportBinding): void {
    this.#db
      .prepare(
        `INSERT INTO import_bindings
           (task_id, session_id, run_id, project_id, kind, acp_agent_id, store_key,
            agent_session_id, launch_cwd, workspace_path, view, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        binding.taskId,
        binding.sessionId,
        binding.runId,
        binding.projectId,
        binding.kind,
        binding.acpAgentId,
        binding.storeKey,
        binding.agentSessionId,
        binding.launchCwd,
        binding.workspacePath,
        binding.view,
        binding.createdAt,
      );
  }

  setRun(sessionId: string, runId: string): void {
    this.#db
      .prepare("UPDATE import_bindings SET run_id = ? WHERE session_id = ?")
      .run(runId, sessionId);
  }

  /** A removed session or task cascades its row; this is the explicit release for a failed import. */
  deleteBySession(sessionId: string): void {
    this.#db.prepare("DELETE FROM import_bindings WHERE session_id = ?").run(sessionId);
  }
}
