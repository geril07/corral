import { readyAttachment, type PendingAttachment } from "./chat-attachments.tsx";
import { orderReviewCommentsForSend, reviewCommentsStore } from "./review-comments-store.ts";
import { rewriteAttachmentContextIdsForSend } from "./use-inline-attachments.tsx";
import type { ChatQueuedMessage } from "@corral/protocol/chat";
import type { ReviewCommentRecord } from "@corral/protocol/composer-context";
import type { ChatEditQueuedOutput } from "@corral/protocol/rpc";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { toast } from "../../common/ui/index.ts";
import type { useComposerState } from "./chat-composer.tsx";

/** A queued edit's save: the row it names, its new text, files and the revision it read. */
export interface QueuedEditInput {
  id: string;
  text: string;
  attachmentIds?: string[] | undefined;
  reviewComments?: ReviewCommentRecord[] | undefined;
  expectedRevision?: number | undefined;
}

export type QueuedEdit = (input: QueuedEditInput) => Promise<ChatEditQueuedOutput>;

interface StashedDraft {
  readonly draft: string;
  readonly attachments: readonly PendingAttachment[];
  readonly reviewComments: readonly ReviewCommentRecord[];
}

interface EditingQueued {
  readonly id: string;
  readonly revision: number | undefined;
  /** The row's text, files and review comments when the edit opened, to tell an untouched edit from a changed one. */
  readonly originalText: string;
  readonly originalAttachmentIds: readonly string[];
  readonly originalReviewComments: readonly ReviewCommentRecord[];
  /** The ordinary draft, files and review comments the edit displaced; restored when the edit closes. */
  readonly stash: StashedDraft;
}

function sameReviewComments(
  a: readonly ReviewCommentRecord[],
  b: readonly ReviewCommentRecord[],
): boolean {
  if (a.length !== b.length) return false;
  return a.every((entry, index) => JSON.stringify(entry) === JSON.stringify(b[index]));
}

/**
 * T3's `useQueuedRunEdit`: a queued row opens in the composer with its own text and files, apart
 * from the ordinary draft. Saving replaces the row in place; cancelling returns the ordinary draft
 * untouched. An edit never sends anything on its own — not on save, and not when the row leaves
 * the queue while it is open.
 */
export function useQueuedEdit({
  sessionId,
  entries,
  draft,
  setDraft,
  composer,
  focusComposer,
  editQueued,
}: {
  sessionId: string;
  entries: readonly ChatQueuedMessage[];
  draft: string;
  setDraft: Dispatch<SetStateAction<string>>;
  composer: ReturnType<typeof useComposerState>;
  focusComposer: () => void;
  editQueued: QueuedEdit | undefined;
}) {
  const [editing, setEditing] = useState<EditingQueued | null>(null);
  const [saving, setSaving] = useState(false);
  /** The edit's callbacks stay one identity across the composer's keystrokes; these carry the rest. */
  const current = useRef({ sessionId, entries, draft, composer, editQueued });
  current.current = { sessionId, entries, draft, composer, editQueued };
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const savingRef = useRef(false);
  const focusRef = useRef(focusComposer);
  focusRef.current = focusComposer;
  const setDraftRef = useRef(setDraft);
  setDraftRef.current = setDraft;

  const restore = (stash: StashedDraft) => {
    setDraftRef.current(stash.draft);
    current.current.composer.replacePendingAttachments([...stash.attachments]);
    reviewCommentsStore.setAll(current.current.sessionId, stash.reviewComments);
  };
  const focusSoon = () => requestAnimationFrame(() => focusRef.current());
  const close = (stash: StashedDraft) => {
    current.current.composer.releasePendingAttachments(
      current.current.composer.takePendingAttachments(),
    );
    restore(stash);
    current.current.composer.setSteerChoice(null);
    setEditing(null);
    focusSoon();
  };

  /**
   * The row left the queue while it was being edited — it was dispatched from here or another
   * client. The edit must not become a new send: the typed version is kept only when it can stay
   * in the composer without displacing the ordinary draft.
   */
  const recover = (edit: EditingQueued) => {
    const { sessionId: liveSessionId, composer: live, draft: currentDraft } = current.current;
    const attachmentIds = live.pendingAttachments.map((attachment) => attachment.attachment?.id);
    const currentReviewComments = reviewCommentsStore.get(liveSessionId);
    const untouched =
      currentDraft === edit.originalText &&
      attachmentIds.length === edit.originalAttachmentIds.length &&
      attachmentIds.every((id, index) => id === edit.originalAttachmentIds[index]) &&
      sameReviewComments(currentReviewComments, edit.originalReviewComments);
    const stashEmpty =
      edit.stash.draft.trim() === "" &&
      edit.stash.attachments.length === 0 &&
      edit.stash.reviewComments.length === 0;
    if (untouched) {
      close(edit.stash);
      return;
    }
    if (stashEmpty) {
      // The composer already holds the edited text and files; closing leaves them where they are.
      setEditing(null);
      live.setSteerChoice(null);
      toast.add({
        title: "Queued message is no longer queued",
        description: "Your unsaved edit was kept in the composer.",
      });
      return;
    }
    close(edit.stash);
    toast.add({
      title: "Queued message is no longer queued",
      description: "Your unsaved edit was discarded.",
      type: "error",
    });
  };

  const beginEdit = useCallback((entry: ChatQueuedMessage) => {
    if (entry.status !== "queued" || entry.id === editingRef.current?.id) return;
    const { sessionId: liveSessionId, composer: live, draft: currentDraft } = current.current;
    if (live.uploading || live.submission.pending || savingRef.current) {
      live.report("edit queued message", "Wait for the current operation to finish.");
      return;
    }
    const previous = editingRef.current;
    const stash = previous?.stash ?? {
      draft: currentDraft,
      attachments: live.takePendingAttachments(),
      reviewComments: [...reviewCommentsStore.get(liveSessionId)],
    };
    if (previous !== null) live.releasePendingAttachments(live.pendingAttachments);
    live.replacePendingAttachments((entry.attachments ?? []).map(readyAttachment));
    const entryReviewComments = entry.reviewComments ?? [];
    reviewCommentsStore.setAll(liveSessionId, entryReviewComments);
    live.setSteerChoice(null);
    setDraftRef.current(entry.text);
    const next: EditingQueued = {
      id: entry.id,
      revision: entry.revision,
      originalText: entry.text,
      originalAttachmentIds: (entry.attachments ?? []).map((attachment) => attachment.id),
      originalReviewComments: [...entryReviewComments],
      stash,
    };
    setEditing(next);
    editingRef.current = next;
    focusSoon();
  }, []);

  const cancelEdit = useCallback(() => {
    const open = editingRef.current;
    if (open === null) return;
    editingRef.current = null;
    close(open.stash);
  }, []);

  const saveEdit = useCallback(async () => {
    const open = editingRef.current;
    const {
      sessionId: liveSessionId,
      composer: live,
      draft: currentDraft,
      editQueued: save,
    } = current.current;
    if (open === null || savingRef.current || save === undefined) return;
    if (live.attachmentIssue || !live.connected) return;
    const attachmentIds = live.pendingAttachments.flatMap((entry) =>
      entry.attachment ? [entry.attachment.id] : [],
    );
    const orderedReviewComments = orderReviewCommentsForSend(
      currentDraft,
      reviewCommentsStore.get(liveSessionId),
    );
    if (
      currentDraft.trim() === "" &&
      attachmentIds.length === 0 &&
      orderedReviewComments.length === 0
    ) {
      return;
    }
    savingRef.current = true;
    setSaving(true);
    try {
      const includeReviewComments =
        orderedReviewComments.length > 0 || open.originalReviewComments.length > 0;
      const result = await save({
        id: open.id,
        text: rewriteAttachmentContextIdsForSend(currentDraft, live.pendingAttachments),
        ...(attachmentIds.length === 0 ? {} : { attachmentIds }),
        ...(includeReviewComments ? { reviewComments: orderedReviewComments } : {}),
        ...(open.revision === undefined ? {} : { expectedRevision: open.revision }),
      });
      if (result.status === "updated") {
        editingRef.current = null;
        close(open.stash);
        return;
      }
      if (result.reason === "stale-revision") {
        // The row is still queued: keep the edit open on the revision the server now holds so the
        // next save is not refused for the same reason.
        const revision = current.current.entries.find((entry) => entry.id === open.id)?.revision;
        setEditing((value) =>
          value === null || value.id !== open.id ? value : { ...value, revision },
        );
        live.report(
          "save the edited queued message.",
          "The queued message changed. Review it and save again.",
          `queue-edit:${open.id}`,
        );
        return;
      }
      editingRef.current = null;
      recover(open);
    } catch (error) {
      live.report("save the edited queued message.", error, `queue-edit:${open.id}`);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, []);

  // The row can be dispatched by another client, or by this one before the edit was opened.
  useEffect(() => {
    if (editing === null || savingRef.current) return;
    if (entries.some((entry) => entry.id === editing.id)) return;
    editingRef.current = null;
    recover(editing);
  }, [entries, editing]);

  // Escape closes the edit, unless a popup that owns Escape is open in front of it.
  useEffect(() => {
    if (editing === null) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      if (document.querySelector('[role="dialog"], [role="menu"], [role="listbox"]') !== null) {
        return;
      }
      event.preventDefault();
      cancelEdit();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [cancelEdit, editing]);

  return {
    editingId: editing?.id ?? null,
    beginEdit,
    saveEdit,
    cancelEdit,
    saving,
  };
}
