import type { ChatStore } from "@corral/client/chat-store";
import type { ChatSubagentDescriptor } from "@corral/protocol/chat";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { subagentTitle } from "./subagent-card.tsx";
import {
  Badge,
  Button,
  ContentLane,
  Icon,
  Popover,
  PopoverButton,
  PopoverContent,
  PopoverTitle,
  StatusGlyph,
} from "../../common/ui/index.ts";
import { ChatTimeline } from "./chat-timeline.tsx";
import { chatTranscriptStore } from "./chat-transcript.ts";
import { LocalLinks, type ChatFiles } from "./local-links.tsx";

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

/** The compact count above the composer; its popover is the whole child list. */
export function SubagentPill({
  subagents,
  onOpen,
}: {
  subagents: readonly ChatSubagentDescriptor[];
  onOpen: (id: string) => void;
}) {
  const running = runningCount(subagents);
  return (
    <div className="w-fit self-start">
      <Popover>
        <PopoverButton aria-label="Subagents">
          <Icon name="agent" />
          <Badge variant="secondary" size="compact">
            Subagents: {subagents.length}
            {running > 0 ? ` · ${running} running` : ""}
          </Badge>
        </PopoverButton>
        <PopoverContent align="start">
          <PopoverTitle>Subagents</PopoverTitle>
          <div className="flex flex-col gap-1 pt-2">
            {subagents.map((subagent) => (
              <Button
                key={subagent.id}
                type="button"
                variant="ghost"
                size="sm"
                layout="navigation"
                aria-label={`${subagentTitle(subagent)}, ${STATUS_LABEL[subagent.status]}`}
                onClick={() => onOpen(subagent.id)}
              >
                <StatusGlyph state={STATUS_STATE[subagent.status]} size="row" />
                <span className="min-w-0 flex-1 truncate text-left">{subagentTitle(subagent)}</span>
                <span className="text-xs text-muted-foreground">
                  {STATUS_LABEL[subagent.status]}
                </span>
              </Button>
            ))}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}

/**
 * One child conversation in the main chat pane: the same renderer as the session transcript, with
 * a back bar instead of a composer. A provider-native child has no send path, so the view is
 * read-only by construction.
 */
export function ChatSubagentView({
  subagent,
  store,
  files,
  onBack,
}: {
  subagent: ChatSubagentDescriptor;
  store: ChatStore;
  files: ChatFiles;
  onBack: () => void;
}) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const [memory] = useState(() => chatTranscriptStore());
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [failure, setFailure] = useState<string>();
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
        </div>
        {failure !== undefined && (
          <p className="m-0 px-3 py-1 text-sm text-destructive" role="alert">
            {failure}
          </p>
        )}
        <div className="min-h-0 min-w-0 flex-1">
          <ChatTimeline
            items={snapshot.items}
            turn={snapshot.state.turn}
            turnStartedAt={snapshot.state.turnStartedAt}
            turnEndedAt={snapshot.state.turnEndedAt}
            waiting={false}
            requestId={undefined}
            memory={memory}
            expanded={expanded}
            onToggleFold={(key) => setExpanded(memory.toggle(key))}
            onRespond={async () => undefined}
            onAnswered={() => undefined}
            onFailure={setFailure}
            onAway={() => undefined}
            hasOlder={snapshot.hasOlder}
            loadingOlder={snapshot.loadingOlder}
            onLoadOlder={() => store.loadOlder()}
          />
        </div>
        {snapshot.failure !== null && (
          <ContentLane>
            <p className="m-0 text-sm text-destructive" role="alert">
              {snapshot.failure.message}
            </p>
          </ContentLane>
        )}
      </div>
    </LocalLinks>
  );
}
