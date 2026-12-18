import {
  collectInlineContextIds,
  formatComposerContextReference,
  removeInlineContextReferencesByIds,
  rewriteComposerContextIds,
  stripInlineContextReferences,
} from "@corral/protocol/composer-context";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import {
  Button,
  DestructiveTaskDialog,
  DialogActions,
  MediaLightbox,
  useTaskDialogClose,
  type ContextChipInfo,
  type ContextChipPresentation,
  type PromptEditorHandle,
} from "../../common/ui/index.ts";
import {
  formatBytes,
  isImagePendingAttachment,
  type PendingAttachment,
} from "./chat-attachments.tsx";

/** Delay before showing an uploading percentage suffix, avoiding flicker on fast local uploads. */
export const UPLOAD_PROGRESS_DELAY_MS = 150;

/** Returns the subset of pending attachment `localId`s that have been uploading for >= delayMs. */
export function useDelayedUploadIds(
  entries: readonly PendingAttachment[],
  delayMs = UPLOAD_PROGRESS_DELAY_MS,
): ReadonlySet<string> {
  const startedAtRef = useRef(new Map<string, number>());
  const [readyIds, setReadyIds] = useState<ReadonlySet<string>>(() => new Set());

  const pendingIds = useMemo(
    () => entries.filter((entry) => entry.status === "pending").map((entry) => entry.localId),
    [entries],
  );
  const pendingKey = pendingIds.join("\0");

  useEffect(() => {
    const now = Date.now();
    const started = startedAtRef.current;
    const active = new Set(pendingIds);
    for (const id of started.keys()) {
      if (!active.has(id)) started.delete(id);
    }
    const computeReady = (timestamp: number) => {
      const next = new Set<string>();
      for (const id of active) {
        const at = started.get(id);
        if (at !== undefined && timestamp - at >= delayMs) next.add(id);
      }
      return next;
    };
    let nextWait: number | undefined;
    for (const id of active) {
      let at = started.get(id);
      if (at === undefined) {
        at = now;
        started.set(id, at);
      }
      const remaining = at + delayMs - now;
      if (remaining > 0) {
        nextWait = nextWait === undefined ? remaining : Math.min(nextWait, remaining);
      }
    }
    setReadyIds((current) => {
      const next = computeReady(now);
      if (current.size === next.size && [...next].every((id) => current.has(id))) return current;
      return next;
    });
    if (nextWait === undefined) return undefined;
    const timer = window.setTimeout(() => {
      setReadyIds(computeReady(Date.now()));
    }, nextWait);
    return () => window.clearTimeout(timer);
  }, [pendingIds, pendingKey, delayMs]);

  return readyIds;
}

/** Rewrites client `localId`s in `corral-context://v1/...` links to durable uploaded `attachmentId`s. */
export function rewriteAttachmentContextIdsForSend(
  text: string,
  entries: readonly PendingAttachment[],
): string {
  const idMap = new Map<string, string>();
  for (const entry of entries) {
    if (entry.attachment !== undefined && entry.localId !== entry.attachment.id) {
      idMap.set(entry.localId, entry.attachment.id);
    }
  }
  return rewriteComposerContextIds(text, idMap);
}

function findEntryByContextId(
  entries: readonly PendingAttachment[],
  contextId: string,
): PendingAttachment | undefined {
  return entries.find((entry) => entry.localId === contextId || entry.attachment?.id === contextId);
}

function entryMatchesIds(entry: PendingAttachment, ids: ReadonlySet<string>): boolean {
  return ids.has(entry.localId) || (entry.attachment !== undefined && ids.has(entry.attachment.id));
}

function entryTooltip(entry: PendingAttachment): string {
  const size = entry.byteSize ?? entry.sourceFile?.size ?? entry.attachment?.byteSize;
  const lines = [entry.fileName];
  if (size !== undefined) lines.push(formatBytes(size));
  if (entry.status === "failed" && entry.error?.description) {
    lines.push("", entry.error.description);
  }
  return lines.join("\n");
}

function RemoveReferencedImageDialog({
  fileName,
  onConfirm,
  onCancel,
}: {
  fileName: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <DestructiveTaskDialog
      title={`Remove ${fileName} from the message?`}
      description="It is referenced in your text; removing it also removes every reference."
      onClose={onCancel}
    >
      <RemoveReferencedImageActions onConfirm={onConfirm} />
    </DestructiveTaskDialog>
  );
}

function RemoveReferencedImageActions({ onConfirm }: { onConfirm: () => void }) {
  const close = useTaskDialogClose();
  return (
    <DialogActions>
      <Button type="button" variant="outline" onClick={() => close?.()}>
        Cancel
      </Button>
      <Button
        type="button"
        variant="destructive"
        onClick={() => {
          onConfirm();
          close?.();
        }}
      >
        Remove
      </Button>
    </DialogActions>
  );
}

export interface UseInlineAttachmentsOptions {
  readonly enabled: boolean;
  readonly draft: string;
  readonly editorRef: RefObject<PromptEditorHandle | null>;
  readonly pendingAttachments: readonly PendingAttachment[];
  readonly setPendingAttachments: (
    update: PendingAttachment[] | ((current: PendingAttachment[]) => PendingAttachment[]),
  ) => void;
  readonly onDraftChange: (text: string) => void;
  readonly onRetry: (entry: PendingAttachment) => void;
  readonly onChooseFile: () => void;
  readonly onRemoveEntry: (entry: PendingAttachment) => void;
  readonly onRestoreEntry?: ((entry: PendingAttachment) => void) | undefined;
  readonly getLiveAttachments?: (() => readonly PendingAttachment[]) | undefined;
}

export interface UseInlineAttachmentsResult {
  readonly delayedIds: ReadonlySet<string>;
  readonly referencedIds: ReadonlySet<string>;
  readonly visibleStripAttachments: readonly PendingAttachment[];
  readonly renderContextChip: (info: ContextChipInfo) => ContextChipPresentation | undefined;
  readonly insertForNewEntries: (entries: readonly PendingAttachment[]) => void;
  readonly reconcileDraftChange: (nextText: string) => void;
  readonly requestRemove: (entry: PendingAttachment) => void;
  readonly clearRetained: () => void;
  readonly overlays: ReactNode;
}

/**
 * Coordinates inline attachment chips across `ChatComposer` and `TaskComposer`:
 * inserts file chips always, inserts image chips only into non-empty prompts or active selections,
 * hides inline files from the top strip, retains deleted files for Undo, confirms removing
 * referenced images, and opens `MediaLightbox` when an inline image chip is clicked.
 */
export function useInlineAttachments(
  options: UseInlineAttachmentsOptions,
): UseInlineAttachmentsResult {
  const {
    enabled,
    draft,
    editorRef,
    pendingAttachments,
    setPendingAttachments,
    onDraftChange,
    onRetry,
    onChooseFile,
    onRemoveEntry,
    onRestoreEntry,
    getLiveAttachments,
  } = options;
  const retainedRef = useRef(new Map<string, PendingAttachment>());
  const latestDraftRef = useRef(draft);
  const latestPendingRef = useRef<readonly PendingAttachment[]>(pendingAttachments);
  useLayoutEffect(() => {
    latestDraftRef.current = draft;
    latestPendingRef.current = pendingAttachments;
  }, [draft, pendingAttachments]);

  const [pendingRemoval, setPendingRemoval] = useState<PendingAttachment | null>(null);
  const [previewEntry, setPreviewEntry] = useState<PendingAttachment | null>(null);

  const delayedIds = useDelayedUploadIds(pendingAttachments);
  const referencedIds = useMemo(
    () => (enabled ? new Set(collectInlineContextIds(draft)) : new Set<string>()),
    [enabled, draft],
  );

  const visibleStripAttachments = useMemo(() => {
    if (!enabled) return pendingAttachments;
    return pendingAttachments.filter(
      (entry) => isImagePendingAttachment(entry) || !entryMatchesIds(entry, referencedIds),
    );
  }, [enabled, pendingAttachments, referencedIds]);

  const clearRetained = useCallback(() => {
    for (const entry of retainedRef.current.values()) {
      if (entry.previewUrl !== undefined) URL.revokeObjectURL(entry.previewUrl);
    }
    retainedRef.current.clear();
  }, []);

  const insertForNewEntries = useCallback(
    (entries: readonly PendingAttachment[]) => {
      if (!enabled || entries.length === 0) return;
      const editor = editorRef.current;
      const currentText = editor?.getValue() ?? latestDraftRef.current;
      const selection = editor?.getSelection() ?? {
        start: currentText.length,
        end: currentText.length,
      };
      const hasSelection = selection.start !== selection.end;
      const hasPromptText = stripInlineContextReferences(currentText).trim().length > 0;
      const shouldInsertImages = hasSelection || hasPromptText;

      const refs: string[] = [];
      for (const entry of entries) {
        if (isImagePendingAttachment(entry)) {
          if (!shouldInsertImages) continue;
          refs.push(
            formatComposerContextReference({
              kind: "image",
              contextId: entry.localId,
              label: entry.fileName || "image",
            }),
          );
        } else {
          refs.push(
            formatComposerContextReference({
              kind: "file",
              contextId: entry.localId,
              label: entry.fileName || "file",
            }),
          );
        }
      }
      if (refs.length === 0) return;

      const beforeChar = selection.start > 0 ? (currentText[selection.start - 1] ?? "") : "";
      const afterChar =
        selection.end < currentText.length ? (currentText[selection.end] ?? "") : "";
      const needsLeadingSpace = beforeChar !== "" && !/\s/.test(beforeChar);
      const needsTrailingSpace = afterChar === "" || !/\s/.test(afterChar);
      const snippet = `${needsLeadingSpace ? " " : ""}${refs.join(" ")}${needsTrailingSpace ? " " : ""}`;

      if (editor !== null) {
        editor.replaceRange(selection.start, selection.end, snippet);
      } else {
        onDraftChange(
          `${currentText.slice(0, selection.start)}${snippet}${currentText.slice(selection.end)}`,
        );
      }
    },
    [enabled, editorRef, onDraftChange],
  );

  const reconcileDraftChange = useCallback(
    (nextText: string) => {
      if (!enabled) return;
      const live = getLiveAttachments?.() ?? latestPendingRef.current;
      const nextIds = new Set(collectInlineContextIds(nextText));
      const removedLocalIds = new Set<string>();
      const restored: PendingAttachment[] = [];

      for (const entry of live) {
        if (isImagePendingAttachment(entry)) continue;
        if (entryMatchesIds(entry, nextIds)) continue;
        retainedRef.current.set(entry.localId, entry);
        if (entry.attachment !== undefined) {
          retainedRef.current.set(entry.attachment.id, entry);
        }
        removedLocalIds.add(entry.localId);
      }

      const liveIds = new Set<string>();
      for (const entry of live) {
        liveIds.add(entry.localId);
        if (entry.attachment !== undefined) liveIds.add(entry.attachment.id);
      }

      const restoredLocalIds = new Set<string>();
      for (const id of nextIds) {
        if (liveIds.has(id)) continue;
        const found = retainedRef.current.get(id);
        if (found === undefined || restoredLocalIds.has(found.localId)) continue;
        restoredLocalIds.add(found.localId);
        retainedRef.current.delete(found.localId);
        if (found.attachment !== undefined) {
          retainedRef.current.delete(found.attachment.id);
        }
        restored.push(found);
      }

      if (removedLocalIds.size === 0 && restored.length === 0) return;

      setPendingAttachments((current) => {
        const filtered =
          removedLocalIds.size === 0
            ? current
            : current.filter((entry) => !removedLocalIds.has(entry.localId));
        if (restored.length === 0) return filtered;
        const present = new Set(filtered.map((entry) => entry.localId));
        return [...filtered, ...restored.filter((entry) => !present.has(entry.localId))];
      });
      if (onRestoreEntry !== undefined) {
        for (const entry of restored) onRestoreEntry(entry);
      }
    },
    [enabled, getLiveAttachments, onRestoreEntry, setPendingAttachments],
  );

  const performRemoveWithRefs = useCallback(
    (entry: PendingAttachment) => {
      const ids = new Set<string>([entry.localId]);
      if (entry.attachment !== undefined) ids.add(entry.attachment.id);
      retainedRef.current.delete(entry.localId);
      if (entry.attachment !== undefined) retainedRef.current.delete(entry.attachment.id);
      const currentText = editorRef.current?.getValue() ?? latestDraftRef.current;
      const stripped = removeInlineContextReferencesByIds(currentText, ids);
      if (stripped !== currentText) {
        onDraftChange(stripped);
      }
      onRemoveEntry(entry);
    },
    [editorRef, onDraftChange, onRemoveEntry],
  );

  const requestRemove = useCallback(
    (entry: PendingAttachment) => {
      if (!enabled) {
        onRemoveEntry(entry);
        return;
      }
      const currentText = editorRef.current?.getValue() ?? latestDraftRef.current;
      const currentIds = new Set(collectInlineContextIds(currentText));
      if (isImagePendingAttachment(entry) && entryMatchesIds(entry, currentIds)) {
        setPendingRemoval(entry);
        return;
      }
      performRemoveWithRefs(entry);
    },
    [editorRef, enabled, onRemoveEntry, performRemoveWithRefs],
  );

  const renderContextChip = useCallback(
    (info: ContextChipInfo): ContextChipPresentation | undefined => {
      if (!enabled) return undefined;
      const entry = findEntryByContextId(pendingAttachments, info.contextId);
      if (entry === undefined) {
        return {
          state: "unresolved",
          suffix: "attach again",
          tooltip: `${info.label} is no longer attached. Attach it again to send it.`,
          accessibleLabel: `${info.label}, attach again`,
          onActivate: info.kind === "file" ? onChooseFile : undefined,
        };
      }
      if (
        entry.needsReattach === true ||
        (entry.status !== "ready" &&
          entry.sourceFile === undefined &&
          entry.attachment === undefined)
      ) {
        return {
          state: "unresolved",
          suffix: "attach again",
          tooltip: `${entry.fileName} is no longer available. Attach it again to send it.`,
          accessibleLabel: `${entry.fileName}, attach again`,
          onActivate: onChooseFile,
        };
      }
      const tooltip = entryTooltip(entry);
      if (entry.status === "pending") {
        const suffix = delayedIds.has(entry.localId)
          ? `${Math.round((entry.progress ?? 0) * 100)}%`
          : undefined;
        return {
          state: "default",
          suffix,
          tooltip,
          accessibleLabel: suffix ? `${entry.fileName}, ${suffix}` : entry.fileName,
          onActivate:
            info.image && entry.previewUrl !== undefined ? () => setPreviewEntry(entry) : undefined,
        };
      }
      if (entry.status === "failed") {
        const canRetry = !info.image && entry.error?.retryable !== false;
        return {
          state: info.image ? "default" : "invalid",
          suffix: "upload failed",
          tooltip,
          accessibleLabel: canRetry
            ? `Retry upload for ${entry.fileName}, upload failed`
            : `${entry.fileName}, upload failed`,
          onActivate: info.image
            ? entry.previewUrl !== undefined
              ? () => setPreviewEntry(entry)
              : undefined
            : canRetry
              ? () => {
                  if (entry.sourceFile !== undefined) onRetry(entry);
                  else onChooseFile();
                }
              : undefined,
        };
      }
      return {
        state: "default",
        tooltip,
        accessibleLabel: entry.fileName,
        onActivate:
          info.image && entry.previewUrl !== undefined ? () => setPreviewEntry(entry) : undefined,
      };
    },
    [delayedIds, enabled, onChooseFile, onRetry, pendingAttachments],
  );

  const overlays = (
    <>
      {pendingRemoval !== null && (
        <RemoveReferencedImageDialog
          fileName={pendingRemoval.fileName}
          onConfirm={() => {
            const target = pendingRemoval;
            setPendingRemoval(null);
            performRemoveWithRefs(target);
            requestAnimationFrame(() => editorRef.current?.focus());
          }}
          onCancel={() => {
            setPendingRemoval(null);
            requestAnimationFrame(() => editorRef.current?.focus());
          }}
        />
      )}
      {previewEntry !== null && previewEntry.previewUrl !== undefined && (
        <MediaLightbox
          media={{ kind: "image", src: previewEntry.previewUrl, name: previewEntry.fileName }}
          open
          onOpenChange={(open) => {
            if (!open) setPreviewEntry(null);
          }}
        />
      )}
    </>
  );

  return {
    delayedIds,
    referencedIds,
    visibleStripAttachments,
    renderContextChip,
    insertForNewEntries,
    reconcileDraftChange,
    requestRemove,
    clearRetained,
    overlays,
  };
}
