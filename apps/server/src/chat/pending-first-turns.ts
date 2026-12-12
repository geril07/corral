import type { ChatPendingFirstTurn } from "@corral/protocol/chat";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { ChatPendingFirstTurn as ChatPendingFirstTurnSchema } from "@corral/protocol/chat";

/**
 * The first turn a structured chat launch definitely did not dispatch. It is not timeline data:
 * the agent never received it, so it must not appear as a sent message or in search.
 */
export interface PendingFirstTurnStore {
  get(sessionId: string): ChatPendingFirstTurn | null;
  set(sessionId: string, turn: ChatPendingFirstTurn): void;
  delete(sessionId: string): void;
}

function fromRow(row: Record<string, unknown>): ChatPendingFirstTurn {
  return ChatPendingFirstTurnSchema.parse({
    text: row["text"],
    attachmentIds: JSON.parse(z.string().parse(row["attachment_ids"])),
    target: JSON.parse(z.string().parse(row["target"])),
    error: row["error"],
    remembered: Number(row["remembered"]) === 1,
  });
}

export class SqlitePendingFirstTurnStore implements PendingFirstTurnStore {
  readonly #db: DatabaseSync;
  readonly #now: () => number;

  constructor(db: DatabaseSync, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  get(sessionId: string): ChatPendingFirstTurn | null {
    const row = this.#db
      .prepare(
        "SELECT text, attachment_ids, target, error, remembered FROM chat_pending_first_turns WHERE session_id = ?",
      )
      .get(sessionId);
    return row === undefined ? null : fromRow(row);
  }

  set(sessionId: string, turn: ChatPendingFirstTurn): void {
    this.#db
      .prepare(
        `INSERT INTO chat_pending_first_turns
           (session_id, text, attachment_ids, target, error, remembered, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           text = excluded.text,
           attachment_ids = excluded.attachment_ids,
           target = excluded.target,
           error = excluded.error,
           remembered = excluded.remembered,
           created_at = excluded.created_at`,
      )
      .run(
        sessionId,
        turn.text,
        JSON.stringify(turn.attachmentIds),
        JSON.stringify(turn.target),
        turn.error,
        turn.remembered === true ? 1 : 0,
        this.#now(),
      );
  }

  delete(sessionId: string): void {
    this.#db.prepare("DELETE FROM chat_pending_first_turns WHERE session_id = ?").run(sessionId);
  }
}

/** In-memory store for a bare harness or a transport without a database. */
export class MemoryPendingFirstTurnStore implements PendingFirstTurnStore {
  readonly #turns = new Map<string, ChatPendingFirstTurn>();

  get(sessionId: string): ChatPendingFirstTurn | null {
    return this.#turns.get(sessionId) ?? null;
  }

  set(sessionId: string, turn: ChatPendingFirstTurn): void {
    this.#turns.set(sessionId, turn);
  }

  delete(sessionId: string): void {
    this.#turns.delete(sessionId);
  }
}
