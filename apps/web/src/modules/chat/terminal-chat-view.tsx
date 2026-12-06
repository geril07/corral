import type { CorralClient } from "@corral/client/corral-client";
import type { Session } from "@corral/protocol/rpc";
import type { Dispatch, SetStateAction } from "react";
import { ChatView } from "./chat-view.tsx";
import { draftLeftAfterSend } from "./chat-draft.ts";
import type { ChatTranscriptStore } from "./chat-transcript.ts";
import type { ChatFiles } from "./local-links.tsx";
import { useTerminalChatSession } from "./use-terminal-chat.ts";

/**
 * The running TUI's conversation as chat. It has no model picker, abort or request controls: those
 * remain the terminal's, and a send is the one guarded write this presentation adds.
 */
export function TerminalChatView({
  client,
  session,
  draft,
  onDraftChange,
  files,
  memory,
  autoFocus,
}: {
  client: CorralClient;
  session: Session;
  draft: string;
  onDraftChange: Dispatch<SetStateAction<string>>;
  files: ChatFiles;
  memory: ChatTranscriptStore;
  autoFocus: boolean;
}) {
  const chat = useTerminalChatSession(client, session.id, true, (text) =>
    onDraftChange((current) => draftLeftAfterSend(current, text) ?? current),
  );
  if (chat === undefined) return null;
  return (
    <ChatView
      store={chat.store}
      memory={memory}
      draft={draft}
      autoFocus={autoFocus}
      onDraftChange={onDraftChange}
      files={files}
      agent={session.kind === "shell" ? "opencode" : session.kind}
      followUp={false}
      canChooseAgent={false}
      modelControls={false}
      canAbort={false}
      sendWhileWorking={false}
      aborting={false}
      onSend={chat.send}
      onAbort={async () => undefined}
      onRespond={async () => undefined}
      onChangeModel={() => undefined}
      onChangeReasoning={() => undefined}
    />
  );
}
