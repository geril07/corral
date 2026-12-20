import { ReviewCommentsList } from "@corral/protocol/composer-context";
import { AgentKind } from "@corral/protocol/config";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { z } from "zod";
import { PrivateLaunchSpec } from "../sessions/private-launch.ts";
import { newId } from "../storage/ids.ts";

export const ChatRunStatus = z.enum(["active", "ended", "failed"]);
export type ChatRunStatus = z.infer<typeof ChatRunStatus>;

export const ChatRunHandoffMeta = z.object({
  includedItems: z.number().int().nonnegative(),
  omittedItems: z.number().int().nonnegative(),
  truncated: z.boolean(),
  charCount: z.number().int().nonnegative(),
  budgetChars: z.number().int().nonnegative(),
  /** Retained on a failed cutover so `chat.retrySwitch` dispatches the exact user prompt once. */
  pendingText: z.string().optional(),
  pendingAcceptedAt: z.number().int().optional(),
  /** Attachment ids retained with `pendingText` so a retry forwards the same files. */
  pendingAttachmentIds: z.array(z.string().min(1)).optional(),
  /** Review comments retained with `pendingText` so a retry forwards the same feedback. */
  pendingReviewComments: ReviewCommentsList.optional(),
  /** Timeline item id of the `provider-switch` divider owned by this run. */
  switchItemId: z.string().optional(),
  /** Safe failure summary while `status === "failed"`. */
  error: z.string().optional(),
  /**
   * A budgeted `<chat-history-summary>` this run has not delivered yet. A fork or rewind stages it
   * on the fresh run; the first prompt composes it and clears this field.
   */
  pendingHandoff: z.string().optional(),
  /** The source `seq` a fork copied up to, kept for the run's record. */
  forkFromSeq: z.number().int().positive().optional(),
});
export type ChatRunHandoffMeta = z.infer<typeof ChatRunHandoffMeta>;

/** One provider run inside a single chat session (`chat_runs` row). */
export interface ChatRunRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly ordinal: number;
  readonly kind: AgentKind;
  readonly profileId: string | null;
  /** The configured `acpAgents` entry this run launched; `null` for a built-in kind. */
  readonly acpAgentId: string | null;
  readonly model: string | null;
  readonly provider: string | null;
  readonly agentSessionId: string | null;
  readonly launchSpec: PrivateLaunchSpec;
  readonly status: ChatRunStatus;
  readonly handoffMeta: ChatRunHandoffMeta | null;
  /** This run was imported from a native conversation and must resume it strictly. */
  readonly imported: boolean;
  readonly createdAt: number;
  readonly endedAt: number | null;
}

export interface CreateChatRunInput {
  readonly id?: string | undefined;
  readonly sessionId: string;
  readonly kind: AgentKind;
  readonly profileId: string | null;
  readonly acpAgentId?: string | null | undefined;
  readonly model: string | null;
  readonly provider: string | null;
  readonly agentSessionId: string | null;
  readonly launchSpec: PrivateLaunchSpec;
  readonly status?: ChatRunStatus | undefined;
  readonly handoffMeta?: ChatRunHandoffMeta | null | undefined;
  readonly imported?: boolean | undefined;
  readonly createdAt?: number | undefined;
}

/**
 * Durable store for per-provider runs inside a single chat session.
 * Historical runs are never resumed natively; only the active run is reconciled by `chat.reload`.
 */
export interface ChatRunStore {
  list(sessionId: string): ChatRunRecord[];
  get(runId: string): ChatRunRecord | undefined;
  /** The currently active run for this session, or `undefined` if none is active. */
  active(sessionId: string): ChatRunRecord | undefined;
  /** The highest-ordinal run for this session (whether `active`, `ended`, or `failed`). */
  latest(sessionId: string): ChatRunRecord | undefined;
  create(input: CreateChatRunInput): ChatRunRecord;
  /** Ensures ordinal 1 exists for a chat session created or resumed before any provider switch. */
  ensureInitialRun(input: Omit<CreateChatRunInput, "status" | "handoffMeta">): ChatRunRecord;
  updateModel(runId: string, model: string | null, provider: string | null): void;
  updateAgentSessionId(runId: string, agentSessionId: string | null): void;
  markEnded(runId: string, endedAt?: number): void;
  markFailed(runId: string, handoffMeta: ChatRunHandoffMeta | null): void;
  markActive(runId: string, handoffMeta?: ChatRunHandoffMeta | null): void;
}

function rowToRecord(row: Record<string, unknown>): ChatRunRecord {
  const handoffRaw = row["handoff_meta"];
  return {
    id: String(row["id"]),
    sessionId: String(row["session_id"]),
    ordinal: Number(row["ordinal"]),
    kind: AgentKind.parse(row["kind"]),
    profileId: typeof row["profile_id"] === "string" ? row["profile_id"] : null,
    acpAgentId: typeof row["acp_agent_id"] === "string" ? row["acp_agent_id"] : null,
    model: typeof row["model"] === "string" ? row["model"] : null,
    provider: typeof row["provider"] === "string" ? row["provider"] : null,
    agentSessionId: typeof row["agent_session_id"] === "string" ? row["agent_session_id"] : null,
    launchSpec: PrivateLaunchSpec.parse(JSON.parse(String(row["launch_spec"]))),
    status: ChatRunStatus.parse(row["status"]),
    handoffMeta:
      typeof handoffRaw === "string" ? ChatRunHandoffMeta.parse(JSON.parse(handoffRaw)) : null,
    imported: Number(row["imported"]) === 1,
    createdAt: Number(row["created_at"]),
    endedAt: typeof row["ended_at"] === "number" ? row["ended_at"] : null,
  };
}

const COLUMNS = `id, session_id, ordinal, kind, profile_id, acp_agent_id, model, provider,
  agent_session_id, launch_spec, status, handoff_meta, imported, created_at, ended_at`;

export class SqliteChatRunStore implements ChatRunStore {
  readonly #now: () => number;
  readonly #list: StatementSync;
  readonly #get: StatementSync;
  readonly #active: StatementSync;
  readonly #latest: StatementSync;
  readonly #nextOrdinal: StatementSync;
  readonly #insert: StatementSync;
  readonly #updateModel: StatementSync;
  readonly #updateAgentSessionId: StatementSync;
  readonly #markEnded: StatementSync;
  readonly #markFailed: StatementSync;
  readonly #markActive: StatementSync;

  constructor(db: DatabaseSync, now: () => number = Date.now) {
    this.#now = now;
    this.#list = db.prepare(
      `SELECT ${COLUMNS} FROM chat_runs WHERE session_id = ? ORDER BY ordinal ASC`,
    );
    this.#get = db.prepare(`SELECT ${COLUMNS} FROM chat_runs WHERE id = ?`);
    this.#active = db.prepare(
      `SELECT ${COLUMNS} FROM chat_runs WHERE session_id = ? AND status = 'active' ORDER BY ordinal DESC LIMIT 1`,
    );
    this.#latest = db.prepare(
      `SELECT ${COLUMNS} FROM chat_runs WHERE session_id = ? ORDER BY ordinal DESC LIMIT 1`,
    );
    this.#nextOrdinal = db.prepare(
      `SELECT COALESCE(MAX(ordinal), 0) + 1 AS next_ordinal FROM chat_runs WHERE session_id = ?`,
    );
    this.#insert = db.prepare(
      `INSERT INTO chat_runs
         (id, session_id, ordinal, kind, profile_id, acp_agent_id, model, provider, agent_session_id,
          launch_spec, status, handoff_meta, imported, created_at, ended_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    );
    this.#updateModel = db.prepare(`UPDATE chat_runs SET model = ?, provider = ? WHERE id = ?`);
    this.#updateAgentSessionId = db.prepare(
      `UPDATE chat_runs SET agent_session_id = ? WHERE id = ?`,
    );
    this.#markEnded = db.prepare(
      `UPDATE chat_runs SET status = 'ended', ended_at = ? WHERE id = ?`,
    );
    this.#markFailed = db.prepare(
      `UPDATE chat_runs SET status = 'failed', handoff_meta = ?, ended_at = ? WHERE id = ?`,
    );
    this.#markActive = db.prepare(
      `UPDATE chat_runs SET status = 'active', handoff_meta = ?, ended_at = NULL WHERE id = ?`,
    );
  }

  list(sessionId: string): ChatRunRecord[] {
    return this.#list.all(sessionId).map(rowToRecord);
  }

  get(runId: string): ChatRunRecord | undefined {
    const row = this.#get.get(runId);
    return row === undefined ? undefined : rowToRecord(row);
  }

  active(sessionId: string): ChatRunRecord | undefined {
    const row = this.#active.get(sessionId);
    return row === undefined ? undefined : rowToRecord(row);
  }

  latest(sessionId: string): ChatRunRecord | undefined {
    const row = this.#latest.get(sessionId);
    return row === undefined ? undefined : rowToRecord(row);
  }

  create(input: CreateChatRunInput): ChatRunRecord {
    const id = input.id ?? newId();
    const ordinalRow = this.#nextOrdinal.get(input.sessionId);
    const ordinal = Number(ordinalRow?.["next_ordinal"] ?? 1);
    const createdAt = input.createdAt ?? this.#now();
    const status = input.status ?? "active";
    const handoffMeta = input.handoffMeta ?? null;
    this.#insert.run(
      id,
      input.sessionId,
      ordinal,
      input.kind,
      input.profileId,
      input.acpAgentId ?? null,
      input.model,
      input.provider,
      input.agentSessionId,
      JSON.stringify(input.launchSpec),
      status,
      handoffMeta === null ? null : JSON.stringify(handoffMeta),
      input.imported === true ? 1 : 0,
      createdAt,
    );
    return {
      id,
      sessionId: input.sessionId,
      ordinal,
      kind: input.kind,
      profileId: input.profileId,
      acpAgentId: input.acpAgentId ?? null,
      model: input.model,
      provider: input.provider,
      agentSessionId: input.agentSessionId,
      launchSpec: input.launchSpec,
      status,
      handoffMeta,
      imported: input.imported === true,
      createdAt,
      endedAt: null,
    };
  }

  ensureInitialRun(input: Omit<CreateChatRunInput, "status" | "handoffMeta">): ChatRunRecord {
    const existing = this.active(input.sessionId) ?? this.latest(input.sessionId);
    if (existing !== undefined) return existing;
    return this.create({ ...input, status: "active", handoffMeta: null });
  }

  updateModel(runId: string, model: string | null, provider: string | null): void {
    this.#updateModel.run(model, provider, runId);
  }

  updateAgentSessionId(runId: string, agentSessionId: string | null): void {
    this.#updateAgentSessionId.run(agentSessionId, runId);
  }

  markEnded(runId: string, endedAt: number = this.#now()): void {
    this.#markEnded.run(endedAt, runId);
  }

  markFailed(runId: string, handoffMeta: ChatRunHandoffMeta | null): void {
    this.#markFailed.run(
      handoffMeta === null ? null : JSON.stringify(handoffMeta),
      this.#now(),
      runId,
    );
  }

  markActive(runId: string, handoffMeta?: ChatRunHandoffMeta | null): void {
    const existing = this.get(runId);
    const nextMeta = handoffMeta === undefined ? (existing?.handoffMeta ?? null) : handoffMeta;
    this.#markActive.run(nextMeta === null ? null : JSON.stringify(nextMeta), runId);
  }
}

/** In-memory `ChatRunStore` for bare unit tests that do not mount SQLite. */
export class MemoryChatRunStore implements ChatRunStore {
  readonly #runs = new Map<string, ChatRunRecord>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  list(sessionId: string): ChatRunRecord[] {
    return [...this.#runs.values()]
      .filter((run) => run.sessionId === sessionId)
      .sort((a, b) => a.ordinal - b.ordinal);
  }

  get(runId: string): ChatRunRecord | undefined {
    return this.#runs.get(runId);
  }

  active(sessionId: string): ChatRunRecord | undefined {
    return this.list(sessionId)
      .filter((run) => run.status === "active")
      .at(-1);
  }

  latest(sessionId: string): ChatRunRecord | undefined {
    return this.list(sessionId).at(-1);
  }

  create(input: CreateChatRunInput): ChatRunRecord {
    const existing = this.list(input.sessionId);
    const ordinal = (existing.at(-1)?.ordinal ?? 0) + 1;
    const record: ChatRunRecord = {
      id: input.id ?? newId(),
      sessionId: input.sessionId,
      ordinal,
      kind: input.kind,
      profileId: input.profileId,
      acpAgentId: input.acpAgentId ?? null,
      model: input.model,
      provider: input.provider,
      agentSessionId: input.agentSessionId,
      launchSpec: input.launchSpec,
      status: input.status ?? "active",
      handoffMeta: input.handoffMeta ?? null,
      imported: input.imported === true,
      createdAt: input.createdAt ?? this.#now(),
      endedAt: null,
    };
    this.#runs.set(record.id, record);
    return record;
  }

  ensureInitialRun(input: Omit<CreateChatRunInput, "status" | "handoffMeta">): ChatRunRecord {
    const existing = this.active(input.sessionId) ?? this.latest(input.sessionId);
    if (existing !== undefined) return existing;
    return this.create({ ...input, status: "active", handoffMeta: null });
  }

  updateModel(runId: string, model: string | null, provider: string | null): void {
    const existing = this.#runs.get(runId);
    if (existing !== undefined) this.#runs.set(runId, { ...existing, model, provider });
  }

  updateAgentSessionId(runId: string, agentSessionId: string | null): void {
    const existing = this.#runs.get(runId);
    if (existing !== undefined) this.#runs.set(runId, { ...existing, agentSessionId });
  }

  markEnded(runId: string, endedAt: number = this.#now()): void {
    const existing = this.#runs.get(runId);
    if (existing !== undefined) {
      this.#runs.set(runId, { ...existing, status: "ended", endedAt });
    }
  }

  markFailed(runId: string, handoffMeta: ChatRunHandoffMeta | null): void {
    const existing = this.#runs.get(runId);
    if (existing !== undefined) {
      this.#runs.set(runId, { ...existing, status: "failed", handoffMeta, endedAt: this.#now() });
    }
  }

  markActive(runId: string, handoffMeta?: ChatRunHandoffMeta | null): void {
    const existing = this.#runs.get(runId);
    if (existing !== undefined) {
      this.#runs.set(runId, {
        ...existing,
        status: "active",
        handoffMeta: handoffMeta === undefined ? existing.handoffMeta : handoffMeta,
        endedAt: null,
      });
    }
  }
}
