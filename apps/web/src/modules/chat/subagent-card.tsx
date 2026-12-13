import type { ChatSubagentDescriptor } from "@corral/protocol/chat";
import { Button, Icon, StatusGlyph } from "../../common/ui/index.ts";

const STATUS_LABEL: Readonly<Record<ChatSubagentDescriptor["status"], string>> = {
  running: "Running",
  waiting: "Waiting",
  completed: "Completed",
  failed: "Failed",
  canceled: "Canceled",
};

const STATUS_STATE = {
  running: "working",
  waiting: "blocked",
  completed: "done",
  failed: "error",
  canceled: "idle",
} as const;

/** The name a subagent's row shows; a provider that named none gets the role noun. */
export function subagentTitle(subagent: ChatSubagentDescriptor): string {
  return subagent.title ?? "Subagent";
}

/** One child conversation inside the main transcript, linked to the call that spawned it. */
export function SubagentCard({
  subagent,
  onOpen,
}: {
  subagent: ChatSubagentDescriptor;
  onOpen: (id: string) => void;
}) {
  const title = subagentTitle(subagent);
  const status = STATUS_LABEL[subagent.status];
  return (
    <div className="my-1 w-full">
      <Button
        type="button"
        variant="outline"
        size="sm"
        layout="navigation"
        aria-label={`${title}, ${status}`}
        onClick={() => onOpen(subagent.id)}
      >
        <Icon name="agent" />
        <span className="min-w-0 flex-1 truncate text-left">{title}</span>
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          <StatusGlyph state={STATUS_STATE[subagent.status]} size="row" />
          {status}
        </span>
      </Button>
    </div>
  );
}
