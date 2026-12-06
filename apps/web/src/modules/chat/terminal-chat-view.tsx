import type { CorralClient } from "@corral/client/corral-client";
import { initialChatSnapshot } from "@corral/client/chat-state";
import type { Session } from "@corral/protocol/rpc";
import {
  useCallback,
  useEffect,
  useSyncExternalStore,
  type ReactNode,
  type SetStateAction,
} from "react";
import { Alert, AlertDescription } from "../../common/ui/index.ts";
import { ChatView } from "./chat-view.tsx";
import { draftLeftAfterSend } from "./chat-draft.ts";
import type { ChatTranscriptStore } from "./chat-transcript.ts";
import type { ChatFiles } from "./local-links.tsx";
import {
  useTerminalChatSession,
  type TerminalSubmission,
  type TerminalSubmissionActions,
} from "./use-terminal-chat.ts";

/**
 * The running TUI's conversation as chat. It has no model picker, abort, steer or request controls:
 * those remain the terminal's, and a send is the one guarded write this view adds. Drafts and send
 * attempts are keyed by the opaque conversation binding, so a `/resume` cannot carry A's text into B.
 */
export function TerminalChatView({
  client,
  session,
  draft,
  files,
  memory,
  autoFocus,
  submissions,
  submissionActions,
}: {
  client: CorralClient;
  session: Session;
  draft: { get(key: string): string; change(key: string, update: SetStateAction<string>): void };
  files: ChatFiles;
  memory: ChatTranscriptStore;
  autoFocus: boolean;
  submissions: readonly TerminalSubmission[];
  submissionActions: TerminalSubmissionActions;
}) {
  const chat = useTerminalChatSession(client, session.id, true, {
    submissions: submissionActions,
    onDraftCleared: (binding, submitted) => {
      draft.change(
        draftKey(session.id, binding),
        (current) => draftLeftAfterSend(current, submitted) ?? current,
      );
    },
  });
  const snapshot = useSyncExternalStore(
    chat?.store.subscribe ?? NEVER_SUBSCRIBE,
    chat?.store.getSnapshot ?? (() => initialChatSnapshot),
  );
  const binding = snapshot.state.terminalBinding;
  const countText = useCallback(
    (text: string) =>
      snapshot.items.filter((item) => item.kind === "user-message" && item.text === text).length,
    [snapshot.items],
  );
  useEffect(() => {
    if (binding === null || binding === undefined) return;
    for (const submission of submissions) {
      if (submission.binding !== binding || countText(submission.text) <= submission.before)
        continue;
      // A transcript match is a display hint, not proof of delivery; it stops the warning without
      // claiming the agent admitted the message. A manual resend may still duplicate.
      submissionActions.remove(submission.id);
    }
  }, [binding, countText, submissionActions, submissions]);
  const key = binding == null ? undefined : draftKey(session.id, binding);

  if (chat === undefined || key === undefined) {
    const message = snapshot.loaded
      ? (snapshot.items.find((item) => item.kind === "notice" || item.kind === "error")?.text ??
        "The terminal's conversation is not confirmed. Return to the terminal.")
      : "Loading the terminal's conversation…";
    return (
      <section className="flex h-full items-center justify-center p-6" aria-label="Terminal chat">
        <Alert>
          <AlertDescription>{message}</AlertDescription>
        </Alert>
      </section>
    );
  }

  const notices: ReactNode[] = [];
  if (snapshot.state.transcriptStale === true) {
    notices.push(
      <Alert key="stale">
        <AlertDescription>
          The transcript may be out of date while the terminal reconnects.
        </AlertDescription>
      </Alert>,
    );
  }
  if (snapshot.state.externalInputRequired === true) {
    notices.push(
      <Alert key="external-input">
        <AlertDescription>
          The terminal is waiting for input. Continue in the terminal.
        </AlertDescription>
      </Alert>,
    );
  } else if (snapshot.state.externalInputRequired === null) {
    notices.push(
      <Alert key="external-input-unknown">
        <AlertDescription>
          The terminal's input state could not be read. Continue in the terminal.
        </AlertDescription>
      </Alert>,
    );
  }
  for (const submission of submissions) {
    if (submission.binding !== binding) continue;
    const description = (
      <AlertDescription>
        <span className="block whitespace-pre-wrap">{submission.text}</span>
        {submission.note}
      </AlertDescription>
    );
    notices.push(
      submission.state === "uncertain" ? (
        <Alert key={submission.id} variant="destructive">
          {description}
        </Alert>
      ) : (
        <Alert key={submission.id}>{description}</Alert>
      ),
    );
  }
  const deliveryNotice = notices.length === 0 ? undefined : <>{notices}</>;
  const canSend =
    binding != null &&
    snapshot.state.externalInputRequired === false &&
    snapshot.state.transcriptStale !== true;

  return (
    <ChatView
      store={chat.store}
      memory={memory}
      draft={draft.get(key)}
      autoFocus={autoFocus}
      onDraftChange={(update) => draft.change(key, update)}
      files={files}
      agent={session.kind === "shell" ? "opencode" : session.kind}
      followUp={false}
      canChooseAgent={false}
      modelControls={false}
      canAbort={false}
      sendWhileWorking={false}
      canSend={canSend}
      clearOnSend={false}
      deliveryNotice={deliveryNotice}
      aborting={false}
      onSend={chat.send}
      onAbort={async () => undefined}
      onRespond={async () => undefined}
      onChangeModel={() => undefined}
      onChangeReasoning={() => undefined}
    />
  );
}

function draftKey(sessionId: string, binding: string): string {
  return `terminal:${sessionId}:${binding}`;
}

const NEVER_SUBSCRIBE = () => () => {};
