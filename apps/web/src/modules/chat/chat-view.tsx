import type { ChatStore } from "@corral/client/chat-store";
import { chatFeedback, ChatFeedbackContext, useChatFeedback } from "./chat-feedback.tsx";
import { ChatReadStatus } from "./chat-notices.tsx";
import type { ChatAnswer, ChatUserMessage } from "@corral/protocol/chat";
import type { ChatSendMode, ChatRespondOutput } from "@corral/protocol/rpc";
import { useEffect, useMemo, useState, useSyncExternalStore, useCallback } from "react";
import { toast } from "../../common/ui/index.ts";
import { ChatAttachmentContext } from "./chat-attachments.tsx";
import { ChatComposer, useComposerState, type ChatComposerProps } from "./chat-composer.tsx";
import { ChatPane, useChatPane } from "./chat-pane.tsx";
import { ChatQueuedMessages, queuedMessageRows } from "./chat-queued-messages.tsx";
import { ChatTimeline } from "./chat-timeline.tsx";
import type { ChatTranscriptStore } from "./chat-transcript.ts";
import type { ChatFiles } from "./local-links.tsx";
import { ChatSubagentView, SubagentPill } from "./chat-subagents.tsx";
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
  /** A search hit to scroll to and highlight briefly; `seq` loads the window that contains it. */
  reveal?:
    | {
        readonly subagentId: string | null;
        readonly itemId: string;
        readonly seq: number;
        readonly nonce: number;
      }
    | undefined;
  /** Branches the conversation at this user message; the workspace resolves its seq and epoch. */
  onForkMessage?: ((item: ChatUserMessage) => void) | undefined;
  /** Opens the rewind confirmation for this user message. */
  onRewindMessage?: ((item: ChatUserMessage) => void) | undefined;
  /**
   * This session's reading row and open folds, owned by the workspace so that closing the tab and
   * coming back is not a fresh session.
   */
  memory: ChatTranscriptStore;
  autoFocus?: boolean | undefined;
  /** The child conversation shown instead of the main timeline, when the user drilled in. */
  subagentId?: string | null | undefined;
  subagentStore?: ChatStore | undefined;
  onOpenSubagent?: ((id: string) => void) | undefined;
  onCloseSubagent?: (() => void) | undefined;
  onSendSubagent?:
    | ((subagentId: string, text: string, mode: ChatSendMode) => Promise<void>)
    | undefined;
  onAbortSubagent?: ((subagentId: string) => Promise<void>) | undefined;
  onRespondSubagent?:
    | ((subagentId: string, requestId: string, value: ChatAnswer) => Promise<ChatRespondOutput>)
    | undefined;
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
  sessionId = "chat",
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
  subagentId = null,
  subagentStore,
  onOpenSubagent,
  onCloseSubagent,
  onSendSubagent,
  onAbortSubagent,
  onRespondSubagent,
  ...composer
}: ChatViewProps) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const pane = useChatPane(
    store,
    snapshot,
    memory,
    autoFocus,
    composer.draft,
    composer.onDraftChange,
  );
  // Drill-in replaces the dock, but pending uploads and sends still belong to the parent session.
  const report = useChatFeedback();
  const attachmentApi = supportsAttachments === false ? undefined : composer.attachments;
  const state = useComposerState(attachmentApi, connected);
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
  /**
   * A search jump first loads the page that holds the hit, then hands the timeline an item to
   * reveal; doing the two in order keeps the scroll target in `rows` when it runs.
   */
  const [timelineReveal, setTimelineReveal] = useState<{
    itemId: string;
    nonce: number;
    focus?: boolean | undefined;
  }>();
  const revealItem = useCallback((itemId: string) => {
    setTimelineReveal({ itemId, nonce: Date.now(), focus: true });
  }, []);
  useEffect(() => {
    if (reveal === undefined || reveal.subagentId !== null) return undefined;
    let cancelled = false;
    void store.loadWindow(reveal.seq).then(() => {
      if (!cancelled) setTimelineReveal({ itemId: reveal.itemId, nonce: reveal.nonce });
    });
    return () => {
      cancelled = true;
    };
  }, [reveal, store]);
  const openSubagent =
    subagentId === null || subagentId === undefined
      ? undefined
      : snapshot.subagents.find((entry) => entry.id === subagentId);
  if (openSubagent !== undefined && subagentStore !== undefined && onCloseSubagent !== undefined) {
    return (
      <ChatSubagentView
        subagent={openSubagent}
        connected={connected}
        sessionId={`${sessionId}:${openSubagent.id}`}
        label={sessionLabel}
        watching={composer.stopped === undefined}
        store={subagentStore}
        files={files}
        onBack={onCloseSubagent}
        onSend={onSendSubagent}
        onAbort={onAbortSubagent}
        onRespond={onRespondSubagent}
        reveal={
          reveal?.subagentId === openSubagent.id
            ? { itemId: reveal.itemId, seq: reveal.seq, nonce: reveal.nonce }
            : undefined
        }
      />
    );
  }

  const view = (
    <ChatPane
      pane={pane}
      files={files}
      // A queued row is something to read and act on, so the pane is not in its empty state.
      empty={snapshot.failure === null && snapshot.items.length === 0 && queuedRows.length === 0}
      transcript={
        <ChatTimeline
          {...pane.timelineProps}
          onRetrySwitch={onRetrySwitch}
          subagents={snapshot.subagents}
          onOpenSubagent={onOpenSubagent}
          reveal={timelineReveal}
          onForkMessage={onForkMessage}
          onRewindMessage={onRewindMessage}
          footer={queuedFooter}
        />
      }
    >
      {snapshot.subagents.length > 0 && onOpenSubagent !== undefined && (
        <SubagentPill subagents={snapshot.subagents} onOpen={onOpenSubagent} />
      )}
      <ChatReadStatus
        store={store}
        snapshot={snapshot}
        connected={connected}
        sessionId={sessionId}
        label={sessionLabel}
        onRefresh={onRefresh}
      />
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
  );
  const previewApi = composer.attachments;
  return previewApi === undefined ? (
    view
  ) : (
    <ChatAttachmentContext.Provider value={previewApi}>{view}</ChatAttachmentContext.Provider>
  );
}
