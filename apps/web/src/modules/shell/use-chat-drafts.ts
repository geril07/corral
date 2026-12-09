import { useCallback, useEffect, useRef, useState, type SetStateAction } from "react";
import { chatDraftKey, SERVER_SCOPED_KEYS } from "../../common/storage-keys.ts";
import { DRAFT_STORAGE_NOTICE, DRAFT_WRITE_DELAY } from "./use-task-drafts.ts";

function readDraft(sessionId: string): { value: string; readable: boolean } {
  try {
    return {
      value: window.localStorage.getItem(chatDraftKey(sessionId)) ?? "",
      readable: true,
    };
  } catch {
    return { value: "", readable: false };
  }
}

/** Device-local chat drafts; only edited sessions are written, and unload flushes pending edits. */
export function useChatDrafts() {
  const [drafts, setDrafts] = useState<ReadonlyMap<string, string>>(() => new Map());
  const draftsRef = useRef(drafts);
  const dirty = useRef(new Map<string, string>());
  const unreadable = useRef(new Set<string>());
  const revisions = useRef(new Map<string, number>());
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [storageFailed, setStorageFailed] = useState(false);

  const sync = useCallback((id: string) => {
    if (dirty.current.has(id)) return draftsRef.current.get(id) ?? "";
    const stored = readDraft(id);
    if (!stored.readable) {
      unreadable.current.add(id);
      setStorageFailed(true);
      return draftsRef.current.get(id) ?? "";
    }
    unreadable.current.delete(id);
    if (draftsRef.current.get(id) !== stored.value) {
      revisions.current.set(id, (revisions.current.get(id) ?? 0) + 1);
      const values = new Map(draftsRef.current);
      values.set(id, stored.value);
      draftsRef.current = values;
      setDrafts(values);
    }
    return stored.value;
  }, []);

  const write = useCallback(() => {
    if (timer.current !== undefined) clearTimeout(timer.current);
    timer.current = undefined;
    let failed = false;
    for (const [id, value] of dirty.current) {
      if (unreadable.current.has(id)) {
        failed = true;
        continue;
      }
      try {
        if (value === "") window.localStorage.removeItem(chatDraftKey(id));
        else window.localStorage.setItem(chatDraftKey(id), value);
        dirty.current.delete(id);
      } catch {
        failed = true;
      }
    }
    setStorageFailed(failed);
  }, []);

  const forget = useCallback((id: string) => {
    dirty.current.delete(id);
    unreadable.current.delete(id);
    if (!draftsRef.current.has(id)) return;
    const values = new Map(draftsRef.current);
    values.delete(id);
    draftsRef.current = values;
    setDrafts(values);
  }, []);

  const change = useCallback(
    (id: string, update: SetStateAction<string>) => {
      revisions.current.set(id, (revisions.current.get(id) ?? 0) + 1);
      let current = draftsRef.current.get(id);
      if (current === undefined) {
        const stored = readDraft(id);
        current = stored.value;
        if (!stored.readable) unreadable.current.add(id);
      }
      const next = typeof update === "function" ? update(current) : update;
      if (next === current) return;
      const values = new Map(draftsRef.current);
      values.set(id, next);
      draftsRef.current = values;
      setDrafts(values);
      dirty.current.set(id, next);
      if (timer.current !== undefined) clearTimeout(timer.current);
      timer.current = setTimeout(write, DRAFT_WRITE_DELAY);
    },
    [write],
  );

  useEffect(() => {
    const flush = () => {
      if (dirty.current.size > 0) write();
    };
    window.addEventListener("beforeunload", flush);
    window.addEventListener("pagehide", flush);
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea !== window.localStorage) return;
      if (event.key === null) {
        for (const id of draftsRef.current.keys()) sync(id);
      } else if (event.key.startsWith(SERVER_SCOPED_KEYS.chatDraftPrefix)) {
        sync(event.key.slice(SERVER_SCOPED_KEYS.chatDraftPrefix.length));
      }
    };
    const onFocus = () => {
      for (const id of draftsRef.current.keys()) sync(id);
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("beforeunload", flush);
      window.removeEventListener("pagehide", flush);
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("focus", onFocus);
      flush();
    };
  }, [sync, write]);

  return {
    storagePrefix: SERVER_SCOPED_KEYS.chatDraftPrefix,
    storageNotice: DRAFT_STORAGE_NOTICE,
    get: (id: string) => drafts.get(id) ?? readDraft(id).value,
    getCurrent: (id: string) => draftsRef.current.get(id) ?? readDraft(id).value,
    sync,
    revision: (id: string) => revisions.current.get(id) ?? 0,
    takeIfUnchanged: (id: string, submitted: string): number | undefined => {
      if (sync(id) !== submitted || unreadable.current.has(id)) return undefined;
      try {
        window.localStorage.removeItem(chatDraftKey(id));
      } catch {
        setStorageFailed(true);
        return undefined;
      }
      dirty.current.delete(id);
      const values = new Map(draftsRef.current);
      values.set(id, "");
      draftsRef.current = values;
      setDrafts(values);
      const revision = (revisions.current.get(id) ?? 0) + 1;
      revisions.current.set(id, revision);
      return revision;
    },
    restoreIfUnchanged: (id: string, revision: number, submitted: string): boolean => {
      if (
        sync(id) !== "" ||
        (revisions.current.get(id) ?? 0) !== revision ||
        unreadable.current.has(id)
      )
        return false;
      try {
        window.localStorage.setItem(chatDraftKey(id), submitted);
      } catch {
        setStorageFailed(true);
        return false;
      }
      change(id, submitted);
      dirty.current.delete(id);
      return true;
    },
    clearIfUnchanged: (id: string, revision: number) => {
      if ((revisions.current.get(id) ?? 0) === revision) change(id, "");
    },
    change,
    forget,
    flush: write,
    storageFailed,
  };
}
