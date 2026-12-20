import type { CorralClient } from "@corral/client/corral-client";
import type { ChatAnswer } from "@corral/protocol/chat";
import type { ChatSendMode, Session } from "@corral/protocol/rpc";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { SearchJump } from "./chat-find.ts";
import { chatFeedback, ChatFeedbackContext } from "./chat-feedback.tsx";
import { ChatSubagentView } from "./chat-subagents.tsx";
import type { ChatFiles } from "./local-links.tsx";
import { subagentTitle } from "./subagent-row.tsx";

/**
 * A subagent's conversation as its own tab. The parent chat is not mounted while this tab is
 * active, so the tab reads the child's descriptor from the parent's chat snapshot and keeps its
 * own child store; both live only while the tab does.
 */
export function SubagentChatTab({
  client,
  session,
  subagentId,
  label,
  files,
  reveal,
  autoFocus,
  onTitle,
}: {
  client: CorralClient;
  /** The parent session: the tab's child conversation belongs to it. */
  session: Session;
  subagentId: string;
  label: string | undefined;
  files: ChatFiles | undefined;
  reveal?: SearchJump | undefined;
  autoFocus: boolean;
  /** Names the tab from the loaded child, so a tab opened from a search hit is named too. */
  onTitle: (title: string) => void;
}) {
  const running = session.state === "running";
  const [initialRunning] = useState(() => running);
  const parent = useMemo(
    () => client.openChat(session.id, { watch: initialRunning }),
    [client, initialRunning, session.id],
  );
  const store = useMemo(
    () => client.openChat(session.id, { watch: initialRunning, subagentId }),
    [client, initialRunning, session.id, subagentId],
  );
  useEffect(() => {
    parent.setWatching(running);
    store.setWatching(running);
  }, [parent, store, running]);
  useEffect(
    () => () => {
      store.close();
      parent.close();
    },
    [parent, store],
  );
  const parentSnapshot = useSyncExternalStore(parent.subscribe, parent.getSnapshot);
  const subagent = parentSnapshot.subagents.find((agent) => agent.id === subagentId);
  const title = subagent === undefined ? undefined : subagentTitle(subagent);
  useEffect(() => {
    if (title !== undefined) onTitle(title);
  }, [onTitle, title]);
  const report = useMemo(
    () => chatFeedback(`${session.id}:${subagentId}`, label),
    [label, session.id, subagentId],
  );
  const connected = useSyncExternalStore(
    client.connection.state.subscribe,
    () => client.connection.state.getSnapshot().status === "connected",
  );
  const send = useCallback(
    async (targetSubagentId: string, text: string, mode: ChatSendMode) => {
      await client.connection.api.chat.send({
        sessionId: session.id,
        subagentId: targetSubagentId,
        text,
        mode,
      });
    },
    [client, session.id],
  );
  const abort = useCallback(
    async (targetSubagentId: string) => {
      await client.connection.api.chat.abort({
        sessionId: session.id,
        subagentId: targetSubagentId,
      });
    },
    [client, session.id],
  );
  const respond = useCallback(
    async (targetSubagentId: string, requestId: string, value: ChatAnswer) =>
      client.connection.api.chat.respond({
        sessionId: session.id,
        subagentId: targetSubagentId,
        requestId,
        value,
      }),
    [client, session.id],
  );
  // The pane exists from the first frame, before the child's descriptor arrives: the tab-select
  // focus request lands here instead of falling back to the tab and painting a ring on it.
  return (
    <ChatFeedbackContext value={report}>
      <div className="h-full min-h-0 outline-none" data-subagent-tab tabIndex={-1}>
        {subagent !== undefined && files !== undefined && (
          <ChatSubagentView
            subagent={subagent}
            connected={connected}
            sessionId={`${session.id}:${subagentId}`}
            label={label}
            watching={running}
            store={store}
            files={files}
            onSend={send}
            onAbort={abort}
            onRespond={respond}
            autoFocus={autoFocus}
            {...(reveal === undefined ? {} : { reveal })}
          />
        )}
      </div>
    </ChatFeedbackContext>
  );
}
