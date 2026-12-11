import { AgentKind, EnvEntry } from "@corral/protocol/config";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { z } from "zod";
import { PrivateLaunchSpec } from "../sessions/private-launch.ts";

/**
 * Nonsecret launch specification stored in `chat_subagent_runs.launch_spec`: executable, argv,
 * and name-only environment references (`fromEnv`/`secretRef`). Literal secret values never enter
 * this record; they are resolved fresh on every launch and resume.
 */
export const SubagentLaunchSpec = PrivateLaunchSpec.extend({
  env: z.array(EnvEntry).default([]),
});
export type SubagentLaunchSpec = z.infer<typeof SubagentLaunchSpec>;

/** One persisted Corral-managed subagent run (`chat_subagent_runs` row). */
export interface ChatSubagentRunRecord {
  readonly subagentId: string;
  readonly sessionId: string;
  readonly kind: AgentKind;
  readonly profileId: string | null;
  readonly acpAgentId: string | null;
  readonly model: string | null;
  readonly provider: string | null;
  readonly agentSessionId: string | null;
  readonly launchSpec: SubagentLaunchSpec;
  readonly cwd: string;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly notifyOnFinish: boolean;
  readonly createdAt: number;
  readonly endedAt: number | null;
}

export interface CreateChatSubagentRunInput {
  readonly subagentId: string;
  readonly sessionId: string;
  readonly kind: AgentKind;
  readonly profileId: string | null;
  readonly acpAgentId: string | null;
  readonly model: string | null;
  readonly provider: string | null;
  readonly agentSessionId: string | null;
  readonly launchSpec: SubagentLaunchSpec;
  readonly cwd: string;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly notifyOnFinish: boolean;
  readonly createdAt?: number | undefined;
}

/** Durable store for Corral-managed subagent runs (`chat_subagent_runs`). */
export interface ChatSubagentRunStore {
  create(input: CreateChatSubagentRunInput): ChatSubagentRunRecord;
  get(subagentId: string): ChatSubagentRunRecord | undefined;
  list(sessionId: string): ChatSubagentRunRecord[];
  updateAgentSessionId(subagentId: string, agentSessionId: string | null): void;
  markEnded(subagentId: string, endedAt?: number): void;
  markActive(subagentId: string): void;
}

function rowToRecord(row: Record<string, unknown>): ChatSubagentRunRecord {
  return {
    subagentId: String(row["subagent_id"]),
    sessionId: String(row["session_id"]),
    kind: AgentKind.parse(row["kind"]),
    profileId: typeof row["profile_id"] === "string" ? row["profile_id"] : null,
    acpAgentId: typeof row["acp_agent_id"] === "string" ? row["acp_agent_id"] : null,
    model: typeof row["model"] === "string" ? row["model"] : null,
    provider: typeof row["provider"] === "string" ? row["provider"] : null,
    agentSessionId: typeof row["agent_session_id"] === "string" ? row["agent_session_id"] : null,
    launchSpec: SubagentLaunchSpec.parse(JSON.parse(String(row["launch_spec"]))),
    cwd: String(row["cwd"]),
    worktreePath: typeof row["worktree_path"] === "string" ? row["worktree_path"] : null,
    branch: typeof row["branch"] === "string" ? row["branch"] : null,
    notifyOnFinish: Number(row["notify_on_finish"]) !== 0,
    createdAt: Number(row["created_at"]),
    endedAt: typeof row["ended_at"] === "number" ? row["ended_at"] : null,
  };
}

const COLUMNS = `subagent_id, session_id, kind, profile_id, acp_agent_id, model, provider,
  agent_session_id, launch_spec, cwd, worktree_path, branch, notify_on_finish, created_at, ended_at`;

export class SqliteChatSubagentRunStore implements ChatSubagentRunStore {
  readonly #now: () => number;
  readonly #insert: StatementSync;
  readonly #get: StatementSync;
  readonly #list: StatementSync;
  readonly #updateAgentSessionId: StatementSync;
  readonly #markEnded: StatementSync;
  readonly #markActive: StatementSync;

  constructor(db: DatabaseSync, now: () => number = Date.now) {
    this.#now = now;
    this.#insert = db.prepare(
      `INSERT INTO chat_subagent_runs
         (subagent_id, session_id, kind, profile_id, acp_agent_id, model, provider,
          agent_session_id, launch_spec, cwd, worktree_path, branch, notify_on_finish,
          created_at, ended_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    );
    this.#get = db.prepare(`SELECT ${COLUMNS} FROM chat_subagent_runs WHERE subagent_id = ?`);
    this.#list = db.prepare(
      `SELECT ${COLUMNS} FROM chat_subagent_runs WHERE session_id = ? ORDER BY created_at ASC`,
    );
    this.#updateAgentSessionId = db.prepare(
      `UPDATE chat_subagent_runs SET agent_session_id = ? WHERE subagent_id = ?`,
    );
    this.#markEnded = db.prepare(
      `UPDATE chat_subagent_runs SET ended_at = ? WHERE subagent_id = ?`,
    );
    this.#markActive = db.prepare(
      `UPDATE chat_subagent_runs SET ended_at = NULL WHERE subagent_id = ?`,
    );
  }

  create(input: CreateChatSubagentRunInput): ChatSubagentRunRecord {
    const createdAt = input.createdAt ?? this.#now();
    this.#insert.run(
      input.subagentId,
      input.sessionId,
      input.kind,
      input.profileId,
      input.acpAgentId,
      input.model,
      input.provider,
      input.agentSessionId,
      JSON.stringify(input.launchSpec),
      input.cwd,
      input.worktreePath,
      input.branch,
      input.notifyOnFinish ? 1 : 0,
      createdAt,
    );
    return {
      subagentId: input.subagentId,
      sessionId: input.sessionId,
      kind: input.kind,
      profileId: input.profileId,
      acpAgentId: input.acpAgentId,
      model: input.model,
      provider: input.provider,
      agentSessionId: input.agentSessionId,
      launchSpec: input.launchSpec,
      cwd: input.cwd,
      worktreePath: input.worktreePath,
      branch: input.branch,
      notifyOnFinish: input.notifyOnFinish,
      createdAt,
      endedAt: null,
    };
  }

  get(subagentId: string): ChatSubagentRunRecord | undefined {
    const row = this.#get.get(subagentId);
    return row === undefined ? undefined : rowToRecord(row);
  }

  list(sessionId: string): ChatSubagentRunRecord[] {
    return this.#list.all(sessionId).map(rowToRecord);
  }

  updateAgentSessionId(subagentId: string, agentSessionId: string | null): void {
    this.#updateAgentSessionId.run(agentSessionId, subagentId);
  }

  markEnded(subagentId: string, endedAt: number = this.#now()): void {
    this.#markEnded.run(endedAt, subagentId);
  }

  markActive(subagentId: string): void {
    this.#markActive.run(subagentId);
  }
}

/** In-memory `ChatSubagentRunStore` for bare unit tests that do not mount SQLite. */
export class MemoryChatSubagentRunStore implements ChatSubagentRunStore {
  readonly #runs = new Map<string, ChatSubagentRunRecord>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  create(input: CreateChatSubagentRunInput): ChatSubagentRunRecord {
    const record: ChatSubagentRunRecord = {
      subagentId: input.subagentId,
      sessionId: input.sessionId,
      kind: input.kind,
      profileId: input.profileId,
      acpAgentId: input.acpAgentId,
      model: input.model,
      provider: input.provider,
      agentSessionId: input.agentSessionId,
      launchSpec: input.launchSpec,
      cwd: input.cwd,
      worktreePath: input.worktreePath,
      branch: input.branch,
      notifyOnFinish: input.notifyOnFinish,
      createdAt: input.createdAt ?? this.#now(),
      endedAt: null,
    };
    this.#runs.set(record.subagentId, record);
    return record;
  }

  get(subagentId: string): ChatSubagentRunRecord | undefined {
    return this.#runs.get(subagentId);
  }

  list(sessionId: string): ChatSubagentRunRecord[] {
    return [...this.#runs.values()]
      .filter((record) => record.sessionId === sessionId)
      .toSorted((left, right) => left.createdAt - right.createdAt);
  }

  updateAgentSessionId(subagentId: string, agentSessionId: string | null): void {
    const existing = this.#runs.get(subagentId);
    if (existing !== undefined) {
      this.#runs.set(subagentId, { ...existing, agentSessionId });
    }
  }

  markEnded(subagentId: string, endedAt: number = this.#now()): void {
    const existing = this.#runs.get(subagentId);
    if (existing !== undefined) {
      this.#runs.set(subagentId, { ...existing, endedAt });
    }
  }

  markActive(subagentId: string): void {
    const existing = this.#runs.get(subagentId);
    if (existing !== undefined) {
      this.#runs.set(subagentId, { ...existing, endedAt: null });
    }
  }
}
