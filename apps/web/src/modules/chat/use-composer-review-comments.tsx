import {
  formatReviewCommentChipLabel,
  formatReviewCommentsForClipboard,
  type ReviewCommentRecord,
} from "@corral/protocol/composer-context";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type Dispatch,
  type SetStateAction,
} from "react";
import {
  ReviewCommentDetails,
  type ContextChipInfo,
  type ContextChipPresentation,
  type PromptEditorChangeMeta,
} from "../../common/ui/index.ts";
import {
  collectReviewCommentIdsInText,
  orderReviewCommentsForSend,
  removeReviewCommentReferences,
  reviewCommentsStore,
  useSessionReviewComments,
} from "./review-comments-store.ts";

export interface PreparedReviewCommentsSend {
  readonly text: string;
  readonly reviewComments: ReviewCommentRecord[] | undefined;
  readonly clearSent: () => void;
}

export function prepareReviewCommentsPayload(
  sessionId: string,
  text: string,
  comments: readonly ReviewCommentRecord[],
  capabilityEnabled: boolean,
): PreparedReviewCommentsSend {
  if (comments.length === 0) {
    return { text, reviewComments: undefined, clearSent: () => undefined };
  }
  const ordered = orderReviewCommentsForSend(text, comments);
  const ids = ordered.map((record) => record.id);
  const revisions = reviewCommentsStore.getRevisions(sessionId, ids);
  const idSet = new Set(ids);
  const clearSent = () => {
    reviewCommentsStore.clearIds(sessionId, idSet, revisions, { silent: true });
  };
  if (capabilityEnabled) {
    return { text, reviewComments: ordered, clearSent };
  }
  const stripped = removeReviewCommentReferences(text, idSet);
  const markdown = formatReviewCommentsForClipboard(ordered);
  const combined =
    stripped.length === 0
      ? markdown
      : markdown.length === 0
        ? stripped
        : `${stripped}\n\n${markdown}`;
  return { text: combined, reviewComments: undefined, clearSent };
}

/**
 * Coordinates the session's `reviewCommentsStore` with `PromptEditor`: renders `review-comment`
 * chips with Base UI details popovers, syncs chip deletions/undo back to the store, and prepares
 * capability-gated send payloads with partial acknowledgement.
 */
export function useComposerReviewComments({
  sessionId,
  draft,
  setDraft,
  onOpenFile,
}: {
  sessionId: string;
  draft: string;
  setDraft: Dispatch<SetStateAction<string>>;
  onOpenFile?:
    | ((
        path: string,
        options?: { line?: number | undefined; endLine?: number | undefined },
      ) => void)
    | undefined;
}) {
  const comments = useSessionReviewComments(sessionId);
  const commentsRef = useRef(comments);
  const draftRef = useRef(draft);
  const retainedRef = useRef(new Map<string, ReviewCommentRecord>());

  useEffect(() => {
    retainedRef.current.clear();
  }, [sessionId]);

  useLayoutEffect(() => {
    commentsRef.current = comments;
    draftRef.current = draft;
  });

  const reconcileDraftChange = useCallback(
    (nextValue: string, meta?: PromptEditorChangeMeta) => {
      const previousIds = new Set(collectReviewCommentIdsInText(draftRef.current));
      const nextIds = new Set(collectReviewCommentIdsInText(nextValue));

      // Chip deleted in PromptEditor -> remove from store (retain for Undo).
      for (const id of previousIds) {
        if (nextIds.has(id)) continue;
        const existing = commentsRef.current.find((record) => record.id === id);
        if (existing !== undefined) {
          retainedRef.current.set(id, existing);
          reviewCommentsStore.remove(sessionId, id, { silent: true });
        }
      }

      // Chip restored via PromptEditor Undo -> re-add retained record.
      if (meta?.fromHistory) {
        const toRestore: ReviewCommentRecord[] = [];
        for (const id of nextIds) {
          if (previousIds.has(id)) continue;
          const retained = retainedRef.current.get(id);
          if (retained !== undefined) {
            retainedRef.current.delete(id);
            toRestore.push(retained);
          }
        }
        if (toRestore.length > 0) reviewCommentsStore.addMany(sessionId, toRestore);
      }
    },
    [sessionId],
  );

  const removeComment = useCallback(
    (id: string) => {
      retainedRef.current.delete(id);
      reviewCommentsStore.remove(sessionId, id, { silent: true });
      setDraft((current) => removeReviewCommentReferences(current, new Set([id])));
    },
    [sessionId, setDraft],
  );

  const renderContextChip = useCallback(
    (info: ContextChipInfo): ContextChipPresentation | undefined => {
      if (info.kind !== "review-comment") return undefined;
      const record = comments.find((entry) => entry.id === info.contextId);
      if (record === undefined) {
        return {
          state: "unresolved",
          tooltip: `${info.label} is no longer attached.`,
          accessibleLabel: `${info.label}, unresolved`,
        };
      }
      const isQuote = record.comment.trim() === "";
      const label = formatReviewCommentChipLabel(record);
      return {
        state: "default",
        icon: isQuote ? "quote" : "comment",
        label,
        accessibleLabel: `${isQuote ? "File excerpt" : "Review comment"}, ${label}`,
        popover: (close) => (
          <ReviewCommentDetails
            record={record}
            onOpenFile={
              onOpenFile === undefined
                ? undefined
                : (target) =>
                    onOpenFile(target.path, {
                      ...(target.startLine === undefined ? {} : { line: target.startLine }),
                      ...(target.endLine === undefined ? {} : { endLine: target.endLine }),
                    })
            }
            onRemove={removeComment}
            onClose={close}
          />
        ),
      };
    },
    [comments, onOpenFile, removeComment],
  );

  const clearRetained = useCallback(() => {
    retainedRef.current.clear();
  }, []);

  const prepareForSend = useCallback(
    (text: string, capabilityEnabled: boolean) =>
      prepareReviewCommentsPayload(sessionId, text, commentsRef.current, capabilityEnabled),
    [sessionId],
  );

  return {
    comments,
    reconcileDraftChange,
    renderContextChip,
    clearRetained,
    prepareForSend,
  };
}
