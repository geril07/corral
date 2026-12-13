import type { ChatStore } from "@corral/client/chat-store";
import { useChatFeedback } from "./chat-feedback.tsx";
import { ChatReadStatus } from "./chat-notices.tsx";
import type { ChatAnswer, ChatSubagentDescriptor } from "@corral/protocol/chat";
import type { ChatSendMode, ChatRespondOutput } from "@corral/protocol/rpc";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useEnterGuard } from "../../common/hooks/use-enter-guard.ts";
import {
  Badge,
  Button,
  ComposerSurface,
  ComposerToolbar,
  ContentLane,
  Icon,
  Popover,
  PopoverButton,
  PopoverContent,
  PopoverTitle,
  StatusGlyph,
  Textarea,
} from "../../common/ui/index.ts";
import { useRequestDock } from "./chat-request.tsx";
import { pendingRequest } from "./chat-rows.ts";
import { ChatTimeline } from "./chat-timeline.tsx";
import { chatTranscriptStore } from "./chat-transcript.ts";
import { LocalLinks, type ChatFiles } from "./local-links.tsx";
import { subagentTitle } from "./subagent-card.tsx";

const STATUS_LABEL: Readonly<Record<ChatSubagentDescriptor["status"], string>> = {
  running: "Running",
  completed: "Completed",
  failed: "Failed",
  canceled: "Canceled",
};

const STATUS_STATE = {
  running: "working",
  completed: "done",
  failed: "error",
  canceled: "idle",
} as const;

function runningCount(subagents: readonly ChatSubagentDescriptor[]): number {
  return subagents.filter((entry) => entry.status === "running").length;
}

function pendingRequestTotal(subagents: readonly ChatSubagentDescriptor[]): number {
  return subagents.reduce((sum, entry) => sum + (entry.pendingRequestCount ?? 0), 0);
}

/** The compact count above the composer; its popover is the whole child list. */
export function SubagentPill({
  subagents,
  onOpen,
}: {
  subagents: readonly ChatSubagentDescriptor[];
  onOpen: (id: string) => void;
}) {
  const running = runningCount(subagents);
  const waiting = pendingRequestTotal(subagents);
  return (
    <div className="w-fit self-start">
      <Popover>
        <PopoverButton aria-label={waiting > 0 ? `Subagents, ${waiting} waiting` : "Subagents"}>
          <Icon name="agent" />
          <Badge variant="secondary" size="compact">
            Subagents: {subagents.length}
            {running > 0 ? ` · ${running} running` : ""}
          </Badge>
          {waiting > 0 && (
            <Badge variant="destructive" size="compact">
              <StatusGlyph state="blocked" size="row" />
              {waiting} waiting
            </Badge>
          )}
        </PopoverButton>
        <PopoverContent align="start">
          <PopoverTitle>Subagents</PopoverTitle>
          <div className="flex flex-col gap-1 pt-2">
            {subagents.map((subagent) => {
              const needsInput = (subagent.pendingRequestCount ?? 0) > 0;
              return (
                <Button
                  key={subagent.id}
                  type="button"
                  variant="ghost"
                  size="sm"
                  layout="navigation"
                  aria-label={`${subagentTitle(subagent)}, ${needsInput ? "Blocked" : STATUS_LABEL[subagent.status]}`}
                  onClick={() => onOpen(subagent.id)}
                >
                  <StatusGlyph
                    state={needsInput ? "blocked" : STATUS_STATE[subagent.status]}
                    size="row"
                  />
                  <span className="min-w-0 flex-1 truncate text-left">
                    {subagentTitle(subagent)}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {needsInput ? "Waiting" : STATUS_LABEL[subagent.status]}
                  </span>
                </Button>
              );
            })}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}

/**
 * One child conversation in the main chat pane: the same renderer as the session transcript, with
 * a back bar. A `provider_native` child is read-only; a `corral_managed` child enables its own
 * composer, Stop button, and interactive `user-request` controls.
 */
export function ChatSubagentView({
  connected,
  sessionId,
  label,
  watching,
  subagent,
  store,
  files,
  onBack,
  onSend,
  onAbort,
  onRespond,
  reveal,
}: {
  connected: boolean;
  sessionId: string;
  label: string | undefined;
  watching: boolean;
  subagent: ChatSubagentDescriptor;
  store: ChatStore;
  files: ChatFiles;
  onBack: () => void;
  onSend?: ((subagentId: string, text: string, mode: ChatSendMode) => Promise<void>) | undefined;
  onAbort?: ((subagentId: string) => Promise<void>) | undefined;
  onRespond?:
    | ((subagentId: string, requestId: string, value: ChatAnswer) => Promise<ChatRespondOutput>)
    | undefined;
  /** A search hit inside this child conversation, loaded and highlighted like the main one. */
  reveal?: { readonly itemId: string; readonly seq: number; readonly nonce: number } | undefined;
}) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const [memory] = useState(() => chatTranscriptStore());
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const report = useChatFeedback();
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [aborting, setAborting] = useState(false);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const guard = useEnterGuard();
  const [timelineReveal, setTimelineReveal] = useState<{ itemId: string; nonce: number }>();
  useEffect(() => {
    if (reveal === undefined) return undefined;
    let cancelled = false;
    void store.loadWindow(reveal.seq).then(() => {
      if (!cancelled) setTimelineReveal({ itemId: reveal.itemId, nonce: reveal.nonce });
    });
    return () => {
      cancelled = true;
    };
  }, [reveal, store]);

  const interactive = subagent.origin === "corral_managed";
  const request = pendingRequest(snapshot.items);
  const working = snapshot.state.turn === "working" || subagent.status === "running";
  const stopping = working && draft.trim() === "";

  const texts = useMemo(
    () => snapshot.items.flatMap((item) => (item.kind === "assistant-message" ? [item.text] : [])),
    [snapshot.items],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      onBack();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onBack]);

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
        <div className="flex items-center gap-2 border-b border-border px-3 py-1.5">
          <Button type="button" variant="ghost" size="sm" onClick={onBack}>
            <Icon name="back" />
            Back to main chat
          </Button>
          <span className="min-w-0 truncate text-sm text-muted-foreground">
            {subagentTitle(subagent)}
          </span>
          {subagent.branch != null && (
            <Badge variant="outline" size="compact" layout="truncate">
              {subagent.branch}
            </Badge>
          )}
        </div>
        <div className="min-h-0 min-w-0 flex-1">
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
            reveal={timelineReveal}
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
        {interactive && (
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
