import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { ChatItem, ChatSubagentDescriptor, type ChatSequencedItem } from "@corral/protocol/chat";
import {
  CHAT_HISTORY_DEFAULT_LIMIT,
  CHAT_HISTORY_MAX_LIMIT,
  type ChatHistoryOutput,
  type ChatRewindInput,
  type ChatRewindOutput,
  type ChatSearchResult,
} from "@corral/protocol/rpc";
import { ChatBranchError, ChatStaleEpochError } from "./chat-errors.ts";
import { enforceItemBudget } from "./chat-budget.ts";

export function branchTarget(
  store: ChatTimelineStore,
  { sessionId, epoch, itemId }: ChatRewindInput,
) {
  const scope = store.getScope(sessionId);
  if (scope === undefined || scope.epoch !== epoch) throw new ChatStaleEpochError();
  const target = store.readActiveItems(sessionId, { itemId }).items[0];
  if (target === undefined)
    throw new ChatBranchError(
      "CHAT_INVALID_BOUNDARY",
      "This message is no longer in the conversation.",
    );
  return { scope, target };
}

type CheckAttachments = (ids: string[]) => void;

function rewindBefore(
  store: ChatTimelineStore,
  input: ChatRewindInput,
  checkAttachments: CheckAttachments,
): ChatRewindOutput {
  const { scope, target } = branchTarget(store, input);
  const { item, seq } = target;
  if (item.kind !== "user-message")
    throw new ChatBranchError("CHAT_INVALID_BOUNDARY", "Select a user message to edit.");
  if (item.attachments?.length) checkAttachments(item.attachments.map((ref) => ref.id));
  // An empty backward query over the entire active scope proves this is its first row.
  const previous = store.history(input.sessionId, { beforeSeq: seq, limit: 1 });
  const keepUpToSeq = previous.newestSeq ?? 0;
  const retiredCount = store.retireAfter(scope.id, keepUpToSeq);
  return {
    epoch: store.rotateEpoch(scope.id),
    keepUpToSeq,
    retiredCount,
    restored: {
      text: item.text,
      attachments: item.attachments ?? [],
      ...(item.reviewComments === undefined ? {} : { reviewComments: item.reviewComments }),
    },
  };
}

/** One scope row in `chat_scopes` (root chat when `subagentId` is `null`). */
export interface ChatScopeRecord {
  readonly id: number;
  readonly sessionId: string;
  readonly subagentId: string | null;
  readonly origin: "provider_native" | "corral_managed" | null;
  readonly epoch: string;
  readonly nextSeq: number;
  readonly descriptor: string | null;
  readonly updatedAt: number;
}

/** Optional provider metadata persisted beside an item for future reconciliation and run segments. */
export interface ChatItemWriteMeta {
  readonly runId?: string | null;
  readonly nativeId?: string | null;
}

export interface ChatItemWriteResult {
  readonly seq: number;
  readonly item: ChatItem;
  readonly inserted: boolean;
}

export interface ChatHistoryQuery {
  readonly subagentId?: string | undefined;
  readonly beforeSeq?: number | undefined;
  readonly limit?: number | undefined;
}

/** One full-text search across active items, optionally narrowed to a project or task. */
export interface ChatSearchQuery {
  readonly query: string;
  readonly projectId?: string | undefined;
  readonly taskId?: string | undefined;
  readonly limit?: number | undefined;
}

/** Addresses one read of a session's own active rows: one item id, or a forward page from a seq. */
export interface ChatHistoryReadQuery {
  readonly itemId?: string | undefined;
  readonly fromSeq?: number | undefined;
  readonly limit?: number | undefined;
}

export interface ChatHistoryReadResult {
  readonly items: ChatSequencedItem[];
  readonly hasMore: boolean;
}

export const CHAT_HISTORY_READ_DEFAULT_LIMIT = 5;
export const CHAT_HISTORY_READ_MAX_LIMIT = 10;

/** One stored item of the active run segment, with the prompt id reconciliation compares. */
export interface ChatSegmentEntry {
  readonly seq: number;
  readonly item: ChatItem;
  readonly nativeId: string | null;
}

export interface ChatTailPage {
  readonly items: ChatSequencedItem[];
  readonly hasOlder: boolean;
  readonly oldestSeq: number | null;
  readonly newestSeq: number | null;
}

/**
 * Durable storage for projected chat timelines, scopes, and disk-backed attachment cleanup.
 * Production passes `SqliteChatTimelineStore`; bare unit tests may use `MemoryChatTimelineStore`.
 */
export interface ChatTimelineStore {
  getOrCreateRootScope(sessionId: string): ChatScopeRecord;
  getScope(sessionId: string, subagentId?: string): ChatScopeRecord | undefined;
  /** Creates a child scope row (`subagent_id` set) or returns the existing one. */
  getOrCreateChildScope(
    sessionId: string,
    subagentId: string,
    origin: ChatSubagentDescriptor["origin"],
    descriptor: string,
  ): ChatScopeRecord;
  /** Replaces a child scope's origin and descriptor JSON; the timeline itself is untouched. */
  updateScopeDescriptor(
    scopeId: number,
    origin: ChatSubagentDescriptor["origin"],
    descriptor: string,
  ): void;
  /** Every child scope of one session, parsed from its stored descriptor and in creation order. */
  listSubagents(sessionId: string): ChatSubagentDescriptor[];
  hasPersistedItems(sessionId: string, subagentId?: string): boolean;
  /** Hides a privately prepared import's rows from global search until it publishes. */
  setPublished(sessionId: string, published: boolean): void;
  activeItem(scopeId: number, itemId: string): ChatItem | undefined;
  putItem(scopeId: number, item: ChatItem, meta?: ChatItemWriteMeta): ChatItemWriteResult;
  updateItemPayload(scopeId: number, item: ChatItem): ChatItem;
  tail(scopeId: number, limit: number): ChatTailPage;
  hasOlderThan(scopeId: number, seq: number): boolean;
  /**
   * The active items of one run segment in storage order. `runId` defaults to `null`, the segment
   * of rows written before run ids existed, so reconciliation compares only what the current run
   * owns; issue #405 passes the session's active run id here.
   */
  activeSegment(sessionId: string, runId?: string | null): ChatSegmentEntry[];
  /** All active items of the root scope across all runs, oldest first (for context handoff). */
  allActiveItems(sessionId: string): ChatSequencedItem[];
  /**
   * Active rows of one session addressed by item id or forward from a `seq`. A retired row and a
   * row of another session are both absent, so a caller cannot tell them apart.
   */
  readActiveItems(sessionId: string, query?: ChatHistoryReadQuery): ChatHistoryReadResult;
  history(sessionId: string, query?: ChatHistoryQuery): ChatHistoryOutput;
  /** Active rows matching a user query, newest first; retired and deleted rows are absent. */
  search(query: ChatSearchQuery): ChatSearchResult[];
  /** Whether the root scope still holds this `seq` as an active row. */
  hasActiveSeq(scopeId: number, seq: number): boolean;
  /**
   * Retires every active row after `keepUpToSeq` and returns how many moved. Retiring is
   * append-only: the rows stay for an audit but leave `chat.history`, the history tool and FTS.
   */
  retireAfter(scopeId: number, keepUpToSeq: number): number;
  rewindBefore(input: ChatRewindInput, checkAttachments: CheckAttachments): ChatRewindOutput;
  /** Retires one active row by item id; returns whether it moved. */
  retireItem(scopeId: number, itemId: string): boolean;
  /** Starts a new scope generation after a rewind and returns it. */
  rotateEpoch(scopeId: number): string;
  deleteSessionAttachments(sessionId: string): void;
}

const EMPTY_EPOCH = "empty";

/**
 * Resolves `relPath` strictly inside `attachmentsDir`, returning `null` if `relPath` attempts
 * path traversal, is absolute, or contains null bytes.
 */
export function resolveAttachmentPath(attachmentsDir: string, relPath: string): string | null {
  if (relPath.length === 0 || relPath.includes("\0") || isAbsolute(relPath)) return null;
  const root = resolve(attachmentsDir);
  const candidate = resolve(root, relPath);
  const rel = relative(root, candidate);
  if (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel)) return null;
  return candidate;
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined) return CHAT_HISTORY_DEFAULT_LIMIT;
  return Math.min(CHAT_HISTORY_MAX_LIMIT, Math.max(1, Math.floor(limit)));
}

function clampReadLimit(limit: number | undefined): number {
  if (limit === undefined) return CHAT_HISTORY_READ_DEFAULT_LIMIT;
  return Math.min(CHAT_HISTORY_READ_MAX_LIMIT, Math.max(1, Math.floor(limit)));
}

const SEARCH_DEFAULT_LIMIT = 30;
const SEARCH_MAX_LIMIT = 100;

function clampSearchLimit(limit: number | undefined): number {
  if (limit === undefined) return SEARCH_DEFAULT_LIMIT;
  return Math.min(SEARCH_MAX_LIMIT, Math.max(1, Math.floor(limit)));
}

/**
 * Turns user text into an FTS5 `MATCH` query of quoted tokens. FTS5 treats bare punctuation,
 * unbalanced parentheses and its own operators as syntax, so quoting every token and joining with
 * `AND` keeps a pasted error message literal; punctuation-only input matches nothing.
 */
export function ftsSearchQuery(query: string): string | null {
  const tokens = query.match(/[\p{L}\p{N}_]+/gu);
  if (tokens === null || tokens.length === 0) return null;
  return tokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(" ");
}

function toSequencedItem(row: Record<string, unknown>): ChatSequencedItem {
  return { seq: Number(row["seq"]), item: parseStoredItem(String(row["payload"])) };
}

function parseStoredItem(payload: string): ChatItem {
  return ChatItem.parse(JSON.parse(payload));
}

/** A child scope with no descriptor yet (or a shape an older build wrote) is not listed. */
function parseSubagentDescriptor(value: unknown): ChatSubagentDescriptor | null {
  if (typeof value !== "string") return null;
  try {
    const parsed = ChatSubagentDescriptor.safeParse(JSON.parse(value));
    if (!parsed.success) return null;
    const descriptor = parsed.data;
    if (descriptor.status === "running" && (descriptor.pendingRequestCount ?? 0) > 0)
      descriptor.status = "waiting";
    return descriptor;
  } catch {
    return null;
  }
}

function scopeFromRow(row: Record<string, unknown>): ChatScopeRecord {
  const origin = row["origin"];
  const subagentId = row["subagent_id"];
  const descriptor = row["descriptor"];
  return {
    id: Number(row["id"]),
    sessionId: String(row["session_id"]),
    subagentId: typeof subagentId === "string" ? subagentId : null,
    origin: origin === "provider_native" || origin === "corral_managed" ? origin : null,
    epoch: String(row["epoch"]),
    nextSeq: Number(row["next_seq"]),
    descriptor: typeof descriptor === "string" ? descriptor : null,
    updatedAt: Number(row["updated_at"]),
  };
}

/** SQLite-backed timeline store operating on `chat_scopes`, `chat_items`, and `chat_attachments`. */
export class SqliteChatTimelineStore implements ChatTimelineStore {
  readonly #db: DatabaseSync;
  readonly #attachmentsDir: string;
  readonly #now: () => number;

  readonly #selectRootScope: StatementSync;
  readonly #selectChildScope: StatementSync;
  readonly #selectChildScopes: StatementSync;
  readonly #insertRootScope: StatementSync;
  readonly #setScopePublished: StatementSync;
  readonly #insertChildScope: StatementSync;
  readonly #updateScopeDescriptor: StatementSync;
  readonly #selectScopeNextSeq: StatementSync;
  readonly #bumpScopeNextSeq: StatementSync;
  readonly #selectItemSeq: StatementSync;
  readonly #insertItem: StatementSync;
  readonly #updateItem: StatementSync;
  readonly #updateItemPayload: StatementSync;
  readonly #selectAnyActive: StatementSync;
  readonly #selectSegment: StatementSync;
  readonly #selectAllActive: StatementSync;
  readonly #selectReadItem: StatementSync;
  readonly #selectReadFromSeq: StatementSync;
  readonly #selectOlderExists: StatementSync;
  readonly #selectTail: StatementSync;
  readonly #selectBefore: StatementSync;
  readonly #selectAttachmentPaths: StatementSync;
  readonly #countAttachmentPath: StatementSync;
  readonly #deleteAttachmentRows: StatementSync;
  readonly #deleteStagedRows: StatementSync;
  readonly #selectActiveSeq: StatementSync;
  readonly #retireAfter: StatementSync;
  readonly #selectRetirementSeq: StatementSync;
  readonly #bumpScopeSeq: StatementSync;
  readonly #rotateEpoch: StatementSync;
  readonly #search: StatementSync;

  constructor(db: DatabaseSync, dataDir: string, now: () => number = Date.now) {
    this.#db = db;
    this.#attachmentsDir = join(dataDir, "attachments");
    this.#now = now;

    this.#selectRootScope = db.prepare(
      `SELECT id, session_id, subagent_id, origin, epoch, next_seq, descriptor, updated_at
         FROM chat_scopes
        WHERE session_id = ? AND subagent_id IS NULL`,
    );
    this.#selectChildScope = db.prepare(
      `SELECT id, session_id, subagent_id, origin, epoch, next_seq, descriptor, updated_at
         FROM chat_scopes
        WHERE session_id = ? AND subagent_id = ?`,
    );
    this.#selectChildScopes = db.prepare(
      `SELECT id, session_id, subagent_id, origin, epoch, next_seq, descriptor, updated_at
         FROM chat_scopes
        WHERE session_id = ? AND subagent_id IS NOT NULL
        ORDER BY id ASC`,
    );
    this.#insertRootScope = db.prepare(
      `INSERT INTO chat_scopes (session_id, subagent_id, origin, epoch, next_seq, descriptor, updated_at)
       VALUES (?, NULL, NULL, ?, 1, NULL, ?)`,
    );
    this.#setScopePublished = db.prepare(
      "UPDATE chat_scopes SET published = ? WHERE session_id = ?",
    );
    this.#insertChildScope = db.prepare(
      `INSERT INTO chat_scopes (session_id, subagent_id, origin, epoch, next_seq, descriptor, published, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, (SELECT published FROM chat_scopes
          WHERE session_id = ? AND subagent_id IS NULL), ?)`,
    );
    this.#updateScopeDescriptor = db.prepare(
      `UPDATE chat_scopes SET origin = ?, descriptor = ?, updated_at = ? WHERE id = ?`,
    );
    this.#selectScopeNextSeq = db.prepare(`SELECT next_seq FROM chat_scopes WHERE id = ?`);
    this.#bumpScopeNextSeq = db.prepare(
      `UPDATE chat_scopes SET next_seq = ?, updated_at = ? WHERE id = ?`,
    );
    this.#selectItemSeq = db.prepare(
      `SELECT seq FROM chat_items WHERE scope_id = ? AND item_id = ?`,
    );
    this.#insertItem = db.prepare(
      `INSERT INTO chat_items
         (scope_id, seq, item_id, run_id, kind, native_id, retired_by, created_at, updated_at, payload)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
    );
    this.#updateItem = db.prepare(
      `UPDATE chat_items
          SET kind = ?,
              payload = ?,
              updated_at = ?,
              run_id = COALESCE(?, run_id),
              native_id = COALESCE(?, native_id)
        WHERE scope_id = ? AND item_id = ?`,
    );
    this.#updateItemPayload = db.prepare(
      `UPDATE chat_items SET payload = ?, updated_at = ? WHERE scope_id = ? AND item_id = ?`,
    );
    this.#selectAnyActive = db.prepare(
      `SELECT 1 AS present FROM chat_items WHERE scope_id = ? AND retired_by IS NULL LIMIT 1`,
    );
    this.#selectSegment = db.prepare(
      `SELECT seq, payload, native_id
         FROM chat_items
        WHERE scope_id = ? AND retired_by IS NULL AND run_id IS ?
        ORDER BY seq ASC`,
    );
    this.#selectAllActive = db.prepare(
      `SELECT seq, payload
         FROM chat_items
        WHERE scope_id = ? AND retired_by IS NULL
        ORDER BY seq ASC`,
    );
    this.#selectReadItem = db.prepare(
      `SELECT seq, payload
         FROM chat_items
        WHERE scope_id = ? AND item_id = ? AND retired_by IS NULL`,
    );
    this.#selectReadFromSeq = db.prepare(
      `SELECT seq, payload
         FROM chat_items
        WHERE scope_id = ? AND seq >= ? AND retired_by IS NULL
        ORDER BY seq ASC
        LIMIT ?`,
    );
    this.#selectOlderExists = db.prepare(
      `SELECT 1 AS present FROM chat_items WHERE scope_id = ? AND retired_by IS NULL AND seq < ? LIMIT 1`,
    );
    this.#selectTail = db.prepare(
      `SELECT seq, payload
         FROM chat_items
        WHERE scope_id = ? AND retired_by IS NULL
        ORDER BY seq DESC
        LIMIT ?`,
    );
    this.#selectBefore = db.prepare(
      `SELECT seq, payload
         FROM chat_items
        WHERE scope_id = ? AND retired_by IS NULL AND seq < ?
        ORDER BY seq DESC
        LIMIT ?`,
    );
    this.#selectAttachmentPaths = db.prepare(
      `SELECT rel_path FROM chat_attachments WHERE session_id = ?
       UNION
       SELECT rel_path FROM chat_attachment_staging WHERE claimed_session_id = ?`,
    );
    this.#countAttachmentPath = db.prepare(
      `SELECT
         (SELECT COUNT(*) FROM chat_attachments WHERE rel_path = ?) +
         (SELECT COUNT(*) FROM chat_attachment_staging WHERE rel_path = ?) AS count`,
    );
    this.#deleteAttachmentRows = db.prepare(`DELETE FROM chat_attachments WHERE session_id = ?`);
    this.#deleteStagedRows = db.prepare(
      `DELETE FROM chat_attachment_staging WHERE claimed_session_id = ?`,
    );
    this.#selectActiveSeq = db.prepare(
      `SELECT 1 AS present FROM chat_items
        WHERE scope_id = ? AND seq = ? AND retired_by IS NULL`,
    );
    this.#selectRetirementSeq = db.prepare(`SELECT next_seq FROM chat_scopes WHERE id = ?`);
    this.#retireAfter = db.prepare(
      `UPDATE chat_items SET retired_by = ?, updated_at = ?
        WHERE scope_id = ? AND retired_by IS NULL AND seq > ?`,
    );
    this.#bumpScopeSeq = db.prepare(
      `UPDATE chat_scopes SET next_seq = ?, updated_at = ? WHERE id = ?`,
    );
    this.#rotateEpoch = db.prepare(`UPDATE chat_scopes SET epoch = ?, updated_at = ? WHERE id = ?`);
    this.#search = db.prepare(
      `SELECT t.id AS task_id, s.session_id AS session_id, s.subagent_id AS subagent_id,
              i.seq AS seq, i.item_id AS item_id, i.updated_at AS updated_at,
              snippet(chat_items_fts, 0, '', '', '…', 12) AS snippet
         FROM chat_items_fts
         JOIN chat_items i ON i.rowid = chat_items_fts.rowid
         JOIN chat_scopes s ON s.id = i.scope_id
         JOIN sessions ss ON ss.id = s.session_id
         JOIN tasks t ON t.id = ss.task_id
        WHERE chat_items_fts MATCH ?
          AND i.retired_by IS NULL
          AND s.published = 1
          AND t.pending_import = 0
          AND ss.pending_import = 0
          AND (? IS NULL OR t.project_id = ?)
          AND (? IS NULL OR t.id = ?)
        ORDER BY i.updated_at DESC
        LIMIT ?`,
    );
  }

  getScope(sessionId: string, subagentId?: string): ChatScopeRecord | undefined {
    const row =
      subagentId === undefined
        ? this.#selectRootScope.get(sessionId)
        : this.#selectChildScope.get(sessionId, subagentId);
    return row === undefined ? undefined : scopeFromRow(row);
  }

  getOrCreateRootScope(sessionId: string): ChatScopeRecord {
    const existing = this.getScope(sessionId);
    if (existing !== undefined) return existing;
    const now = this.#now();
    const epoch = randomUUID();
    this.#insertRootScope.run(sessionId, epoch, now);
    const created = this.getScope(sessionId);
    if (created === undefined) {
      throw new Error(`failed to read created chat scope for session ${sessionId}`);
    }
    return created;
  }

  getOrCreateChildScope(
    sessionId: string,
    subagentId: string,
    origin: ChatSubagentDescriptor["origin"],
    descriptor: string,
  ): ChatScopeRecord {
    const existing = this.getScope(sessionId, subagentId);
    if (existing !== undefined) return existing;
    const now = this.#now();
    const epoch = randomUUID();
    this.#insertChildScope.run(sessionId, subagentId, origin, epoch, descriptor, sessionId, now);
    const created = this.getScope(sessionId, subagentId);
    if (created === undefined) {
      throw new Error(`failed to read created child chat scope for session ${sessionId}`);
    }
    return created;
  }

  updateScopeDescriptor(
    scopeId: number,
    origin: ChatSubagentDescriptor["origin"],
    descriptor: string,
  ): void {
    this.#updateScopeDescriptor.run(origin, descriptor, this.#now(), scopeId);
  }

  listSubagents(sessionId: string): ChatSubagentDescriptor[] {
    const parsed: ChatSubagentDescriptor[] = [];
    for (const row of this.#selectChildScopes.all(sessionId)) {
      const descriptor = parseSubagentDescriptor(row["descriptor"]);
      if (descriptor !== null) parsed.push(descriptor);
    }
    return parsed;
  }

  hasPersistedItems(sessionId: string, subagentId?: string): boolean {
    const scope = this.getScope(sessionId, subagentId);
    if (scope === undefined) return false;
    return this.#selectAnyActive.get(scope.id) !== undefined;
  }

  setPublished(sessionId: string, published: boolean): void {
    this.#setScopePublished.run(published ? 1 : 0, sessionId);
  }

  activeItem(scopeId: number, itemId: string): ChatItem | undefined {
    const row = this.#selectReadItem.get(scopeId, itemId);
    return row === undefined ? undefined : parseStoredItem(String(row["payload"]));
  }

  putItem(scopeId: number, item: ChatItem, meta?: ChatItemWriteMeta): ChatItemWriteResult {
    const budgeted = enforceItemBudget(item);
    const payload = JSON.stringify(budgeted);
    const now = this.#now();
    const runId = meta?.runId ?? null;
    const nativeId = meta?.nativeId ?? null;

    const existing = this.#selectItemSeq.get(scopeId, budgeted.id);
    if (existing !== undefined) {
      this.#updateItem.run(budgeted.kind, payload, now, runId, nativeId, scopeId, budgeted.id);
      return { seq: Number(existing["seq"]), item: budgeted, inserted: false };
    }

    this.#db.exec("BEGIN");
    try {
      const scopeRow = this.#selectScopeNextSeq.get(scopeId);
      if (scopeRow === undefined) {
        throw new Error(`chat scope ${scopeId} does not exist`);
      }
      const seq = Number(scopeRow["next_seq"]);
      this.#bumpScopeNextSeq.run(seq + 1, now, scopeId);
      this.#insertItem.run(
        scopeId,
        seq,
        budgeted.id,
        runId,
        budgeted.kind,
        nativeId,
        now,
        now,
        payload,
      );
      this.#db.exec("COMMIT");
      return { seq, item: budgeted, inserted: true };
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  updateItemPayload(scopeId: number, item: ChatItem): ChatItem {
    const budgeted = enforceItemBudget(item);
    this.#updateItemPayload.run(JSON.stringify(budgeted), this.#now(), scopeId, budgeted.id);
    return budgeted;
  }

  tail(scopeId: number, limit: number): ChatTailPage {
    const effective = Math.max(1, Math.floor(limit));
    const rows = this.#selectTail.all(scopeId, effective + 1);
    return toTailPage(rows, effective);
  }

  hasOlderThan(scopeId: number, seq: number): boolean {
    return this.#selectOlderExists.get(scopeId, seq) !== undefined;
  }

  activeSegment(sessionId: string, runId: string | null = null): ChatSegmentEntry[] {
    const scope = this.getScope(sessionId);
    if (scope === undefined) return [];
    return this.#selectSegment.all(scope.id, runId).map((row) => {
      const nativeId = row["native_id"];
      return {
        seq: Number(row["seq"]),
        item: parseStoredItem(String(row["payload"])),
        nativeId: typeof nativeId === "string" ? nativeId : null,
      };
    });
  }

  allActiveItems(sessionId: string): ChatSequencedItem[] {
    const scope = this.getScope(sessionId);
    if (scope === undefined) return [];
    return this.#selectAllActive.all(scope.id).map((row) => ({
      seq: Number(row["seq"]),
      item: parseStoredItem(String(row["payload"])),
    }));
  }

  readActiveItems(sessionId: string, query?: ChatHistoryReadQuery): ChatHistoryReadResult {
    const scope = this.getScope(sessionId);
    if (scope === undefined) return { items: [], hasMore: false };
    if (query?.itemId !== undefined) {
      const row = this.#selectReadItem.get(scope.id, query.itemId);
      return { items: row === undefined ? [] : [toSequencedItem(row)], hasMore: false };
    }
    const limit = clampReadLimit(query?.limit);
    const startSeq = Math.max(1, Math.floor(query?.fromSeq ?? 1));
    const rows = this.#selectReadFromSeq.all(scope.id, startSeq, limit + 1);
    const hasMore = rows.length > limit;
    return {
      items: (hasMore ? rows.slice(0, limit) : rows).map((row) => toSequencedItem(row)),
      hasMore,
    };
  }

  history(sessionId: string, query?: ChatHistoryQuery): ChatHistoryOutput {
    const scope = this.getScope(sessionId, query?.subagentId);
    if (scope === undefined) {
      return {
        epoch: EMPTY_EPOCH,
        items: [],
        hasOlder: false,
        oldestSeq: null,
        newestSeq: null,
      };
    }
    const effective = clampLimit(query?.limit);
    const rows =
      query?.beforeSeq === undefined
        ? this.#selectTail.all(scope.id, effective + 1)
        : this.#selectBefore.all(scope.id, query.beforeSeq, effective + 1);
    const page = toTailPage(rows, effective);
    return {
      epoch: scope.epoch,
      ...page,
    };
  }

  search(query: ChatSearchQuery): ChatSearchResult[] {
    const match = ftsSearchQuery(query.query);
    if (match === null) return [];
    const limit = clampSearchLimit(query.limit);
    const projectId = query.projectId ?? null;
    const taskId = query.taskId ?? null;
    return this.#search.all(match, projectId, projectId, taskId, taskId, limit).map((row) => {
      const subagentId = row["subagent_id"];
      return {
        taskId: String(row["task_id"]),
        sessionId: String(row["session_id"]),
        subagentId: typeof subagentId === "string" ? subagentId : null,
        seq: Number(row["seq"]),
        itemId: String(row["item_id"]),
        snippet: String(row["snippet"]),
        updatedAt: Number(row["updated_at"]),
      };
    });
  }

  hasActiveSeq(scopeId: number, seq: number): boolean {
    return this.#selectActiveSeq.get(scopeId, seq) !== undefined;
  }

  rewindBefore(input: ChatRewindInput, checkAttachments: CheckAttachments): ChatRewindOutput {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const output = rewindBefore(this, input, checkAttachments);
      this.#db.exec("COMMIT");
      return output;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  retireAfter(scopeId: number, keepUpToSeq: number): number {
    const now = this.#now();
    const row = this.#selectRetirementSeq.get(scopeId);
    if (row === undefined) return 0;
    const retirementSeq = Number(row["next_seq"]);
    this.#db.exec("SAVEPOINT retire_tail");
    try {
      const result = this.#retireAfter.run(retirementSeq, now, scopeId, keepUpToSeq);
      this.#bumpScopeSeq.run(retirementSeq + 1, now, scopeId);
      this.#db.exec("RELEASE retire_tail");
      return Number(result.changes);
    } catch (error) {
      this.#db.exec("ROLLBACK TO retire_tail; RELEASE retire_tail");
      throw error;
    }
  }

  retireItem(scopeId: number, itemId: string): boolean {
    const row = this.#selectRetirementSeq.get(scopeId);
    if (row === undefined) return false;
    const retirementSeq = Number(row["next_seq"]);
    const now = this.#now();
    this.#db.exec("BEGIN");
    try {
      const result = this.#db
        .prepare(
          `UPDATE chat_items SET retired_by = ?, updated_at = ?
            WHERE scope_id = ? AND item_id = ? AND retired_by IS NULL`,
        )
        .run(retirementSeq, now, scopeId, itemId);
      if (Number(result.changes) === 0) {
        this.#db.exec("ROLLBACK");
        return false;
      }
      this.#bumpScopeSeq.run(retirementSeq + 1, now, scopeId);
      this.#db.exec("COMMIT");
      return true;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  rotateEpoch(scopeId: number): string {
    const epoch = randomUUID();
    this.#rotateEpoch.run(epoch, this.#now(), scopeId);
    return epoch;
  }

  /**
   * Removes this session's attachment and staged rows and unlinks each blob only when neither
   * table still references it: identical bytes share one `rel_path`, so deleting one session must
   * not break a deduplicated blob another session or an unclaimed staged upload still uses.
   */
  deleteSessionAttachments(sessionId: string): void {
    const rows = this.#selectAttachmentPaths.all(sessionId, sessionId);
    const relPaths = new Set(rows.map((row) => String(row["rel_path"])));
    this.#deleteAttachmentRows.run(sessionId);
    this.#deleteStagedRows.run(sessionId);
    for (const relPath of relPaths) {
      const remaining = Number(this.#countAttachmentPath.get(relPath, relPath)?.["count"] ?? 0);
      if (remaining > 0) continue;
      const fullPath = resolveAttachmentPath(this.#attachmentsDir, relPath);
      if (fullPath === null) continue;
      rmSync(fullPath, { force: true });
    }
  }
}

function toTailPage(rows: Record<string, unknown>[], limit: number): ChatTailPage {
  const hasOlder = rows.length > limit;
  const pageRows = hasOlder ? rows.slice(0, limit) : rows;
  pageRows.reverse();
  const items: ChatSequencedItem[] = pageRows.map((row) => ({
    seq: Number(row["seq"]),
    item: parseStoredItem(String(row["payload"])),
  }));
  return {
    items,
    hasOlder,
    oldestSeq: items[0]?.seq ?? null,
    newestSeq: items[items.length - 1]?.seq ?? null,
  };
}

interface MemoryScope {
  record: ChatScopeRecord;
  items: Array<{
    seq: number;
    item: ChatItem;
    runId: string | null;
    nativeId: string | null;
    retiredBy: number | null;
  }>;
  indexById: Map<string, number>;
}

/** In-memory timeline store for bare unit tests that do not mount SQLite. */
export class MemoryChatTimelineStore implements ChatTimelineStore {
  #nextScopeId = 1;
  readonly #scopes = new Map<number, MemoryScope>();
  readonly #byKey = new Map<string, number>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  #key(sessionId: string, subagentId: string | null): string {
    return subagentId === null ? `${sessionId}\0` : `${sessionId}\0${subagentId}`;
  }

  getScope(sessionId: string, subagentId?: string): ChatScopeRecord | undefined {
    const id = this.#byKey.get(this.#key(sessionId, subagentId ?? null));
    return id === undefined ? undefined : this.#scopes.get(id)?.record;
  }

  getOrCreateRootScope(sessionId: string): ChatScopeRecord {
    const existing = this.getScope(sessionId);
    if (existing !== undefined) return existing;
    const id = this.#nextScopeId++;
    const record: ChatScopeRecord = {
      id,
      sessionId,
      subagentId: null,
      origin: null,
      epoch: randomUUID(),
      nextSeq: 1,
      descriptor: null,
      updatedAt: this.#now(),
    };
    this.#scopes.set(id, { record, items: [], indexById: new Map() });
    this.#byKey.set(this.#key(sessionId, null), id);
    return record;
  }

  getOrCreateChildScope(
    sessionId: string,
    subagentId: string,
    origin: ChatSubagentDescriptor["origin"],
    descriptor: string,
  ): ChatScopeRecord {
    const existing = this.getScope(sessionId, subagentId);
    if (existing !== undefined) return existing;
    const id = this.#nextScopeId++;
    const record: ChatScopeRecord = {
      id,
      sessionId,
      subagentId,
      origin,
      epoch: randomUUID(),
      nextSeq: 1,
      descriptor,
      updatedAt: this.#now(),
    };
    this.#scopes.set(id, { record, items: [], indexById: new Map() });
    this.#byKey.set(this.#key(sessionId, subagentId), id);
    return record;
  }

  updateScopeDescriptor(
    scopeId: number,
    origin: ChatSubagentDescriptor["origin"],
    descriptor: string,
  ): void {
    const scope = this.#scopes.get(scopeId);
    if (scope === undefined) return;
    scope.record = { ...scope.record, origin, descriptor, updatedAt: this.#now() };
  }

  listSubagents(sessionId: string): ChatSubagentDescriptor[] {
    const parsed: ChatSubagentDescriptor[] = [];
    for (const scope of this.#scopes.values()) {
      if (scope.record.sessionId !== sessionId || scope.record.subagentId === null) continue;
      const descriptor = parseSubagentDescriptor(scope.record.descriptor);
      if (descriptor !== null) parsed.push(descriptor);
    }
    return parsed.toSorted((left, right) => left.createdAt - right.createdAt);
  }

  hasPersistedItems(sessionId: string, subagentId?: string): boolean {
    const id = this.#byKey.get(this.#key(sessionId, subagentId ?? null));
    if (id === undefined) return false;
    const scope = this.#scopes.get(id);
    return scope !== undefined && scope.items.some((entry) => entry.retiredBy === null);
  }

  setPublished(_sessionId: string, _published: boolean): void {}

  activeItem(scopeId: number, itemId: string): ChatItem | undefined {
    const scope = this.#scopes.get(scopeId);
    const index = scope?.indexById.get(itemId);
    const entry = index === undefined ? undefined : scope?.items[index];
    return entry?.retiredBy === null ? entry.item : undefined;
  }

  putItem(scopeId: number, item: ChatItem, meta?: ChatItemWriteMeta): ChatItemWriteResult {
    const scope = this.#scopes.get(scopeId);
    if (scope === undefined) throw new Error(`chat scope ${scopeId} does not exist`);
    const budgeted = enforceItemBudget(item);
    const existingIdx = scope.indexById.get(budgeted.id);
    if (existingIdx !== undefined) {
      const existing = scope.items[existingIdx]!;
      scope.items[existingIdx] = {
        ...existing,
        item: budgeted,
        runId: meta?.runId ?? existing.runId,
        nativeId: meta?.nativeId ?? existing.nativeId,
      };
      return { seq: existing.seq, item: budgeted, inserted: false };
    }
    const seq = scope.record.nextSeq;
    scope.record = { ...scope.record, nextSeq: seq + 1, updatedAt: this.#now() };
    scope.indexById.set(budgeted.id, scope.items.length);
    scope.items.push({
      seq,
      item: budgeted,
      runId: meta?.runId ?? null,
      nativeId: meta?.nativeId ?? null,
      retiredBy: null,
    });
    return { seq, item: budgeted, inserted: true };
  }

  updateItemPayload(scopeId: number, item: ChatItem): ChatItem {
    const scope = this.#scopes.get(scopeId);
    const budgeted = enforceItemBudget(item);
    if (scope === undefined) return budgeted;
    const existingIdx = scope.indexById.get(budgeted.id);
    if (existingIdx !== undefined) {
      const existing = scope.items[existingIdx]!;
      scope.items[existingIdx] = { ...existing, item: budgeted };
    }
    return budgeted;
  }

  tail(scopeId: number, limit: number): ChatTailPage {
    const scope = this.#scopes.get(scopeId);
    if (scope === undefined) {
      return { items: [], hasOlder: false, oldestSeq: null, newestSeq: null };
    }
    const active = scope.items.filter((entry) => entry.retiredBy === null);
    const effective = Math.max(1, Math.floor(limit));
    const hasOlder = active.length > effective;
    const slice = hasOlder ? active.slice(active.length - effective) : active;
    const items = slice.map((entry) => ({ seq: entry.seq, item: entry.item }));
    return {
      items,
      hasOlder,
      oldestSeq: items[0]?.seq ?? null,
      newestSeq: items[items.length - 1]?.seq ?? null,
    };
  }

  hasOlderThan(scopeId: number, seq: number): boolean {
    const scope = this.#scopes.get(scopeId);
    if (scope === undefined) return false;
    return scope.items.some((entry) => entry.retiredBy === null && entry.seq < seq);
  }

  activeSegment(sessionId: string, runId: string | null = null): ChatSegmentEntry[] {
    const id = this.#byKey.get(this.#key(sessionId, null));
    const scope = id === undefined ? undefined : this.#scopes.get(id);
    if (scope === undefined) return [];
    return scope.items
      .filter((entry) => entry.retiredBy === null && entry.runId === runId)
      .map((entry) => ({ seq: entry.seq, item: entry.item, nativeId: entry.nativeId }));
  }

  allActiveItems(sessionId: string): ChatSequencedItem[] {
    const id = this.#byKey.get(this.#key(sessionId, null));
    const scope = id === undefined ? undefined : this.#scopes.get(id);
    if (scope === undefined) return [];
    return scope.items
      .filter((entry) => entry.retiredBy === null)
      .map((entry) => ({ seq: entry.seq, item: entry.item }));
  }

  readActiveItems(sessionId: string, query?: ChatHistoryReadQuery): ChatHistoryReadResult {
    const id = this.#byKey.get(this.#key(sessionId, null));
    const scope = id === undefined ? undefined : this.#scopes.get(id);
    if (scope === undefined) return { items: [], hasMore: false };
    const active = scope.items.filter((entry) => entry.retiredBy === null);
    if (query?.itemId !== undefined) {
      const entry = active.find((candidate) => candidate.item.id === query.itemId);
      return {
        items: entry === undefined ? [] : [{ seq: entry.seq, item: entry.item }],
        hasMore: false,
      };
    }
    const startSeq = Math.max(1, Math.floor(query?.fromSeq ?? 1));
    const limit = clampReadLimit(query?.limit);
    const matching = active.filter((entry) => entry.seq >= startSeq);
    return {
      items: matching.slice(0, limit).map((entry) => ({ seq: entry.seq, item: entry.item })),
      hasMore: matching.length > limit,
    };
  }

  history(sessionId: string, query?: ChatHistoryQuery): ChatHistoryOutput {
    const id = this.#byKey.get(this.#key(sessionId, query?.subagentId ?? null));
    if (id === undefined) {
      return {
        epoch: EMPTY_EPOCH,
        items: [],
        hasOlder: false,
        oldestSeq: null,
        newestSeq: null,
      };
    }
    const scope = this.#scopes.get(id)!;
    const active = scope.items.filter(
      (entry) =>
        entry.retiredBy === null && (query?.beforeSeq === undefined || entry.seq < query.beforeSeq),
    );
    const effective = clampLimit(query?.limit);
    const hasOlder = active.length > effective;
    const slice = hasOlder ? active.slice(active.length - effective) : active;
    const items = slice.map((entry) => ({ seq: entry.seq, item: entry.item }));
    return {
      epoch: scope.record.epoch,
      items,
      hasOlder,
      oldestSeq: items[0]?.seq ?? null,
      newestSeq: items[items.length - 1]?.seq ?? null,
    };
  }

  search(): ChatSearchResult[] {
    // The in-memory store is a bare unit-test seam; it carries no cross-session index.
    return [];
  }

  hasActiveSeq(scopeId: number, seq: number): boolean {
    const scope = this.#scopes.get(scopeId);
    return (
      scope !== undefined &&
      scope.items.some((entry) => entry.seq === seq && entry.retiredBy === null)
    );
  }

  rewindBefore(input: ChatRewindInput, checkAttachments: CheckAttachments): ChatRewindOutput {
    return rewindBefore(this, input, checkAttachments);
  }

  retireAfter(scopeId: number, keepUpToSeq: number): number {
    const scope = this.#scopes.get(scopeId);
    if (scope === undefined) return 0;
    const retirementSeq = scope.record.nextSeq;
    let retired = 0;
    scope.items = scope.items.map((entry) => {
      if (entry.retiredBy !== null || entry.seq <= keepUpToSeq) return entry;
      retired += 1;
      return { ...entry, retiredBy: retirementSeq };
    });
    scope.record = {
      ...scope.record,
      nextSeq: retirementSeq + 1,
      updatedAt: this.#now(),
    };
    return retired;
  }

  retireItem(scopeId: number, itemId: string): boolean {
    const scope = this.#scopes.get(scopeId);
    if (scope === undefined) return false;
    const index = scope.items.findIndex(
      (entry) => entry.item.id === itemId && entry.retiredBy === null,
    );
    if (index < 0) return false;
    const retirementSeq = scope.record.nextSeq;
    scope.items = scope.items.with(index, {
      ...scope.items[index]!,
      retiredBy: retirementSeq,
    });
    scope.record = {
      ...scope.record,
      nextSeq: retirementSeq + 1,
      updatedAt: this.#now(),
    };
    return true;
  }

  rotateEpoch(scopeId: number): string {
    const scope = this.#scopes.get(scopeId);
    const epoch = randomUUID();
    if (scope !== undefined) scope.record = { ...scope.record, epoch, updatedAt: this.#now() };
    return epoch;
  }

  deleteSessionAttachments(): void {
    // In-memory store has no disk-backed attachments.
  }
}
