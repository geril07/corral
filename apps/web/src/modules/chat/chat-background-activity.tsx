import { useState, type ReactNode } from "react";
import { Button, DisclosureIcon, Hint, Icon } from "../../common/ui/index.ts";
import { LiveDuration } from "./subagent-row.tsx";

export function BackgroundActivity({
  kind,
  label,
  startedAt,
  action,
  children,
}: {
  kind: "command" | "subagent" | "input";
  label: string;
  startedAt: number;
  action?: ReactNode;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const command = kind === "command";
  return (
    <div className="min-w-0 rounded-lg border border-border bg-layer-01 text-xs text-muted-foreground">
      <div className="flex items-center gap-2 px-2 py-1">
        <Icon name={command ? "terminal" : "clock"} size="row" />
        <span
          className={
            kind === "input" ? "font-medium text-primary-text" : "font-medium text-foreground"
          }
        >
          {command ? "Running" : kind === "input" ? "Waiting on you" : "Waiting"}
        </span>
        <Hint content={label}>
          <span className={`min-w-0 flex-1 truncate ${command ? "font-mono" : ""}`}>{label}</span>
        </Hint>
        <span className="shrink-0 tabular-nums">
          <LiveDuration startedAt={startedAt} />
        </span>
        <div className="flex shrink-0 text-foreground">
          <Button
            size="xs"
            variant="ghost"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            Details
            <DisclosureIcon open={expanded} />
          </Button>
          {action}
        </div>
      </div>
      {expanded && (
        <div className="max-h-40 divide-y divide-border overflow-y-auto border-t border-border p-2">
          {children}
        </div>
      )}
    </div>
  );
}
