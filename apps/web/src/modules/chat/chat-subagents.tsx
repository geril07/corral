import { useSearchWindow, type SearchJump } from "./chat-find.ts";
import type { ChatStore } from "@corral/client/chat-store";
import { useChatFeedback } from "./chat-feedback.tsx";
import { ChatReadStatus } from "./chat-notices.tsx";
import type { ChatAnswer, ChatSubagentDescriptor } from "@corral/protocol/chat";
import type { ChatSendMode, ChatRespondOutput } from "@corral/protocol/rpc";
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useEnterGuard } from "../../common/hooks/use-enter-guard.ts";
import {
  Button,
  ComposerSurface,
  ComposerToolbar,
  ContentLane,
  Icon,
  DisclosureIcon,
  Textarea,
} from "../../common/ui/index.ts";
import { useRequestDock } from "./chat-request.tsx";
import { pendingRequest } from "./chat-rows.ts";
import { ChatTimeline } from "./chat-timeline.tsx";
import { chatTranscriptStore } from "./chat-transcript.ts";
import { LocalLinks, type ChatFiles } from "./local-links.tsx";
import { LiveDuration, SubagentRow, subagentTitle } from "./subagent-row.tsx";

export function ChatSubagentView({
  connected,
  sessionId,
  label,
  watching,
  subagent,
  store,
  files,
  onSend,
  onAbort,
  onRespond,
  reveal,
  autoFocus = false,
}: {
  connected: boolean;
  sessionId: string;
  label: string | undefined;
  watching: boolean;
  subagent: ChatSubagentDescriptor;
  store: ChatStore;
  files: ChatFiles;
  onSend?: ((subagentId: string, text: string, mode: ChatSendMode) => Promise<void>) | undefined;
  onAbort?: ((subagentId: string) => Promise<void>) | undefined;
  onRespond?:
    | ((subagentId: string, requestId: string, value: ChatAnswer) => Promise<ChatRespondOutput>)
    | undefined;
  /** A search hit inside this child conversation, loaded and highlighted like the main one. */
  reveal?: SearchJump | undefined;
  /** The tab that opened here takes the keyboard, so a pointer click never leaves it on the strip. */
  autoFocus?: boolean | undefined;
}) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const [memory] = useState(() => chatTranscriptStore());
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const report = useChatFeedback();
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [aborting, setAborting] = useState(false);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const guard = useEnterGuard();
  // The child may arrive after the tab does; the first render that has a target takes the
  // keyboard, so a click on the tab never leaves focus (or its ring) on the strip.
  const tookFocus = useRef(false);
  useLayoutEffect(() => {
    if (!autoFocus || tookFocus.current) return;
    const target = composerRef.current ?? transcriptRef.current;
    if (target === null) return;
    tookFocus.current = true;
    target.focus({ preventScroll: true });
  });
  useSearchWindow(store, snapshot, reveal);

  const interactive = subagent.origin === "corral_managed";
  const request = pendingRequest(snapshot.items);
  const working = snapshot.state.turn === "working" || subagent.status === "running";
  const stopping = working && draft.trim() === "";

  const texts = useMemo(
    () => snapshot.items.flatMap((item) => (item.kind === "assistant-message" ? [item.text] : [])),
    [snapshot.items],
  );

  const handleSend = useCallback(
    async (mode: ChatSendMode) => {
      const text = draft.trim();
      if (!connected || !interactive || onSend === undefined || text === "" || sending) return;
      setSending(true);

      try {
        await onSend(subagent.id, text, mode);
        setDraft("");
      } catch (error) {
        report("send message", error, `send:${subagent.id}`);
      } finally {
        setSending(false);
      }
    },
    [connected, report, draft, interactive, onSend, sending, subagent.id],
  );

  const handleAbort = useCallback(async () => {
    if (!interactive || onAbort === undefined || aborting) return;
    setAborting(true);

    try {
      await onAbort(subagent.id);
    } catch (error) {
      report("stop turn", error, `abort:${subagent.id}`);
    } finally {
      setAborting(false);
    }
  }, [report, aborting, interactive, onAbort, subagent.id]);

  const handleRespond = useCallback(
    async (requestId: string, value: ChatAnswer) => {
      if (!interactive || onRespond === undefined) throw new Error("No active subagent");

      return onRespond(subagent.id, requestId, value);
    },
    [interactive, onRespond, subagent.id],
  );

  const focusComposerAfterAnswer = useCallback(() => {
    composerRef.current?.focus();
  }, []);

  const dock = useRequestDock(
    interactive ? snapshot.items : [],
    handleRespond,
    () => {
      store.setWatching(false);
      store.setWatching(true);
    },
    sending,
    focusComposerAfterAnswer,
  );
  return (
    <LocalLinks files={files} texts={texts}>
      <div className="flex h-full min-h-0 flex-col">
        <div ref={transcriptRef} tabIndex={-1} className="min-h-0 min-w-0 flex-1 outline-none">
          <ChatTimeline
            items={snapshot.items}
            turn={snapshot.state.turn}
            turnStartedAt={snapshot.state.turnStartedAt}
            turnEndedAt={snapshot.state.turnEndedAt}
            waiting={request !== undefined}
            memory={memory}
            expanded={expanded}
            onToggleFold={(key) => setExpanded(memory.toggle(key))}
            onAway={() => undefined}
            hasOlder={snapshot.hasOlder}
            loadingOlder={snapshot.loadingOlder}
            onLoadOlder={() => store.loadOlder()}
            alignEnd={false}
            reveal={reveal}
          />
        </div>
        <ChatReadStatus
          snapshot={snapshot}
          store={store}
          connected={connected}
          sessionId={sessionId}
          label={label}
          onRefresh={
            watching
              ? () => {
                  store.setWatching(false);
                  store.setWatching(true);
                }
              : undefined
          }
        />
        {interactive && !snapshot.failure && (
          <div className="chat-composer-dock flex justify-center pt-2 pb-3">
            <ContentLane className="gap-2">
              <form
                aria-label="Subagent message"
                className="flex flex-col gap-1.5"
                onSubmit={(event) => {
                  event.preventDefault();
                  void handleSend(working ? "steer" : "prompt");
                }}
              >
                <span className="truncate text-xs text-muted-foreground">
                  To: {subagentTitle(subagent)}
                  {subagent.branch ? ` · ${subagent.branch}` : null}
                </span>
                <ComposerSurface>
                  {dock.content}
                  <Textarea
                    frame="composer"
                    ref={composerRef}
                    layout="chat"
                    aria-label="Message"
                    placeholder="Ask anything…"
                    rows={2}
                    spellCheck={false}
                    value={draft}
                    onChange={(event) => {
                      dock.typed();
                      setDraft(event.target.value);
                    }}
                    onCompositionStart={() => {
                      dock.setComposing(true);
                      guard.start();
                    }}
                    onCompositionEnd={() => {
                      dock.setComposing(false);
                      guard.end();
                    }}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter") {
                        guard.noteKey(event.key);
                        return;
                      }
                      if (guard.isComposition(event)) {
                        guard.consume();
                        event.preventDefault();
                        return;
                      }
                      if (event.shiftKey) return;
                      event.preventDefault();
                      void handleSend(working ? "steer" : "prompt");
                    }}
                  />
                  <ComposerToolbar busy={aborting}>
                    <span className="ml-auto flex items-center gap-1">
                      {stopping && onAbort !== undefined ? (
                        <Button
                          type="button"
                          size="icon-sm"
                          aria-label={aborting ? "Stopping…" : "Stop"}
                          disabled={aborting}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => void handleAbort()}
                        >
                          <Icon name="stop" />
                        </Button>
                      ) : (
                        <Button
                          type="submit"
                          size="icon-sm"
                          aria-label={working ? "Steer" : "Send"}
                          disabled={
                            !connected || onSend === undefined || draft.trim() === "" || sending
                          }
                          onMouseDown={(event) => event.preventDefault()}
                        >
                          <Icon name="up" />
                        </Button>
                      )}
                    </span>
                  </ComposerToolbar>
                </ComposerSurface>
              </form>
            </ContentLane>
          </div>
        )}
      </div>
    </LocalLinks>
  );
}

function StopMember({ id, abort }: { id: string; abort: (id: string) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const report = useChatFeedback();
  async function stop() {
    if (busy) return;
    setBusy(true);
    try {
      await abort(id);
    } catch (error) {
      report("stop turn", error, `abort:${id}`);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Button size="xs" variant="outline" disabled={busy} onClick={() => void stop()}>
      Stop
    </Button>
  );
}

export function WaitingCard({
  members,
  startedAt,
  onOpen,
  onAbort,
}: {
  members: readonly ChatSubagentDescriptor[];
  startedAt: number;
  onOpen: ((id: string) => void) | undefined;
  onAbort: ((id: string) => Promise<void>) | undefined;
}) {
  const [expanded, setExpanded] = useState(false);
  const first = members[0];
  if (!first) return null;
  const title =
    members.length === 1
      ? `Waiting for ${subagentTitle(first)}`
      : `Waiting for ${members.length} subagents`;
  return (
    <div className="min-w-0 rounded-md border border-border bg-layer-01 p-1">
      <Button
        variant="ghost"
        size="subagent"
        layout="navigation"
        aria-label={title}
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <span className="size-2 shrink-0 rounded-full bg-status-blocked" />
        <span className="min-w-0 flex-1 truncate text-body">{title}</span>
        <span className="text-xs tabular-nums">
          <LiveDuration startedAt={startedAt} />
        </span>
        <DisclosureIcon open={expanded} />
      </Button>
      {expanded && (
        <div className="max-h-40 divide-y divide-border/60 overflow-y-auto border-t border-border">
          {members.map((agent) => (
            <SubagentRow
              key={agent.id}
              variant="group-member"
              title={subagentTitle(agent)}
              kind={agent.kind}
              status={agent.status}
              model={agent.model}
              startedAt={agent.startedAt}
              onOpen={onOpen && (() => onOpen(agent.id))}
              action={
                agent.stoppable === true && agent.origin === "corral_managed" && onAbort ? (
                  <StopMember id={agent.id} abort={onAbort} />
                ) : null
              }
            />
          ))}
        </div>
      )}
    </div>
  );
}
