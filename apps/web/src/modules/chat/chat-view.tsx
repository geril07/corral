import { useSearchWindow, type SearchJump } from "./chat-find.ts";
import type { ChatStore } from "@corral/client/chat-store";
import { chatFeedback, ChatFeedbackContext, useChatFeedback } from "./chat-feedback.tsx";
import { ChatReadStatus } from "./chat-notices.tsx";
import type {
  ChatAssistantMessage,
  ChatUserMessage,
  ChatSubagentDescriptor,
} from "@corral/protocol/chat";
import type { ModelContext } from "@corral/protocol/models";
import { useRef, useMemo, useSyncExternalStore, useCallback, type ReactNode } from "react";
import { toast } from "../../common/ui/index.ts";
import { useOptionalCorralClient } from "../connection/index.ts";
import { agentLabel } from "../sessions/index.ts";
import { ChatAttachmentContext } from "./chat-attachments.tsx";
import { stagedSwitchOf } from "./chat-choice-dialog.tsx";
import { ChatComposer, useComposerState, type ChatComposerProps } from "./chat-composer.tsx";
import { useChatComposerCatalog } from "./use-chat-composer-catalog.ts";
import { ChatPane, useChatPane } from "./chat-pane.tsx";
import { ChatQueuedMessages, queuedMessageRows } from "./chat-queued-messages.tsx";
import { ChatSkillsContext, EditBlockContext } from "./chat-items.tsx";
import { ChatTimeline } from "./chat-timeline.tsx";
import type { ChatTranscriptStore } from "./chat-transcript.ts";
import type { ChatFiles } from "./local-links.tsx";
import type { SubagentOpenOptions } from "./subagent-row.tsx";
import { WaitingCard } from "./chat-subagents.tsx";
import { useQueuedEdit } from "./use-queued-edit.ts";

export interface ChatViewProps extends ChatComposerProps {
  backgroundActivity?: ReactNode;
  hasInitialPrompt?: boolean;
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
  onOpenSubagent?:
    | ((subagent: ChatSubagentDescriptor, options?: SubagentOpenOptions) => void)
    | undefined;
  onAbortSubagent?: ((subagentId: string) => Promise<void>) | undefined;
}

const EMPTY_MODEL_CONTEXT: ModelContext = {};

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
  backgroundActivity,
  hasInitialPrompt = false,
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
  const client = useOptionalCorralClient();
  const recorded = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const stopped = composer.stopped !== undefined;
  // Persisted history can end mid-turn. A stopped frontend cannot be steered or aborted;
  // the next prompt resumes it and the server checks delivery before dispatch.
  const snapshot = useMemo(() => {
    if (!stopped) return recorded;
    const state = recorded.state;
    return {
      ...recorded,
      state: {
        ...state,
        turn: state.turn === "working" ? ("idle" as const) : state.turn,
        startupPhase: null,
        sendBlocked: null,
      },
    };
  }, [recorded, stopped]);
  const serverStaged =
    snapshot.state.stagedSwitch == null
      ? null
      : stagedSwitchOf(snapshot.state.stagedSwitch, {
          profiles: composer.stagedProfiles,
          acpAgents: composer.stagedAcpAgents,
          models: snapshot.state.models,
        });
  const effectiveStaged = composer.stagedSwitch ?? serverStaged;
  const commandsCatalog = useChatComposerCatalog({
    client,
    agent: composer.agent,
    stopped,
    sessionState: snapshot.state,
    stagedSwitch: effectiveStaged,
    profileId: composer.catalogProfileId ?? null,
    profileRevision: composer.catalogProfileRevision ?? null,
    acpAgentId: composer.catalogAcpAgentId ?? null,
    context: composer.modelContext ?? EMPTY_MODEL_CONTEXT,
    slashCommandsSupported: composer.slashCommandsSupported,
    skillsSupported: composer.skillsSupported,
    reloadKey: composer.catalogReloadKey,
  });
  const activeSkillNames = composer.skills ?? commandsCatalog.skillNames;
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
    sessionId,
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
  const timelineReveal = reveal?.subagentId === null ? reveal : undefined;
  useSearchWindow(store, snapshot, timelineReveal);
  const parent = useRef<HTMLDivElement>(null);
  const openSubagent = useCallback(
    (subagentId: string, options?: SubagentOpenOptions) => {
      const agent = snapshot.subagents.find((candidate) => candidate.id === subagentId);
      if (agent !== undefined) onOpenSubagent?.(agent, options);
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
  const blockedDelivery =
    delivery !== null && delivery !== undefined && delivery.reason !== "dispatching";
  const editBlock = visibleEntries.length
    ? { reason: "Pending messages in the queue." }
    : blockedDelivery
      ? { reason: delivery.message }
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
          // The first snapshot can precede the launch prompt. Keep the dock in place until it arrives.
          empty={
            !hasInitialPrompt &&
            snapshot.loaded &&
            snapshot.failure === null &&
            snapshot.items.length === 0 &&
            queuedRows.length === 0 &&
            snapshot.state.startupPhase == null
          }
          transcript={
            <ChatSkillsContext value={activeSkillNames}>
              <EditBlockContext value={editBlock}>
                <ChatTimeline
                  {...pane.timelineProps}
                  olderFailure={connected ? snapshot.olderFailure : null}
                  agent={composer.agent}
                  providerName={
                    composer.agent === undefined ? undefined : agentLabel(composer.agent)
                  }
                  onRetrySwitch={onRetrySwitch}
                  subagents={snapshot.subagents}
                  onOpenSubagent={onOpenSubagent === undefined ? undefined : openSubagent}
                  reveal={timelineReveal}
                  onForkMessage={onForkMessage}
                  onRewindMessage={onRewindMessage}
                  footer={queuedFooter}
                />
              </EditBlockContext>
            </ChatSkillsContext>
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
          {backgroundActivity}
          {wait &&
            waited.length > 0 &&
            [true, false].map((needsInput) => (
              <WaitingCard
                key={`${wait.startedAt}:${needsInput}`}
                startedAt={wait.startedAt}
                needsInput={needsInput}
                members={waited.filter(
                  (agent) => (agent.pendingRequestCount ?? 0) > 0 === needsInput,
                )}
                onOpen={onOpenSubagent === undefined ? undefined : openSubagent}
                onAbort={onAbortSubagent}
              />
            ))}
          <ChatComposer
            {...composer}
            skills={activeSkillNames}
            commandsCatalog={commandsCatalog}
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
            onOpenFile={files?.openFile}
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
