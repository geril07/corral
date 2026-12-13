import { useSearchWindow, type SearchJump } from "./chat-find.ts";
import type { ChatStore } from "@corral/client/chat-store";
import { chatFeedback, ChatFeedbackContext, useChatFeedback } from "./chat-feedback.tsx";
import { ChatReadStatus } from "./chat-notices.tsx";
import type {
  ChatAssistantMessage,
  ChatUserMessage,
  ChatSubagentDescriptor,
} from "@corral/protocol/chat";
import { useRef, useMemo, useState, useSyncExternalStore, useCallback } from "react";
import { toast } from "../../common/ui/index.ts";
import { ChatAttachmentContext } from "./chat-attachments.tsx";
import { ChatComposer, useComposerState, type ChatComposerProps } from "./chat-composer.tsx";
import { ChatPane, useChatPane } from "./chat-pane.tsx";
import { ChatQueuedMessages, queuedMessageRows } from "./chat-queued-messages.tsx";
import { EditBlockContext } from "./chat-items.tsx";
import { ChatTimeline } from "./chat-timeline.tsx";
import type { ChatTranscriptStore } from "./chat-transcript.ts";
import type { ChatFiles } from "./local-links.tsx";
import { WaitingCard } from "./chat-subagents.tsx";
import { useQueuedEdit } from "./use-queued-edit.ts";

export interface ChatViewProps extends ChatComposerProps {
  store: ChatStore;
  sessionId?: string;
  sessionLabel?: string;
  connected?: boolean;
  onRefresh?: (() => void) | undefined;
  supportsAttachments?: boolean | undefined;
  /** Retries a failed provider switch from the inline `provider-switch` divider. */
  onRetrySwitch?: (() => Promise<void>) | undefined;
  /** Local links of the messages: resolved against the task's workspace by the workspace. */
  files: ChatFiles;
  /** A search hit; `seq` loads the window that contains it. */
  reveal?: (SearchJump & { readonly subagentId: string | null }) | undefined;
  /** Forks through a completed answer. */
  onForkMessage?: ((item: ChatAssistantMessage) => Promise<void>) | undefined;
  /** Opens the rewind confirmation for this user message. */
  onRewindMessage?: ((item: ChatUserMessage) => void) | undefined;
  /**
   * This session's reading row and open folds, owned by the workspace so that closing the tab and
   * coming back is not a fresh session.
   */
  memory: ChatTranscriptStore;
  autoFocus?: boolean | undefined;
  /** Opens a subagent's conversation in its own tab; the workspace owns the tab strip. */
  onOpenSubagent?: ((subagent: ChatSubagentDescriptor) => void) | undefined;
  onAbortSubagent?: ((subagentId: string) => Promise<void>) | undefined;
}

export function ChatView(props: ChatViewProps) {
  const { sessionId = "chat", sessionLabel } = props;
  const report = useMemo(() => chatFeedback(sessionId, sessionLabel), [sessionId, sessionLabel]);
  return (
    <ChatFeedbackContext value={report}>
      <ChatSessionView {...props} />
    </ChatFeedbackContext>
  );
}
function ChatSessionView({
  sessionId: persistentId,
  sessionLabel,
  connected = true,
  onRefresh,
  supportsAttachments,
  store,
  onRespond,
  onRetrySwitch,
  files,
  reveal,
  onForkMessage,
  onRewindMessage,
  memory,
  autoFocus = true,
  onOpenSubagent,
  onAbortSubagent,
  ...composer
}: ChatViewProps) {
  const sessionId = persistentId ?? "chat";
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const pane = useChatPane(
    store,
    snapshot,
    memory,
    autoFocus,
    composer.draft,
    composer.onDraftChange,
  );
  const report = useChatFeedback();
  const attachmentApi = supportsAttachments === false ? undefined : composer.attachments;
  const state = useComposerState(attachmentApi, connected, persistentId);
  const queuedRows = useMemo(() => queuedMessageRows(snapshot.state), [snapshot.state]);
  const visibleEntries = useMemo(
    () => queuedRows.flatMap((row) => (row.addressable ? [row.entry] : [])),
    [queuedRows],
  );
  const queuedEdit = useQueuedEdit({
    entries: visibleEntries,
    draft: composer.draft,
    setDraft: composer.onDraftChange,
    composer: state,
    focusComposer: pane.focusComposer,
    editQueued: composer.onEditQueued,
  });
  /**
   * `Send now` is the server's decision, so a refusal is reported in its own words instead of
   * pretending the row moved.
   */
  const { onSendQueuedNow: dispatchQueued, onCancelQueued: cancelQueuedRow } = composer;
  const sendQueuedNow = useCallback(
    async (id: string) => {
      if (dispatchQueued === undefined) return;
      try {
        const result = await dispatchQueued(id);
        if (result.status !== "unavailable") return;
        report("send queued message", result.message ?? "Message unavailable", `queue-send:${id}`);
      } catch (error) {
        report("send queued message", error, `queue-send:${id}`);
      }
    },
    [dispatchQueued, report],
  );
  /**
   * Removing a row leaves the composer alone: the ordinary draft stays where the user left it, and
   * a row that had already started is reported as still queued rather than cancelled.
   */
  const removeQueued = useCallback(
    async (id: string) => {
      if (cancelQueuedRow === undefined) return;
      try {
        const result = await cancelQueuedRow(id);
        if (result.status === "not-queued" || result.status === "not-found") {
          toast.add({ title: "Queued message is no longer queued" });
        }
      } catch (error) {
        report("remove queued message", error, `queue-remove:${id}`);
      }
    },
    [cancelQueuedRow, report],
  );
  const queuedFooter = useMemo(
    () =>
      queuedRows.length === 0 ? undefined : (
        <ChatQueuedMessages
          rows={queuedRows}
          state={snapshot.state}
          steer={composer.steer}
          editingId={queuedEdit.editingId}
          onSendNow={sendQueuedNow}
          onEdit={queuedEdit.beginEdit}
          onCancelEdit={queuedEdit.cancelEdit}
          onRemove={removeQueued}
        />
      ),
    [
      queuedRows,
      snapshot.state,
      composer.steer,
      queuedEdit.editingId,
      queuedEdit.beginEdit,
      queuedEdit.cancelEdit,
      sendQueuedNow,
      removeQueued,
    ],
  );
  const [deliveryJump, setDeliveryJump] = useState<{
    itemId: string;
    nonce: number;
    focus: true;
  }>();
  const revealItem = useCallback(
    (itemId: string) => setDeliveryJump({ itemId, nonce: Date.now(), focus: true }),
    [],
  );
  const timelineReveal =
    reveal?.subagentId === null && reveal.nonce > (deliveryJump?.nonce ?? -1)
      ? reveal
      : deliveryJump;
  useSearchWindow(store, snapshot, reveal?.subagentId === null ? reveal : undefined);
  const parent = useRef<HTMLDivElement>(null);
  const openSubagent = useCallback(
    (subagentId: string) => {
      const agent = snapshot.subagents.find((candidate) => candidate.id === subagentId);
      if (agent !== undefined) onOpenSubagent?.(agent);
    },
    [onOpenSubagent, snapshot.subagents],
  );
  const wait =
    snapshot.state.turn !== "working" && !pane.timelineProps.waiting
      ? snapshot.state.waitingOnSubagents
      : null;
  const waited = wait
    ? snapshot.subagents.filter(
        (agent) =>
          (agent.status === "running" || agent.status === "waiting") &&
          wait.subagentIds.includes(agent.id),
      )
    : [];
  const delivery = snapshot.state.sendBlocked;
  const blockedId =
    delivery?.itemId ?? (delivery?.queueId ? `chat:queue:${delivery.queueId}` : undefined);
  /**
   * `dispatching` is a send on its way through, not a block the user can act on, and it names no
   * row to jump to yet. Treating it as a block flashed a jump control under every prompt for the
   * moment the message was being delivered.
   */
  const blockedDelivery =
    delivery !== null && delivery !== undefined && delivery.reason !== "dispatching";
  const jumpToEnd = () => pane.timeline.current?.scrollToEnd()?.focus({ preventScroll: true });
  const editBlock = visibleEntries.length
    ? { reason: "Pending messages in the queue.", jump: { label: "Go to queue", run: jumpToEnd } }
    : blockedDelivery
      ? {
          reason: delivery.message,
          ...(blockedId === undefined
            ? {}
            : {
                jump: {
                  label: "Go to message",
                  run: () => revealItem(blockedId),
                },
              }),
        }
      : snapshot.state.turn === "working" ||
          snapshot.subagents.some(
            (entry) => entry.status === "running" || entry.status === "waiting",
          )
        ? { reason: "A turn or delegate is working." }
        : undefined;
  const view = (
    <div className="flex h-full min-h-0 min-w-0">
      <div ref={parent} tabIndex={-1} className="min-w-0 flex-1">
        <ChatPane
          pane={pane}
          files={files}
          // A queued row is something to read and act on, so the pane is not in its empty state.
          empty={
            snapshot.loaded &&
            snapshot.failure === null &&
            snapshot.items.length === 0 &&
            queuedRows.length === 0
          }
          transcript={
            <EditBlockContext value={editBlock}>
              <ChatTimeline
                {...pane.timelineProps}
                onRetrySwitch={onRetrySwitch}
                subagents={snapshot.subagents}
                onOpenSubagent={onOpenSubagent === undefined ? undefined : openSubagent}
                reveal={timelineReveal}
                onForkMessage={onForkMessage}
                onRewindMessage={onRewindMessage}
                footer={queuedFooter}
              />
            </EditBlockContext>
          }
        >
          <ChatReadStatus
            store={store}
            snapshot={snapshot}
            connected={connected}
            sessionId={sessionId}
            label={sessionLabel}
            onRefresh={onRefresh}
          />
          {wait && waited.length > 0 && (
            <WaitingCard
              key={wait.startedAt}
              startedAt={wait.startedAt}
              members={waited}
              onOpen={onOpenSubagent === undefined ? undefined : openSubagent}
              onAbort={onAbortSubagent}
            />
          )}
          <ChatComposer
            {...composer}
            onRespond={onRespond}
            refreshRequests={onRefresh}
            sessionId={sessionId}
            attachments={attachmentApi}
            state={state}
            snapshot={snapshot}
            composerRef={pane.composerRef}
            focusComposer={pane.focusComposer}
            editingQueued={queuedEdit.editingId !== null}
            onSaveQueuedEdit={() => void queuedEdit.saveEdit()}
            onRevealItem={revealItem}
          />
        </ChatPane>
      </div>
    </div>
  );
  const previewApi = composer.attachments;
  return previewApi === undefined ? (
    view
  ) : (
    <ChatAttachmentContext.Provider value={previewApi}>{view}</ChatAttachmentContext.Provider>
  );
}
