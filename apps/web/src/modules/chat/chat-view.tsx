import type { ChatStore } from "@corral/client/chat-store";
import type { ChatAnswer, ChatUserMessage } from "@corral/protocol/chat";
import type { ChatSendMode } from "@corral/protocol/rpc";
import { useEffect, useState, useSyncExternalStore } from "react";
import { ChatAttachmentContext } from "./chat-attachments.tsx";
import { ChatComposer, useComposerState, type ChatComposerProps } from "./chat-composer.tsx";
import { ChatPane, useChatPane } from "./chat-pane.tsx";
import { ChatTimeline } from "./chat-timeline.tsx";
import type { ChatTranscriptStore } from "./chat-transcript.ts";
import type { ChatFiles } from "./local-links.tsx";
import { ChatSubagentView, SubagentPill } from "./chat-subagents.tsx";

export interface ChatViewProps extends ChatComposerProps {
  store: ChatStore;
  onRespond: (requestId: string, value: ChatAnswer) => Promise<void>;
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
    | ((subagentId: string, requestId: string, value: ChatAnswer) => Promise<void>)
    | undefined;
}

export function ChatView({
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
  const state = useComposerState(composer.attachments);
  /**
   * A search jump first loads the page that holds the hit, then hands the timeline an item to
   * reveal; doing the two in order keeps the scroll target in `rows` when it runs.
   */
  const [timelineReveal, setTimelineReveal] = useState<{ itemId: string; nonce: number }>();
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
      empty={snapshot.items.length === 0}
      transcript={
        <ChatTimeline
          {...pane.timelineProps}
          onRespond={onRespond}
          onFailure={state.setFailure}
          onRetrySwitch={onRetrySwitch}
          subagents={snapshot.subagents}
          onOpenSubagent={onOpenSubagent}
          reveal={timelineReveal}
          onForkMessage={onForkMessage}
          onRewindMessage={onRewindMessage}
        />
      }
    >
      {snapshot.subagents.length > 0 && onOpenSubagent !== undefined && (
        <SubagentPill subagents={snapshot.subagents} onOpen={onOpenSubagent} />
      )}
      <ChatComposer
        {...composer}
        state={state}
        snapshot={snapshot}
        composerRef={pane.composerRef}
        focusComposer={pane.focusComposer}
      />
    </ChatPane>
  );
  const attachmentApi = composer.attachments;
  return attachmentApi === undefined ? (
    view
  ) : (
    <ChatAttachmentContext.Provider value={attachmentApi}>{view}</ChatAttachmentContext.Provider>
  );
}
