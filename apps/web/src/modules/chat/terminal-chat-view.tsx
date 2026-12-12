import { initialChatSnapshot, type ChatStoreSnapshot } from "@corral/client/chat-state";
import type { ChatStore } from "@corral/client/chat-store";
import type { CorralClient } from "@corral/client/corral-client";
import type { AgentKind, ChatSendMode, Session } from "@corral/protocol/rpc";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import {
  Alert,
  AlertDescription,
  Button,
  ComposerSurface,
  ComposerToolbar,
  Icon,
  Popover,
  PopoverButton,
  PopoverContent,
  PopoverDescription,
  toast,
} from "../../common/ui/index.ts";
import { ChatContextMeter } from "./chat-context.tsx";
import { ChatNotices, useChatSubmission } from "./chat-notices.tsx";
import { ChatPane, useChatPane } from "./chat-pane.tsx";
import { ChatPrompt } from "./chat-prompt.tsx";
import { ChatTimeline, type ChatTimelineLocalRow } from "./chat-timeline.tsx";
import { ConfirmedModel } from "./confirmed-model.tsx";
import type { ChatTranscriptStore } from "./chat-transcript.ts";
import type { ChatFiles } from "./local-links.tsx";
import { terminalRecovery, type TerminalRecoveryEntry } from "./terminal-chat-recovery.ts";
import { useTerminalChatSession, type TerminalSubmissionActions } from "./use-terminal-chat.ts";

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
  submissionActions,
}: {
  client: CorralClient;
  session: Session;
  draft: {
    storagePrefix: string;
    storageNotice: string;
    get(key: string): string;
    getCurrent(key: string): string;
    sync(key: string): string;
    takeIfUnchanged(key: string, submitted: string): number | undefined;
    restoreIfUnchanged(key: string, revision: number, submitted: string): boolean;
    change(key: string, update: SetStateAction<string>): void;
    forget(key: string): void;
    flush(): void;
  };
  files: ChatFiles;
  memory: ChatTranscriptStore;
  autoFocus: boolean;
  submissionActions: TerminalSubmissionActions;
}) {
  const chat = useTerminalChatSession(client, session.id, true, {
    submissions: submissionActions,
  });
  const snapshot = useSyncExternalStore(
    chat?.store.subscribe ?? NEVER_SUBSCRIBE,
    chat?.store.getSnapshot ?? (() => initialChatSnapshot),
  );
  const recoveryEntries = useSyncExternalStore(
    terminalRecovery.subscribe,
    terminalRecovery.getSnapshot,
  );
  const recoveryStorageFailed = useSyncExternalStore(
    terminalRecovery.subscribe,
    terminalRecovery.storageFailed,
  );
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const binding = snapshot.state.terminalBinding;
  const bindingEpoch = useRef(0);
  useLayoutEffect(() => {
    bindingEpoch.current += 1;
  }, [binding]);
  const attempts = recoveryEntries.filter(
    (entry): entry is Extract<TerminalRecoveryEntry, { kind: "attempt" }> =>
      entry.kind === "attempt" && entry.sessionId === session.id,
  );
  const bound = binding == null ? undefined : { binding, key: draftKey(session.id, binding) };
  const boundDraft = bound === undefined ? "" : draft.get(bound.key);
  const hiddenRecovery = recoveryEntries.filter(
    (entry) =>
      entry.sessionId === session.id &&
      (entry.kind === "draft"
        ? // The composer already shows this binding's live draft; a recovered copy of the same
          // text is not from another conversation.
          entry.binding !== binding || entry.text !== boundDraft
        : entry.binding !== binding),
  );
  const draftRef = useRef(draft);
  useLayoutEffect(() => {
    draftRef.current = draft;
  }, [draft]);
  useEffect(() => {
    if (bound?.key !== undefined) draftRef.current.sync(bound.key);
  }, [bound?.key]);
  // The draft owner debounces writes and this view unmounts when the terminal is shown, so a
  // binding can disappear while its text is only in memory. Capture it at the key change/unmount
  // into recovery; the same binding's key stays for a normal return to the composer.
  useEffect(() => {
    if (!snapshot.loaded) return undefined;
    draftRef.current.flush();
    const retired = terminalRecovery.retireDrafts(
      session.id,
      bound?.binding,
      draftRef.current.storagePrefix,
    );
    for (const stale of retired) draftRef.current.forget(draftKey(session.id, stale));
    const key = bound?.key;
    const boundValue = bound?.binding;
    if (key !== undefined && boundValue !== undefined) {
      const current = draftRef.current.getCurrent(key);
      // The live draft key still owns this binding's text; dropping the recovered duplicate keeps
      // one saved copy per binding and leaves room in the retired-draft cap.
      if (current !== "")
        for (const entry of terminalRecovery.getSnapshot())
          if (
            entry.kind === "draft" &&
            entry.sessionId === session.id &&
            entry.binding === boundValue &&
            entry.text === current
          )
            terminalRecovery.remove(entry.id);
    }
    return () => {
      if (key === undefined || boundValue === undefined) return;
      const text = draftRef.current.getCurrent(key);
      if (text !== "") terminalRecovery.addDraft(session.id, boundValue, text);
    };
  }, [bound?.binding, bound?.key, session.id, snapshot.loaded]);

  const recovery = <RecoveryList entries={hiddenRecovery} />;

  if (chat === undefined || bound === undefined) {
    const message = snapshot.loaded
      ? (snapshot.items.find((item) => item.kind === "notice" || item.kind === "error")?.text ??
        "The terminal's conversation is not confirmed. Return to the terminal.")
      : "Loading the terminal's conversation…";
    return (
      <section className="flex h-full flex-col items-center justify-center gap-4 overflow-auto p-6">
        <div className="w-full max-w-xl" aria-label="Terminal chat">
          <Alert>
            <AlertDescription>{message}</AlertDescription>
          </Alert>
          {recoveryStorageFailed && (
            <Alert variant="destructive">
              <AlertDescription>{draft.storageNotice}</AlertDescription>
            </Alert>
          )}
          {recovery}
        </div>
      </section>
    );
  }

  const notices: ReactNode[] = [];
  if (recoveryStorageFailed) {
    notices.push(
      <Alert key="storage" variant="destructive">
        <AlertDescription>{draft.storageNotice}</AlertDescription>
      </Alert>,
    );
  }
  if (snapshot.state.transcriptStale === true || !snapshot.live) {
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
  const localRows = attempts
    .filter((attempt) => attempt.binding === binding)
    .map((attempt) => ({
      key: `local:${attempt.id}`,
      content: <AttemptRow entry={attempt} />,
    }));
  const deliveryNotice =
    notices.length === 0 && hiddenRecovery.length === 0 ? undefined : (
      <>
        {notices}
        {recovery}
      </>
    );
  const canSend =
    binding != null &&
    snapshot.live &&
    snapshot.state.externalInputRequired === false &&
    snapshot.state.transcriptStale !== true;

  return (
    <TerminalConversation
      store={chat.store}
      memory={memory}
      snapshot={snapshot}
      draft={boundDraft}
      autoFocus={autoFocus}
      onDraftChange={(update) => draft.change(bound.key, update)}
      files={files}
      agent={session.kind === "shell" ? "opencode" : session.kind}
      canSend={canSend}
      deliveryNotice={deliveryNotice}
      localRows={localRows}
      onSend={async (text, mode, submitted) => {
        let revision: number | undefined;
        const epoch = bindingEpoch.current;
        await chat.send(text, mode, submitted, bound.binding, {
          take: () => {
            revision = draftRef.current.takeIfUnchanged(bound.key, submitted);
            return revision !== undefined;
          },
          restore: () =>
            mounted.current &&
            bindingEpoch.current === epoch &&
            chat.store.getSnapshot().state.terminalBinding === bound.binding &&
            revision !== undefined &&
            draftRef.current.restoreIfUnchanged(bound.key, revision, submitted),
        });
      }}
    />
  );
}

function TerminalConversation({
  store,
  snapshot,
  memory,
  draft,
  onDraftChange,
  autoFocus,
  files,
  agent,
  canSend,
  deliveryNotice,
  localRows,
  onSend,
}: {
  store: ChatStore;
  snapshot: ChatStoreSnapshot;
  memory: ChatTranscriptStore;
  draft: string;
  onDraftChange: Dispatch<SetStateAction<string>>;
  autoFocus: boolean;
  files: ChatFiles;
  agent: AgentKind;
  canSend: boolean;
  deliveryNotice: ReactNode;
  localRows: readonly ChatTimelineLocalRow[];
  onSend: (text: string, mode: ChatSendMode, submitted: string) => Promise<void>;
}) {
  const pane = useChatPane(store, snapshot, memory, autoFocus, draft, onDraftChange);
  const { submission, failure, setFailure } = useChatSubmission();
  const working = snapshot.state.turn === "working";
  const disabled = !canSend || submission.pending || draft.trim() === "";
  const send = () => {
    if (disabled) return;
    setFailure(undefined);
    void submission.run(() => onSend(draft.trim(), working ? "steer" : "prompt", draft));
  };
  return (
    <ChatPane
      pane={pane}
      files={files}
      empty={snapshot.items.length === 0 && localRows.length === 0}
      transcript={
        <ChatTimeline
          {...pane.timelineProps}
          localRows={localRows}
          onRespond={async () => undefined}
          onFailure={setFailure}
        />
      }
    >
      <ChatNotices snapshot={snapshot} failure={failure} deliveryNotice={deliveryNotice} />
      <form
        aria-label="Chat message"
        className="flex flex-col gap-1.5"
        onSubmit={(event) => {
          event.preventDefault();
          send();
        }}
      >
        <ComposerSurface>
          <ChatPrompt
            composerRef={pane.composerRef}
            draft={draft}
            onChange={onDraftChange}
            onEnter={send}
          />
          <ComposerToolbar>
            <ConfirmedModel snapshot={snapshot} agent={agent} variants />{" "}
            <span className="ml-auto flex items-center gap-1">
              {snapshot.state.context !== null && (
                <ChatContextMeter usage={snapshot.state.context} />
              )}
              <Button
                type="submit"
                size="icon-sm"
                aria-label={working ? "Steer" : "Send"}
                disabled={disabled}
                onMouseDown={(event) => event.preventDefault()}
                onClick={(event) => {
                  if (document.activeElement === event.currentTarget) pane.focusComposer();
                }}
              >
                <Icon name="up" />
              </Button>
            </span>
          </ComposerToolbar>
        </ComposerSurface>
      </form>
    </ChatPane>
  );
}
function RecoveryList({ entries }: { entries: readonly TerminalRecoveryEntry[] }) {
  if (entries.length === 0) return null;
  return (
    <section className="mt-3 grid gap-2" aria-label="Recovered terminal messages">
      {entries.map((entry) => (
        <div key={entry.id} className="flex items-center gap-2 text-sm text-muted-foreground">
          <span>Saved text from another conversation</span>
          <RecoveryDetails entry={entry} label="View" showText />
        </div>
      ))}
    </section>
  );
}

function AttemptRow({ entry }: { entry: Extract<TerminalRecoveryEntry, { kind: "attempt" }> }) {
  return (
    <div className="flex flex-col items-end gap-1">
      <article
        aria-label={entry.state === "refused" ? "Message not sent" : "Unconfirmed message"}
        className="max-w-xl rounded-xl bg-layer-01 px-3 py-2 text-sm whitespace-pre-wrap"
      >
        {entry.text}
      </article>
      <div className="flex items-center gap-1 text-xs text-muted-foreground">
        <span>
          {entry.state === "pending"
            ? "Sending…"
            : entry.state === "refused"
              ? "Message not sent"
              : "Not confirmed"}
        </span>
        <RecoveryDetails entry={entry} label="Details" />
      </div>
    </div>
  );
}

function RecoveryDetails({
  entry,
  label,
  showText = false,
}: {
  entry: TerminalRecoveryEntry;
  label: string;
  showText?: boolean;
}) {
  return (
    <Popover>
      <PopoverButton onClick={() => terminalRecovery.refresh()}>{label}</PopoverButton>
      <PopoverContent side="top" align="end">
        {showText && <p className="m-0 text-sm whitespace-pre-wrap">{entry.text}</p>}
        {entry.kind === "attempt" && (
          <div className="text-sm">
            <PopoverDescription>
              {entry.state === "refused"
                ? entry.note
                : "Not confirmed. Check the terminal before sending again."}
            </PopoverDescription>
          </div>
        )}
        <div className="mt-2 flex gap-2">
          <Button type="button" size="sm" variant="outline" onClick={() => void copy(entry.id)}>
            Copy
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => discard(entry)}>
            Discard
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function discard(entry: TerminalRecoveryEntry) {
  if (!terminalRecovery.remove(entry.id)) {
    toast.add({ title: "Discard failed", type: "error", priority: "high" });
    return;
  }
  toast.add({
    title: entry.kind === "attempt" ? "Message discarded" : "Draft discarded",
    timeout: 0,
    actionProps: { children: "Undo", onClick: () => terminalRecovery.restore(entry) },
  });
}

async function copy(id: string): Promise<void> {
  try {
    terminalRecovery.refresh();
    const entry = terminalRecovery.getSnapshot().find((item) => item.id === id);
    if (entry === undefined) throw new Error("recovery copy unavailable");
    await navigator.clipboard.writeText(entry.text);
  } catch {
    toast.add({ title: "Copy failed", type: "error", priority: "high" });
  }
}

function draftKey(sessionId: string, binding: string): string {
  return `terminal:${sessionId}:${binding}`;
}

const NEVER_SUBSCRIBE = () => () => {};
