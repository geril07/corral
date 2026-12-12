import { Session, type AgentKind, type LaunchSnapshot } from "@corral/protocol/rpc";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { PrivateLaunchSpec } from "./private-launch.ts";

/**
 * What is persisted of a session; the terminal and its transient status are not.
 * `launchError` is not persisted: a restore failure is reported by the server run that saw it.
 */
export const StoredSession = Session.omit({
  terminalId: true,
  status: true,
  launchError: true,
  pendingFirstTurn: true,
});
export type StoredSession = z.infer<typeof StoredSession>;

const COLUMNS = `id, task_id AS taskId, launch_cwd AS launchCwd, kind, view, agent_session_id AS agentSessionId, state, label,
  created_at AS createdAt, launch_spec AS launchSpec, acp_agent_id AS acpAgentId`;

function fromRow(row: unknown): StoredSession {
  const { launchSpec, ...rest } = z.record(z.string(), z.unknown()).parse(row);
  return StoredSession.parse({
    ...rest,
    launch: typeof launchSpec === "string" ? (JSON.parse(launchSpec) as unknown) : null,
  });
}

export class SessionStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  list(): StoredSession[] {
    return this.#db
      .prepare(`SELECT ${COLUMNS} FROM sessions WHERE pending_import = 0 ORDER BY rowid`)
      .all()
      .map(fromRow);
  }

  get(id: string): StoredSession | undefined {
    const row = this.#db.prepare(`SELECT ${COLUMNS} FROM sessions WHERE id = ?`).get(id);
    return row && fromRow(row);
  }

  /** Returns the task's existing non-shell agent session, if any. */
  agentSessionForTask(taskId: string): StoredSession | undefined {
    const row = this.#db
      .prepare(`SELECT ${COLUMNS} FROM sessions WHERE task_id = ? AND kind != 'shell' LIMIT 1`)
      .get(taskId);
    return row && fromRow(row);
  }

  /**
   * The private launch data captured at start: the resolved executable/argv. It never travels with
   * `StoredSession`, so a session list or watch cannot leak it; only a launch reads it.
   */
  privateLaunch(id: string): PrivateLaunchSpec | undefined {
    const row = this.#db
      .prepare("SELECT spec FROM session_launch_specs WHERE session_id = ?")
      .get(id);
    if (row === undefined) return undefined;
    return PrivateLaunchSpec.parse(JSON.parse(z.string().parse(row["spec"])));
  }

  /** The agent session ids that sessions of `kind` already hold. */
  agentSessionIds(kind: StoredSession["kind"]): Set<string> {
    return new Set(
      this.#db
        .prepare(
          "SELECT agent_session_id FROM sessions WHERE kind = ? AND agent_session_id IS NOT NULL",
        )
        .all(kind)
        .map((row) => z.string().parse(row["agent_session_id"])),
    );
  }

  /**
   * Writes the session row and, when it is an agent session, its private launch data. Two
   * statements rather than a nested transaction: a caller may already be inside one (the task
   * insert's deferred foreign key). A missing private row is not fatal — a restart falls back to
   * the effective agent command — while a missing session row would lose the user's session.
   */
  insert(
    session: StoredSession,
    privateLaunch?: PrivateLaunchSpec | null,
    initialize?: () => void,
  ): void {
    if (initialize !== undefined) {
      // A restored running session must never see its row without the choice for its first turn.
      this.#db.exec("SAVEPOINT session_start");
      try {
        this.insert(session, privateLaunch);
        initialize();
        this.#db.exec("RELEASE session_start");
      } catch (error) {
        this.#db.exec("ROLLBACK TO session_start");
        this.#db.exec("RELEASE session_start");
        throw error;
      }
      return;
    }
    this.#db
      .prepare(
        `INSERT INTO sessions
           (id, task_id, launch_cwd, kind, view, agent_session_id, state, label, created_at, launch_spec,
            acp_agent_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        session.id,
        session.taskId,
        session.launchCwd,
        session.kind,
        session.view,
        session.agentSessionId,
        session.state,
        session.label ?? null,
        session.createdAt,
        session.launch === null ? null : JSON.stringify(session.launch),
        session.acpAgentId ?? null,
      );
    if (privateLaunch != null) this.setPrivateLaunch(session.id, privateLaunch);
  }

  setPrivateLaunch(id: string, spec: PrivateLaunchSpec): void {
    this.#db
      .prepare(
        `INSERT INTO session_launch_specs (session_id, spec) VALUES (?, ?)
         ON CONFLICT(session_id) DO UPDATE SET spec = excluded.spec`,
      )
      .run(id, JSON.stringify(spec));
  }

  setState(id: string, state: StoredSession["state"]): void {
    this.#db.prepare("UPDATE sessions SET state = ? WHERE id = ?").run(state, id);
  }

  /** `null` takes the user's name away, restoring the natural label. */
  setLabel(id: string, label: string | null): void {
    this.#db.prepare("UPDATE sessions SET label = ? WHERE id = ?").run(label, id);
  }

  /** Sets the agent's conversation id; `null` forgets one that cannot be resumed. */
  setAgentSessionId(id: string, agentSessionId: string | null): void {
    this.#db
      .prepare("UPDATE sessions SET agent_session_id = ? WHERE id = ?")
      .run(agentSessionId, id);
  }

  /** Updates the session's active provider, native id, public launch snapshot, and private spec on provider switch. */
  updateProviderSwitch(
    id: string,
    update: {
      kind: AgentKind;
      /** The configured `acpAgents` entry the target runs; `null` for a built-in kind. */
      acpAgentId: string | null;
      agentSessionId: string | null;
      launch: LaunchSnapshot | null;
      privateLaunch: PrivateLaunchSpec;
    },
  ): void {
    this.#db
      .prepare(
        `UPDATE sessions
            SET kind = ?, acp_agent_id = ?, agent_session_id = ?, launch_spec = ?
          WHERE id = ?`,
      )
      .run(
        update.kind,
        update.acpAgentId,
        update.agentSessionId,
        update.launch === null ? null : JSON.stringify(update.launch),
        id,
      );
    this.setPrivateLaunch(id, update.privateLaunch);
  }

  /** Persists an in-place `chat.setModel` choice on the session's launch snapshot for status cards and restarts. */
  updateLaunchModel(id: string, model: string | null, provider: string | null): void {
    const existing = this.get(id);
    if (existing === undefined || existing.kind === "shell") return;
    const base: LaunchSnapshot = existing.launch ?? {
      kind: existing.kind,
      profile: null,
      model: null,
      provider: null,
      env: [],
    };
    const next: LaunchSnapshot = {
      kind: base.kind,
      profile: base.profile,
      ...(base.acpAgentId === undefined ? {} : { acpAgentId: base.acpAgentId }),
      model,
      provider,
      env: base.env,
    };
    this.#db
      .prepare("UPDATE sessions SET launch_spec = ? WHERE id = ?")
      .run(JSON.stringify(next), id);
  }

  markPendingImport(id: string): void {
    this.#db.prepare("UPDATE sessions SET pending_import = 1 WHERE id = ?").run(id);
  }

  publishImport(id: string): boolean {
    return (
      this.#db.prepare("UPDATE sessions SET pending_import = 0 WHERE id = ?").run(id).changes > 0
    );
  }

  delete(id: string): void {
    this.#db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
  }
}

/**
 * Stores a conversation id a rollout search found, unless the row already has one. Returns whether
 * anything was stored.
 */
export function adoptDiscoveredAgentSessionId(
  store: {
    get(sessionId: string): { agentSessionId: string | null } | undefined;
    setAgentSessionId(sessionId: string, agentSessionId: string | null): void;
  },
  sessionId: string,
  agentSessionId: string,
): boolean {
  if (store.get(sessionId)?.agentSessionId != null) return false;
  store.setAgentSessionId(sessionId, agentSessionId);
  return true;
}
