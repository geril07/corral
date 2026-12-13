import { useSearchWindow, type SearchJump } from "./chat-find.ts";
import type { ChatStore } from "@corral/client/chat-store";
import { useChatFeedback } from "./chat-feedback.tsx";
import { ChatReadStatus } from "./chat-notices.tsx";
import type { ChatAnswer, ChatSubagentDescriptor } from "@corral/protocol/chat";
import type { ChatSendMode, ChatRespondOutput } from "@corral/protocol/rpc";
import {
  useCallback,
  type ReactNode,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { overlayOwnsKeyboard } from "../../common/focus/index.ts";
import { useEnterGuard } from "../../common/hooks/use-enter-guard.ts";
import {
  Badge,
  Button,
  ComposerSurface,
  ComposerToolbar,
  ContentLane,
  Icon,
  IconButton,
  DisclosureIcon,
  Textarea,
} from "../../common/ui/index.ts";
import { useRequestDock } from "./chat-request.tsx";
import { pendingRequest } from "./chat-rows.ts";
import { ChatTimeline } from "./chat-timeline.tsx";
import { chatTranscriptStore } from "./chat-transcript.ts";
import { LocalLinks, type ChatFiles } from "./local-links.tsx";
import { LiveDuration, SubagentRow, StatusLabel, subagentTitle } from "./subagent-row.tsx";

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
        {!interactive && (
          <div className="px-3 py-1 text-xs text-muted-foreground">
            Read-only · Provider-managed subagent
          </div>
        )}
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
      ? `Waiting · ${subagentTitle(first)}`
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

function orderedAgents(agents: readonly ChatSubagentDescriptor[]) {
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  const children = new Map<string | null, ChatSubagentDescriptor[]>();
  for (const agent of agents) {
    const parent =
      agent.origin === "provider_native" &&
      agent.kind === "opencode" &&
      agent.parentSubagentId !== null
        ? byId.get(agent.parentSubagentId)
        : undefined;
    const key = parent?.origin === "provider_native" ? parent.id : null;
    const siblings = children.get(key) ?? [];
    siblings.push(agent);
    children.set(key, siblings);
  }
  const rows: { agent: ChatSubagentDescriptor; depth: number; context: string }[] = [];
  const identities = new Map<string, number>();
  const seen = new Set<string>();
  function visit(agent: ChatSubagentDescriptor, depth: number, parent?: ChatSubagentDescriptor) {
    if (seen.has(agent.id)) return;
    seen.add(agent.id);
    const context = [
      agent.kind,
      parent && subagentTitle(parent),
      agent.branch,
      agent.subtitle !== agent.branch && agent.subtitle,
    ]
      .filter(Boolean)
      .join(" · ");
    const identity = JSON.stringify([subagentTitle(agent), context]);
    const occurrence = (identities.get(identity) ?? 0) + 1;
    identities.set(identity, occurrence);
    rows.push({
      agent,
      depth,
      context: occurrence === 1 ? context : `#${occurrence} · ${context}`,
    });
    for (const child of children.get(agent.id) ?? []) visit(child, Math.min(depth + 1, 3), agent);
  }
  for (const root of children.get(null) ?? []) visit(root, 0);
  for (const agent of agents) visit(agent, 0);
  return rows;
}

export function SubagentsPanel({
  panel,
  agents,
  selected,
  detail,
  onOpen,
  onBack,
  onClose,
  children,
}: {
  panel: React.RefObject<HTMLElement | null>;
  agents: readonly ChatSubagentDescriptor[];
  selected: ChatSubagentDescriptor | undefined;
  detail: boolean;
  onOpen: (id: string) => void;
  onBack: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <aside
      ref={panel}
      data-subagents-panel
      tabIndex={-1}
      aria-label="Subagents"
      className="flex h-full min-h-0 w-1/2 min-w-0 max-w-xl flex-col border-l border-border focus-visible:outline focus-visible:-outline-offset-1 focus-visible:outline-ring"
      onKeyDown={(event) => {
        if (
          event.key !== "Escape" ||
          event.defaultPrevented ||
          event.nativeEvent.isComposing ||
          !(event.target instanceof Node) ||
          !event.currentTarget.contains(event.target) ||
          overlayOwnsKeyboard(document) ||
          event.currentTarget.querySelector('[aria-haspopup][aria-expanded="true"]')
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
    >
      <div className="flex min-w-0 items-center gap-1 border-b border-border px-2 py-1.5">
        {detail && <IconButton label="Back to list" icon="back" size="icon-xs" onClick={onBack} />}
        <span className="min-w-0 flex-1 truncate text-sm font-label">
          {selected ? subagentTitle(selected) : "Subagents"}
        </span>
        {selected && <StatusLabel status={selected.status} />}
        {selected?.branch != null && (
          <div className="min-w-0 max-w-1/3 truncate">
            <Badge variant="outline" size="compact" layout="truncate">
              {selected.branch}
            </Badge>
          </div>
        )}
        <IconButton label="Close subagents" icon="close" size="icon-xs" onClick={onClose} />
      </div>
      {detail ? (
        <div className="min-h-0 flex-1">
          {children ?? (
            <p role="status" className="p-3 text-sm">
              Subagent unavailable
            </p>
          )}
        </div>
      ) : (
        <ul className="min-h-0 overflow-y-auto p-1.5">
          {agents.length === 0 && (
            <li className="p-2 text-sm text-muted-foreground">No subagents yet</li>
          )}
          {orderedAgents(agents).map(({ agent, depth, context }) => (
            <li key={agent.id} className={["", "ps-4", "ps-8", "ps-12"][depth]}>
              <Button
                variant="ghost"
                size="subagent"
                layout="navigation"
                onClick={() => onOpen(agent.id)}
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-body font-label">
                    {subagentTitle(agent)}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">{context}</span>
                </span>
                <StatusLabel status={agent.status} />
                <DisclosureIcon open={false} />
              </Button>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}
