import type {
  ChatModelRef,
  ChatModelSelection,
  ChatQueuedMessage,
  ChatQueueStatus,
  ChatRememberedChoice,
  ChatTurnChoice,
  ChatVariantChoice,
} from "@corral/protocol/chat";
import {
  ChatModelSelection as SelectionSchema,
  ChatSwitchTarget as SwitchTargetSchema,
  ChatTurnChoice as TurnChoiceSchema,
  ChatVariantChoice as VariantSchema,
} from "@corral/protocol/chat";
import { ReviewCommentsList, type ReviewCommentRecord } from "@corral/protocol/composer-context";
import {
  modelKey,
  ModelSelectionTarget as TargetSchema,
  type ModelSelectionTarget,
} from "@corral/protocol/models";
import type { DatabaseSync } from "node:sqlite";
import {
  choiceScopeKey,
  sameModelSelectionTarget,
  storedModelSelectionTarget,
  type ChatChoiceScope,
  type ChatChoiceStore,
} from "./chat-choices.ts";

const QUEUE_STATUSES: readonly ChatQueueStatus[] = [
  "queued",
  "sending",
  "accepted",
  "undelivered",
  "uncertain",
  "boundary-unknown",
  "uncertain-idle",
  "accepted-idle",
  "completed",
];

/**
 * The server's durable chat choices (`chat_session_selections`, `chat_thinking_memory`,
 * `chat_queue`). A choice this build cannot read is treated as absent instead of keeping a session
 * from starting, because the transcript is rebuilt from the agent regardless; a queue row keeps its
 * text even when its captured selection no longer parses, so nothing the user wrote disappears.
 *
 * Opening the store is also the recovery point for a server that died with work queued. A
 * `sending` row may have reached the agent, so it becomes `uncertain`; a `queued` row followed a
 * turn whose outcome the restarted server cannot observe, so it becomes `undelivered`. Neither is
 * sent again on its own.
 */
export class SqliteChatChoices implements ChatChoiceStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    db.exec("UPDATE chat_queue SET status = 'uncertain' WHERE status = 'sending'");
    db.exec("UPDATE chat_queue SET status = 'boundary-unknown' WHERE status = 'accepted'");
    db.exec("UPDATE chat_queue SET status = 'undelivered' WHERE status = 'queued'");
  }

  selection(sessionId: string): ChatModelSelection | null {
    const row = this.#db
      .prepare("SELECT selection FROM chat_session_selections WHERE session_id = ?")
      .get(sessionId);
    if (typeof row?.["selection"] !== "string") return null;
    return parseJson(row["selection"], (value) => SelectionSchema.safeParse(value));
  }

  setSelection(sessionId: string, selection: ChatModelSelection): void {
    this.#db
      .prepare(
        `INSERT INTO chat_session_selections (session_id, selection, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET selection = excluded.selection,
           updated_at = excluded.updated_at`,
      )
      .run(sessionId, JSON.stringify(selection), Date.now());
  }

  clearSelection(sessionId: string): void {
    this.#db.prepare("DELETE FROM chat_session_selections WHERE session_id = ?").run(sessionId);
  }

  stagedSwitch(sessionId: string): ChatTurnChoice | null {
    const row = this.#db
      .prepare("SELECT target FROM chat_staged_switches WHERE session_id = ?")
      .get(sessionId);
    if (typeof row?.["target"] !== "string") return null;
    return parseJson(row["target"], (value) => TurnChoiceSchema.safeParse(value));
  }

  setStagedSwitch(sessionId: string, target: ChatTurnChoice): void {
    this.#db
      .prepare(
        `INSERT INTO chat_staged_switches (session_id, target, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET target = excluded.target,
           updated_at = excluded.updated_at`,
      )
      .run(sessionId, JSON.stringify(target), Date.now());
  }

  clearStagedSwitch(sessionId: string): void {
    this.#db.prepare("DELETE FROM chat_staged_switches WHERE session_id = ?").run(sessionId);
  }

  rememberedLevel(scope: ChatChoiceScope, model: ChatModelRef): string | null {
    const row = this.#db
      .prepare(
        "SELECT level FROM chat_thinking_memory WHERE scope = ? AND model = ? AND confirmed = 1",
      )
      .get(choiceScopeKey(scope), modelKey(model));
    return typeof row?.["level"] === "string" && row["level"] !== "" ? row["level"] : null;
  }

  rememberLevel(scope: ChatChoiceScope, model: ChatModelRef, level: string): void {
    this.#db
      .prepare(
        `INSERT INTO chat_thinking_memory (scope, model, level, variant, confirmed, updated_at)
         VALUES (?, ?, ?, NULL, 1, ?)
         ON CONFLICT(scope, model) DO UPDATE SET level = excluded.level, variant = NULL,
           confirmed = 1, updated_at = excluded.updated_at`,
      )
      .run(choiceScopeKey(scope), modelKey(model), level, Date.now());
  }

  rememberedVariant(scope: ChatChoiceScope, model: ChatModelRef): ChatVariantChoice | null {
    const row = this.#db
      .prepare(
        "SELECT variant FROM chat_thinking_memory WHERE scope = ? AND model = ? AND confirmed = 1",
      )
      .get(choiceScopeKey(scope), modelKey(model));
    if (typeof row?.["variant"] !== "string") return null;
    return parseJson(row["variant"], (value) => VariantSchema.safeParse(value));
  }

  rememberVariant(scope: ChatChoiceScope, model: ChatModelRef, variant: ChatVariantChoice): void {
    this.#db
      .prepare(
        `INSERT INTO chat_thinking_memory (scope, model, level, variant, confirmed, updated_at)
         VALUES (?, ?, '', ?, 1, ?)
         ON CONFLICT(scope, model) DO UPDATE SET level = '', variant = excluded.variant,
           confirmed = 1, updated_at = excluded.updated_at`,
      )
      .run(choiceScopeKey(scope), modelKey(model), JSON.stringify(variant), Date.now());
  }

  rememberedChoice(scope: ChatChoiceScope, model: ChatModelRef): ChatRememberedChoice {
    return {
      level: this.rememberedLevel(scope, model),
      variant: this.rememberedVariant(scope, model),
    };
  }

  clearRememberedChoice(scope: ChatChoiceScope, model: ChatModelRef): void {
    this.#db
      .prepare("DELETE FROM chat_thinking_memory WHERE scope = ? AND model = ?")
      .run(choiceScopeKey(scope), modelKey(model));
  }

  lastModelSelection(): ModelSelectionTarget | null {
    const row = this.#db.prepare("SELECT target FROM model_selection_memory WHERE id = 1").get();
    if (typeof row?.["target"] !== "string") return null;
    return parseJson(row["target"], (value) => TargetSchema.safeParse(value));
  }

  lastModelSelectionSequence(): number {
    const row = this.#db.prepare("SELECT sequence FROM model_selection_memory WHERE id = 1").get();
    const sequence = Number(row?.["sequence"] ?? 0);
    return Number.isSafeInteger(sequence) && sequence > 0 ? sequence : 0;
  }

  reserveModelSelectionSequence(): number {
    const row = this.#db
      .prepare("SELECT sequence, reserved_sequence FROM model_selection_memory WHERE id = 1")
      .get();
    const committed = positiveInteger(row?.["sequence"]);
    const reserved = positiveInteger(row?.["reserved_sequence"]);
    const next = Math.max(committed, reserved) + 1;
    if (row === undefined) {
      this.#db
        .prepare(
          `INSERT INTO model_selection_memory (id, target, sequence, reserved_sequence, updated_at)
           VALUES (1, NULL, 0, ?, ?)`,
        )
        .run(next, Date.now());
    } else {
      this.#db
        .prepare(
          "UPDATE model_selection_memory SET reserved_sequence = ?, updated_at = ? WHERE id = 1",
        )
        .run(next, Date.now());
    }
    return next;
  }

  rememberModelSelection(target: ModelSelectionTarget, sequence?: number): boolean {
    const assigned = sequence ?? this.reserveModelSelectionSequence();
    const row = this.#db
      .prepare(
        "SELECT target, sequence, reserved_sequence FROM model_selection_memory WHERE id = 1",
      )
      .get();
    const committed = positiveInteger(row?.["sequence"]);
    const reserved = positiveInteger(row?.["reserved_sequence"]);
    if (assigned <= committed) return false;
    const stored = storedModelSelectionTarget(target);
    const previous =
      typeof row?.["target"] === "string"
        ? parseJson(row["target"], (value) => TargetSchema.safeParse(value))
        : null;
    const changed = !sameModelSelectionTarget(previous, stored);
    this.#db
      .prepare(
        `INSERT INTO model_selection_memory (id, target, sequence, reserved_sequence, updated_at)
         VALUES (1, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET target = excluded.target, sequence = excluded.sequence,
           reserved_sequence = excluded.reserved_sequence, updated_at = excluded.updated_at`,
      )
      .run(JSON.stringify(stored), assigned, Math.max(reserved, assigned), Date.now());
    return changed;
  }

  queue(sessionId: string): ChatQueuedMessage[] {
    const rows = this.#db
      .prepare(
        `SELECT id, text, selection, switch_target, attachment_ids, context_json, status, created_at, revision
         FROM chat_queue
         WHERE session_id = ?
         ORDER BY COALESCE(position, rowid) ASC, rowid ASC`,
      )
      .all(sessionId);
    return rows.flatMap((row): ChatQueuedMessage[] => {
      const id = typeof row["id"] === "string" ? row["id"] : undefined;
      const text = typeof row["text"] === "string" ? row["text"] : undefined;
      const stored = QUEUE_STATUSES.find((each) => each === row["status"]) ?? "undelivered";
      if (id === undefined || text === undefined) return [];
      const selection =
        typeof row["selection"] === "string"
          ? parseJson(row["selection"], (value) => TurnChoiceSchema.safeParse(value))
          : null;
      const switchTarget =
        typeof row["switch_target"] === "string"
          ? parseJson(row["switch_target"], (value) => SwitchTargetSchema.safeParse(value))
          : null;
      const attachmentIds = parseAttachmentIds(row["attachment_ids"]);
      const reviewComments = parseReviewComments(row["context_json"]);
      const rawRevision = Number(row["revision"]);
      const revision = Number.isInteger(rawRevision) && rawRevision > 0 ? rawRevision : 1;
      // An unreadable row is still a message the user wrote: keep its text visible rather than
      // dropping it. Its captured choice is not a choice any more, so a runnable row becomes one
      // the server will never send by itself instead of letting the turn run on the current model.
      const unreadable =
        (selection === null && typeof row["selection"] === "string") ||
        (switchTarget === null && typeof row["switch_target"] === "string");
      const status = unreadable && stored === "queued" ? "undelivered" : stored;
      const rawCreatedAt = row["created_at"];
      const createdAt = Number(rawCreatedAt);
      const acceptedAt =
        rawCreatedAt === null ||
        rawCreatedAt === undefined ||
        rawCreatedAt === -1 ||
        !Number.isFinite(createdAt)
          ? Date.now()
          : createdAt;
      return [
        {
          id,
          text,
          acceptedAt,
          ...(attachmentIds === undefined ? {} : { attachmentIds }),
          ...(reviewComments === undefined ? {} : { reviewComments }),
          revision,
          selection,
          ...(switchTarget !== null ? { switchTarget } : {}),
          status,
        },
      ];
    });
  }

  enqueue(sessionId: string, message: ChatQueuedMessage): void {
    this.#db
      .prepare(
        `INSERT INTO chat_queue (id, session_id, text, selection, switch_target, attachment_ids, context_json, status, created_at, position, revision)
         VALUES (
           ?, ?, ?, ?, ?, ?, ?, ?, ?,
           (SELECT COALESCE(MAX(COALESCE(position, rowid)), 0) + 1 FROM chat_queue WHERE session_id = ?),
           ?
         )`,
      )
      .run(
        message.id,
        sessionId,
        message.text,
        message.selection === null ? null : JSON.stringify(message.selection),
        message.switchTarget === undefined ? null : JSON.stringify(message.switchTarget),
        message.attachmentIds === undefined ? null : JSON.stringify(message.attachmentIds),
        message.reviewComments === undefined || message.reviewComments.length === 0
          ? null
          : JSON.stringify(message.reviewComments),
        message.status,
        message.acceptedAt ?? Date.now(),
        sessionId,
        message.revision ?? 1,
      );
  }

  /**
   * A row before every queued one. `position` is the queue's order, so a first prompt gets a
   * position below the minimum; ids remain unique and a later `enqueue` still lands after it.
   */
  enqueueFirst(sessionId: string, message: ChatQueuedMessage): void {
    this.#db
      .prepare(
        `INSERT INTO chat_queue (id, session_id, text, selection, switch_target, attachment_ids, context_json, status, created_at, position, revision)
         VALUES (
           ?, ?, ?, ?, ?, ?, ?, ?, ?,
           (SELECT COALESCE(MIN(COALESCE(position, rowid)), 1) - 1 FROM chat_queue WHERE session_id = ?),
           ?
         )`,
      )
      .run(
        message.id,
        sessionId,
        message.text,
        message.selection === null ? null : JSON.stringify(message.selection),
        message.switchTarget === undefined ? null : JSON.stringify(message.switchTarget),
        message.attachmentIds === undefined ? null : JSON.stringify(message.attachmentIds),
        message.reviewComments === undefined || message.reviewComments.length === 0
          ? null
          : JSON.stringify(message.reviewComments),
        message.status,
        message.acceptedAt ?? Date.now(),
        sessionId,
        message.revision ?? 1,
      );
  }

  setQueueStatus(sessionId: string, id: string, status: ChatQueueStatus): void {
    this.#db
      .prepare("UPDATE chat_queue SET status = ? WHERE id = ? AND session_id = ?")
      .run(status, id, sessionId);
  }

  updateQueued(
    sessionId: string,
    id: string,
    patch: {
      text: string;
      attachmentIds?: readonly string[];
      reviewComments?: readonly ReviewCommentRecord[];
    },
  ): ChatQueuedMessage | null {
    const sets = ["text = ?", "revision = revision + 1"];
    const params: Array<string | null> = [patch.text];
    if (patch.attachmentIds !== undefined) {
      sets.push("attachment_ids = ?");
      params.push(patch.attachmentIds.length === 0 ? null : JSON.stringify(patch.attachmentIds));
    }
    if (patch.reviewComments !== undefined) {
      sets.push("context_json = ?");
      params.push(patch.reviewComments.length === 0 ? null : JSON.stringify(patch.reviewComments));
    }
    params.push(id, sessionId);
    const result = this.#db
      .prepare(`UPDATE chat_queue SET ${sets.join(", ")} WHERE id = ? AND session_id = ?`)
      .run(...params);
    if (result.changes === 0) return null;
    return this.queue(sessionId).find((entry) => entry.id === id) ?? null;
  }

  moveQueuedFirst(sessionId: string, id: string): boolean {
    const result = this.#db
      .prepare(
        `UPDATE chat_queue
         SET position = (SELECT COALESCE(MIN(COALESCE(position, rowid)), 1) - 1 FROM chat_queue WHERE session_id = ?)
         WHERE id = ? AND session_id = ?`,
      )
      .run(sessionId, id, sessionId);
    return result.changes > 0;
  }

  removeQueued(sessionId: string, id: string): void {
    this.#db.prepare("DELETE FROM chat_queue WHERE id = ? AND session_id = ?").run(id, sessionId);
  }
}

/**
 * A stored value that no longer parses is treated as absent. It came from this build, so this is
 * defensive: refusing to start a chat over one row would trade a missing choice for no chat.
 */
function parseJson<T>(
  text: string,
  parse: (value: unknown) => { success: true; data: T } | { success: false },
): T | null {
  try {
    const result = parse(JSON.parse(text));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

function positiveInteger(value: unknown): number {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
}

function parseAttachmentIds(value: unknown): string[] | undefined {
  if (typeof value !== "string") return undefined;
  const parsed = parseJson(value, (json) => {
    if (!Array.isArray(json) || !json.every((id) => typeof id === "string" && id.length > 0)) {
      return { success: false };
    }
    return { success: true as const, data: json };
  });
  return parsed === null ? undefined : parsed;
}

function parseReviewComments(value: unknown): ReviewCommentRecord[] | undefined {
  if (typeof value !== "string") return undefined;
  const parsed = parseJson(value, (json) => ReviewCommentsList.safeParse(json));
  return parsed === null || parsed.length === 0 ? undefined : parsed;
}
