import { SERVER_SCOPED_KEYS, terminalChatRecoveryKey } from "../../common/storage-keys.ts";

const STORAGE_KEY = SERVER_SCOPED_KEYS.terminalChatRecovery;
const ENTRY_PREFIX = SERVER_SCOPED_KEYS.terminalChatRecoveryPrefix;
const DELETED = '{"deleted":true}';
const MAX_ATTEMPTS = 50;
/** Saved drafts are one per `(session, binding)`; this bounds how many bindings keep a copy. */
export const MAX_DRAFTS_PER_SESSION = 10;
export interface TerminalAttempt {
  id: string;
  sessionId: string;
  binding: string;
  text: string;
  state: "pending" | "uncertain" | "refused";
  note: string;
  createdAt: number;
}

export interface RecoveredTerminalDraft {
  id: string;
  sessionId: string;
  binding: string;
  text: string;
  createdAt: number;
}

export type TerminalRecoveryEntry =
  | ({ kind: "attempt" } & TerminalAttempt)
  | ({ kind: "draft" } & RecoveredTerminalDraft);

export interface TerminalRecoveryStore {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => readonly TerminalRecoveryEntry[];
  storageFailed: () => boolean;
  refresh(): void;
  addAttempt(attempt: Omit<TerminalAttempt, "createdAt">): "stored" | "full" | "storage-failed";
  updateAttempt(id: string, patch: Partial<Pick<TerminalAttempt, "state" | "note">>): void;
  remove(id: string): boolean;
  restore(entry: TerminalRecoveryEntry): void;
  addDraft(sessionId: string, binding: string, text: string): void;
  retireDrafts(
    sessionId: string,
    keepBinding: string | undefined,
    storagePrefix: string,
  ): readonly string[];
}

/**
 * Device-local copies of terminal chat text that the current composer no longer shows. A draft
 * keyed by an old binding and an attempt that outlived its view are both recovery state: they are
 * never put back into the composer automatically, only copied or discarded.
 */
export function createTerminalRecoveryStore(storage: Storage | undefined): TerminalRecoveryStore {
  let entries: readonly TerminalRecoveryEntry[] = [];
  let failed = false;
  const volatile = new Map<string, TerminalRecoveryEntry>();
  const ownedPending = new Set<string>();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const refresh = () => {
    const saved = read(storage);
    if (saved.readable)
      for (const id of ownedPending)
        if (
          !saved.entries.some(
            (entry) => entry.id === id && entry.kind === "attempt" && entry.state === "pending",
          )
        )
          ownedPending.delete(id);
    const next = new Map(
      saved.entries.map((entry) => [
        entry.id,
        entry.kind === "attempt" && entry.state === "pending" && !ownedPending.has(entry.id)
          ? { ...entry, state: "uncertain" as const }
          : entry,
      ]),
    );
    for (const [id, entry] of volatile) next.set(id, entry);
    const updated = [...next.values()].toSorted((a, b) => a.createdAt - b.createdAt);
    const nextFailed = !saved.readable || volatile.size > 0;
    const entriesChanged = JSON.stringify(entries) !== JSON.stringify(updated);
    const changed = entriesChanged || failed !== nextFailed;
    if (entriesChanged) entries = updated;
    failed = nextFailed;
    if (changed) notify();
  };
  const save = (entry: TerminalRecoveryEntry): boolean => {
    try {
      if (storage === undefined) throw new Error("storage unavailable");
      const key = entryKey(entry.id);
      const value = JSON.stringify(entry);
      storage.setItem(key, value);
      if (storage.getItem(key) !== value) throw new Error("storage verification failed");
      volatile.delete(entry.id);
      refresh();
      return !failed;
    } catch {
      failed = true;
      notify();
      return false;
    }
  };
  const draftFor = (sessionId: string, binding: string) =>
    entries.find(
      (entry) =>
        entry.kind === "draft" && entry.sessionId === sessionId && entry.binding === binding,
    );
  const draftCount = (sessionId: string) =>
    entries.filter((entry) => entry.kind === "draft" && entry.sessionId === sessionId).length;
  refresh();
  if (storage !== undefined && typeof window !== "undefined" && storage === window.localStorage) {
    window.addEventListener("storage", (event) => {
      if (
        event.storageArea === storage &&
        (event.key === null || event.key.startsWith(ENTRY_PREFIX) || event.key === STORAGE_KEY)
      )
        refresh();
    });
    window.addEventListener("focus", refresh);
  }
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => entries,
    storageFailed: () => failed,
    refresh,
    addAttempt: (attempt) => {
      refresh();
      if (failed) return "storage-failed";
      if (entries.filter((entry) => entry.kind === "attempt").length >= MAX_ATTEMPTS) return "full";
      if (attempt.state === "pending") ownedPending.add(attempt.id);
      if (save({ kind: "attempt", ...attempt, createdAt: Date.now() })) return "stored";
      ownedPending.delete(attempt.id);
      refresh();
      return "storage-failed";
    },
    updateAttempt: (id, patch) => {
      try {
        const existing = readEntry(storage?.getItem(entryKey(id)) ?? null);
        if (existing?.kind !== "attempt") {
          refresh();
          return;
        }
        if (patch.state !== undefined && patch.state !== "pending") ownedPending.delete(id);
        const updated = { ...existing, ...patch };
        if (!save(updated)) {
          volatile.set(id, updated);
          refresh();
        }
      } catch {
        failed = true;
        notify();
      }
    },
    remove: (id) => {
      try {
        if (storage === undefined) throw new Error("storage unavailable");
        const key = entryKey(id);
        // A row another tab already removed is still in this tab's snapshot; discarding it is not
        // a failure, and undo must be able to bring it back.
        if (
          storage.getItem(key) === null &&
          !volatile.has(id) &&
          !entries.some((entry) => entry.id === id)
        ) {
          refresh();
          return false;
        }
        if (storage.getItem(STORAGE_KEY) === null) {
          // With no legacy array left to import, the missing key is itself the durable discard;
          // a tombstone here would only leak storage on every later send.
          storage.removeItem(key);
        } else {
          // Tombstones prevent an interrupted v1 migration from re-importing an explicit discard.
          storage.setItem(key, DELETED);
        }
        ownedPending.delete(id);
        volatile.delete(id);
        refresh();
        return true;
      } catch {
        failed = true;
        notify();
        return false;
      }
    },
    restore: (entry) => {
      refresh();
      if (!entries.some((existing) => existing.id === entry.id)) {
        const restored =
          entry.kind === "attempt" && entry.state === "pending"
            ? { ...entry, state: "uncertain" as const }
            : entry;
        if (!save(restored)) {
          volatile.set(restored.id, restored);
          refresh();
        }
      }
    },
    addDraft: (sessionId, binding, text) => {
      if (text === "") return;
      refresh();
      const existing = draftFor(sessionId, binding);
      if (existing?.text === text) return;
      // A binding keeps one saved copy, so an update replaces it instead of appending. A new
      // binding beyond the cap is refused: no saved text is deleted to make room.
      if (existing === undefined && draftCount(sessionId) >= MAX_DRAFTS_PER_SESSION) return;
      const entry: TerminalRecoveryEntry = {
        kind: "draft",
        id: existing?.id ?? `draft:${crypto.randomUUID()}`,
        sessionId,
        binding,
        text,
        createdAt: Date.now(),
      };
      if (!save(entry)) {
        volatile.set(entry.id, entry);
        entries = [...entries.filter((other) => other.id !== entry.id), entry];
        failed = true;
        notify();
      }
    },
    retireDrafts: (sessionId, keepBinding, storagePrefix) => {
      if (storage === undefined) return [];
      const prefix = `${storagePrefix}terminal:${sessionId}:`;
      const retired: string[] = [];
      try {
        refresh();
        for (const key of Object.keys(storage)) {
          if (!key.startsWith(prefix)) continue;
          const binding = key.slice(prefix.length);
          if (binding === keepBinding) continue;
          const text = storage.getItem(key) ?? "";
          if (text !== "") {
            const existing = draftFor(sessionId, binding);
            if (existing?.text !== text) {
              // Refusing leaves the live draft key below in place, which is this binding's copy.
              if (existing === undefined && draftCount(sessionId) >= MAX_DRAFTS_PER_SESSION)
                continue;
              const entry: TerminalRecoveryEntry = {
                kind: "draft",
                id: existing?.id ?? `draft:${crypto.randomUUID()}`,
                sessionId,
                binding,
                text,
                createdAt: Date.now(),
              };
              if (!save(entry)) continue;
            }
          }
          if (storage.getItem(key) !== text) continue;
          storage.removeItem(key);
          retired.push(binding);
        }
      } catch {
        failed = true;
        notify();
        return retired;
      }
      return retired;
    },
  };
}

function read(storage: Storage | undefined): {
  entries: readonly TerminalRecoveryEntry[];
  readable: boolean;
} {
  if (storage === undefined) return { entries: [], readable: false };
  try {
    const legacy = storage.getItem(STORAGE_KEY);
    let value: TerminalRecoveryEntry[] = [];
    let readable = true;
    try {
      const parsed: unknown = JSON.parse(legacy ?? "[]");
      if (!Array.isArray(parsed) || !parsed.every(isEntry)) readable = false;
      else value = parsed;
    } catch {
      readable = false;
    }
    for (const entry of value) {
      const key = entryKey(entry.id);
      const current = storage.getItem(key);
      if (current !== null) {
        if (current !== DELETED && readEntry(current)?.id !== entry.id) readable = false;
        continue;
      }
      try {
        const encoded = JSON.stringify(entry);
        storage.setItem(key, encoded);
        if (storage.getItem(key) !== encoded) readable = false;
      } catch {
        readable = false;
      }
    }
    if (legacy !== null && readable && storage.getItem(STORAGE_KEY) === legacy)
      storage.removeItem(STORAGE_KEY);
    const result = new Map<string, TerminalRecoveryEntry>();
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index);
      if (key === null || !key.startsWith(ENTRY_PREFIX)) continue;
      const raw = storage.getItem(key);
      if (raw === DELETED) continue;
      const entry = readEntry(raw);
      if (entry === undefined || entryKey(entry.id) !== key) {
        readable = false;
        continue;
      }
      result.set(entry.id, entry);
    }
    for (const entry of value) {
      const current = storage.getItem(entryKey(entry.id));
      if (current === null || (current !== DELETED && readEntry(current) === undefined))
        result.set(entry.id, entry);
    }
    sweepTombstones(storage);
    return { entries: [...result.values()], readable };
  } catch {
    return { entries: [], readable: false };
  }
}

/**
 * A tombstone only keeps a discard from being re-imported by the legacy array. Once that key is
 * gone it is dead weight, so a refresh reclaims it; a failed removal costs space, not correctness.
 */
function sweepTombstones(storage: Storage): void {
  if (storage.getItem(STORAGE_KEY) !== null) return;
  try {
    const stale: string[] = [];
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index);
      if (key !== null && key.startsWith(ENTRY_PREFIX) && storage.getItem(key) === DELETED)
        stale.push(key);
    }
    for (const key of stale) storage.removeItem(key);
  } catch {
    // Keep the entries read this pass; a later refresh retries.
  }
}

function entryKey(id: string): string {
  return terminalChatRecoveryKey(id);
}

function readEntry(raw: string | null): TerminalRecoveryEntry | undefined {
  if (raw === null) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (!isEntry(value)) return undefined;
    return value;
  } catch {
    return undefined;
  }
}

function isEntry(value: unknown): value is TerminalRecoveryEntry {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  if (
    typeof entry["id"] !== "string" ||
    typeof entry["sessionId"] !== "string" ||
    typeof entry["binding"] !== "string" ||
    typeof entry["text"] !== "string" ||
    typeof entry["createdAt"] !== "number"
  )
    return false;
  if (entry["kind"] === "draft") return true;
  return (
    entry["kind"] === "attempt" &&
    (entry["state"] === "pending" ||
      entry["state"] === "uncertain" ||
      entry["state"] === "refused") &&
    typeof entry["note"] === "string"
  );
}

/** The browser store; a test or a page without localStorage still gets the in-memory behavior. */
function browserStorage(): Storage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

export const terminalRecovery = createTerminalRecoveryStore(browserStorage());
