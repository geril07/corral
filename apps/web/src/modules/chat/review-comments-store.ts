import {
  MAX_REVIEW_COMMENTS_PER_MESSAGE,
  ReviewCommentsList,
  collectComposerContextReferences,
  formatComposerContextReference,
  formatReviewCommentChipLabel,
  removeInlineContextReferencesByIds,
  type ReviewCommentRecord,
} from "@corral/protocol/composer-context";
import { useSyncExternalStore } from "react";
import { chatReviewCommentsKey, SERVER_SCOPED_KEYS } from "../../common/storage-keys.ts";

const EMPTY_COMMENTS: readonly ReviewCommentRecord[] = [];

type Listener = () => void;
type RemoveListener = (sessionId: string, removedIds: ReadonlySet<string>) => void;

function readStored(sessionId: string): ReviewCommentRecord[] {
  try {
    const raw = window.localStorage.getItem(chatReviewCommentsKey(sessionId));
    if (raw === null || raw === "") return [];
    const parsed = ReviewCommentsList.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

function writeStored(sessionId: string, records: readonly ReviewCommentRecord[]): void {
  try {
    if (records.length === 0) {
      window.localStorage.removeItem(chatReviewCommentsKey(sessionId));
    } else {
      window.localStorage.setItem(chatReviewCommentsKey(sessionId), JSON.stringify(records));
    }
  } catch {
    // Device-local storage may be unavailable or full; keep in-memory state intact.
  }
}

function revisionKey(sessionId: string, id: string): string {
  return `${sessionId}\u0000${id}`;
}

/**
 * Per-session review-comment draft store backed by server-scoped `localStorage`.
 * Tracks per-comment monotonic revisions so sending clears only the exact revisions included in
 * that send (concurrent edits or newly added comments survive).
 */
class ReviewCommentsStore {
  readonly #cache = new Map<string, readonly ReviewCommentRecord[]>();
  readonly #revisions = new Map<string, number>();
  readonly #listeners = new Map<string, Set<Listener>>();
  readonly #removeListeners = new Set<RemoveListener>();
  #storageBound = false;

  #ensureStorageListener(): void {
    if (this.#storageBound || typeof window === "undefined") return;
    this.#storageBound = true;
    window.addEventListener("storage", (event) => {
      if (event.storageArea !== window.localStorage) return;
      if (event.key === null) {
        for (const sessionId of this.#cache.keys()) {
          this.#reloadFromStorage(sessionId);
        }
      } else if (event.key.startsWith(SERVER_SCOPED_KEYS.chatReviewCommentsPrefix)) {
        const sessionId = event.key.slice(SERVER_SCOPED_KEYS.chatReviewCommentsPrefix.length);
        if (this.#cache.has(sessionId) || this.#listeners.has(sessionId)) {
          this.#reloadFromStorage(sessionId);
        }
      }
    });
  }

  #reloadFromStorage(sessionId: string): void {
    const next = readStored(sessionId);
    this.#cache.set(sessionId, next);
    this.#emit(sessionId);
  }

  #bumpRevision(sessionId: string, id: string): number {
    const key = revisionKey(sessionId, id);
    const next = (this.#revisions.get(key) ?? 0) + 1;
    this.#revisions.set(key, next);
    return next;
  }

  #set(sessionId: string, records: readonly ReviewCommentRecord[]): void {
    const bounded =
      records.length > MAX_REVIEW_COMMENTS_PER_MESSAGE
        ? records.slice(0, MAX_REVIEW_COMMENTS_PER_MESSAGE)
        : records;
    const frozen = bounded.length === 0 ? EMPTY_COMMENTS : [...bounded];
    this.#cache.set(sessionId, frozen);
    writeStored(sessionId, frozen);
    this.#emit(sessionId);
  }

  #emit(sessionId: string): void {
    const set = this.#listeners.get(sessionId);
    if (set === undefined) return;
    for (const listener of set) listener();
  }

  #emitRemoved(sessionId: string, ids: ReadonlySet<string>): void {
    if (ids.size === 0) return;
    for (const listener of this.#removeListeners) listener(sessionId, ids);
  }

  get(sessionId: string): readonly ReviewCommentRecord[] {
    this.#ensureStorageListener();
    let cached = this.#cache.get(sessionId);
    if (cached === undefined) {
      const stored = readStored(sessionId);
      cached = stored.length === 0 ? EMPTY_COMMENTS : stored;
      this.#cache.set(sessionId, cached);
    }
    return cached;
  }

  getRevisions(sessionId: string, ids: readonly string[]): Map<string, number> {
    const map = new Map<string, number>();
    for (const id of ids) {
      map.set(id, this.#revisions.get(revisionKey(sessionId, id)) ?? 0);
    }
    return map;
  }

  add(sessionId: string, record: ReviewCommentRecord): void {
    const current = this.get(sessionId);
    const exists = current.some((entry) => entry.id === record.id);
    const next = exists
      ? current.map((entry) => (entry.id === record.id ? record : entry))
      : [...current, record];
    this.#bumpRevision(sessionId, record.id);
    this.#set(sessionId, next);
  }

  addMany(sessionId: string, records: readonly ReviewCommentRecord[]): void {
    if (records.length === 0) return;
    const current = this.get(sessionId);
    const byId = new Map(current.map((entry) => [entry.id, entry]));
    const next = [...current];
    for (const record of records) {
      this.#bumpRevision(sessionId, record.id);
      if (byId.has(record.id)) {
        const index = next.findIndex((entry) => entry.id === record.id);
        if (index >= 0) next[index] = record;
      } else {
        byId.set(record.id, record);
        next.push(record);
      }
    }
    this.#set(sessionId, next);
  }

  update(
    sessionId: string,
    id: string,
    updater: (current: ReviewCommentRecord) => ReviewCommentRecord,
  ): void {
    const current = this.get(sessionId);
    const index = current.findIndex((entry) => entry.id === id);
    if (index < 0) return;
    const updated = updater(current[index]!);
    this.#bumpRevision(sessionId, id);
    const next = current.map((entry, idx) => (idx === index ? updated : entry));
    this.#set(sessionId, next);
  }

  remove(sessionId: string, id: string, options: { silent?: boolean } = {}): void {
    const current = this.get(sessionId);
    if (!current.some((entry) => entry.id === id)) return;
    this.#bumpRevision(sessionId, id);
    const next = current.filter((entry) => entry.id !== id);
    this.#set(sessionId, next);
    if (!options.silent) this.#emitRemoved(sessionId, new Set([id]));
  }

  replaceForPath(sessionId: string, path: string, records: readonly ReviewCommentRecord[]): void {
    const current = this.get(sessionId);
    const retained = current.filter((entry) => entry.path !== path);
    const nextIds = new Set(records.map((entry) => entry.id));
    const removedIds = new Set<string>();
    for (const entry of current) {
      if (entry.path === path && !nextIds.has(entry.id)) {
        removedIds.add(entry.id);
        this.#bumpRevision(sessionId, entry.id);
      }
    }
    for (const entry of records) {
      this.#bumpRevision(sessionId, entry.id);
    }
    this.#set(sessionId, [...retained, ...records]);
    this.#emitRemoved(sessionId, removedIds);
  }

  /**
   * Clears the specified comment ids. When `expectedRevisions` is provided, any comment whose
   * revision changed since that snapshot (concurrent edit) is preserved.
   */
  clearIds(
    sessionId: string,
    ids: ReadonlySet<string>,
    expectedRevisions?: ReadonlyMap<string, number>,
    options: { silent?: boolean } = {},
  ): void {
    if (ids.size === 0) return;
    const current = this.get(sessionId);
    const cleared = new Set<string>();
    const next = current.filter((entry) => {
      if (!ids.has(entry.id)) return true;
      if (expectedRevisions !== undefined) {
        const expected = expectedRevisions.get(entry.id);
        const actual = this.#revisions.get(revisionKey(sessionId, entry.id)) ?? 0;
        if (expected !== undefined && actual !== expected) return true;
      }
      cleared.add(entry.id);
      return false;
    });
    if (cleared.size === 0) return;
    this.#set(sessionId, next);
    if (!options.silent) this.#emitRemoved(sessionId, cleared);
  }

  setAll(sessionId: string, records: readonly ReviewCommentRecord[]): void {
    for (const record of records) this.#bumpRevision(sessionId, record.id);
    this.#set(sessionId, records);
  }

  subscribe(sessionId: string, listener: Listener): () => void {
    this.#ensureStorageListener();
    let set = this.#listeners.get(sessionId);
    if (set === undefined) {
      set = new Set();
      this.#listeners.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      const current = this.#listeners.get(sessionId);
      if (current === undefined) return;
      current.delete(listener);
      if (current.size === 0) this.#listeners.delete(sessionId);
    };
  }

  /** Subscribes to explicit store removals so the session's composer draft strips its inline chips. */
  onRemove(listener: RemoveListener): () => void {
    this.#removeListeners.add(listener);
    return () => {
      this.#removeListeners.delete(listener);
    };
  }

  /** Test helper to reset in-memory cache between isolated browser test cases. */
  resetMemory(): void {
    this.#cache.clear();
    this.#revisions.clear();
  }
}

export const reviewCommentsStore = new ReviewCommentsStore();

export function useSessionReviewComments(
  sessionId: string | undefined,
): readonly ReviewCommentRecord[] {
  return useSyncExternalStore(
    (onStoreChange) =>
      sessionId === undefined
        ? () => undefined
        : reviewCommentsStore.subscribe(sessionId, onStoreChange),
    () => (sessionId === undefined ? EMPTY_COMMENTS : reviewCommentsStore.get(sessionId)),
    () => EMPTY_COMMENTS,
  );
}

/** Formats the canonical inline composer reference token for a review comment. */
export function formatReviewCommentReference(record: ReviewCommentRecord): string {
  return formatComposerContextReference({
    kind: "review-comment",
    contextId: record.id,
    label: formatReviewCommentChipLabel(record),
  });
}

/** Inserts a review-comment inline reference into `draft` at `caretOffset` (or the end). */
export function insertReviewCommentReference(
  draft: string,
  record: ReviewCommentRecord,
  caretOffset?: number,
): string {
  const token = formatReviewCommentReference(record);
  const pos =
    caretOffset === undefined
      ? draft.length
      : Math.max(0, Math.min(draft.length, Math.floor(caretOffset)));
  const before = draft.slice(0, pos);
  const after = draft.slice(pos);
  const needsLeadingSpace = before.length > 0 && !/[\s(]$/.test(before);
  const needsTrailingSpace = after.length > 0 && !/^[\s.,!?;:)]/.test(after);
  return `${before}${needsLeadingSpace ? " " : ""}${token}${needsTrailingSpace ? " " : ""}${after}`;
}

/** Strips inline `review-comment` references for `ids` from `draft`. */
export function removeReviewCommentReferences(draft: string, ids: ReadonlySet<string>): string {
  return removeInlineContextReferencesByIds(draft, ids);
}

/** Collects `review-comment` context IDs referenced in `text`, in order of first appearance. */
export function collectReviewCommentIdsInText(text: string): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const occ of collectComposerContextReferences(text)) {
    if (occ.kind !== "review-comment" || seen.has(occ.contextId)) continue;
    seen.add(occ.contextId);
    ids.push(occ.contextId);
  }
  return ids;
}

/**
 * Orders the session's review comments for dispatch: inline-referenced comments first in order of
 * appearance, followed by any remaining comments attached to the session.
 */
export function orderReviewCommentsForSend(
  text: string,
  comments: readonly ReviewCommentRecord[],
): ReviewCommentRecord[] {
  if (comments.length === 0) return [];
  const byId = new Map(comments.map((record) => [record.id, record]));
  const ordered: ReviewCommentRecord[] = [];
  const seen = new Set<string>();
  for (const id of collectReviewCommentIdsInText(text)) {
    const record = byId.get(id);
    if (record === undefined || seen.has(id)) continue;
    seen.add(id);
    ordered.push(record);
  }
  for (const record of comments) {
    if (seen.has(record.id)) continue;
    seen.add(record.id);
    ordered.push(record);
  }
  return ordered;
}
