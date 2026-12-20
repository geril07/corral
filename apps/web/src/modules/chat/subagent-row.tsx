import type { AgentKind } from "@corral/protocol/config";
import type { ChatSubagentDescriptor, ChatSubagentResultItem } from "@corral/protocol/chat";
import type { ReactNode } from "react";
import { useNow } from "../../common/hooks/use-now.ts";
import { activationFromMouse } from "../../common/lib/link-activation.ts";
import {
  AgentIcon,
  Button,
  CompactTooltip,
  DisclosureIcon,
  DropdownMenuItem,
  RowMenu,
} from "../../common/ui/index.ts";
import { formatTurnDuration } from "./chat-duration.ts";
import { useLocalLinks } from "./local-links.tsx";
import { formatMessageTime } from "./chat-timestamp.ts";

export interface SubagentOpenOptions {
  readonly alternate?: boolean | undefined;
}

export type OpenSubagentById = (id: string, options?: SubagentOpenOptions) => void;

export type SubagentStatus = ChatSubagentDescriptor["status"];

/** The one status vocabulary: group member, result row and waiting card read the same words. */
const STATUS_LABEL: Readonly<Record<SubagentStatus, string>> = {
  running: "Running",
  waiting: "Waiting",
  completed: "Completed",
  failed: "Failed",
  canceled: "Canceled",
};

/** A result row reports the outcome in the reference's words: completion is `Finished`. */
const RESULT_LABEL: Readonly<Record<ChatSubagentResultItem["status"], string>> = {
  completed: "Finished",
  failed: "Failed",
  canceled: "Canceled",
};

const ACTIVE: ReadonlySet<SubagentStatus> = new Set<SubagentStatus>(["running", "waiting"]);

function isTerminalStatus(status: SubagentStatus): status is ChatSubagentResultItem["status"] {
  return status === "completed" || status === "failed" || status === "canceled";
}

/** The name a subagent's row shows; a provider that named none gets the role noun. */
export function subagentTitle(subagent: Pick<ChatSubagentDescriptor, "title">): string {
  return subagent.title ?? "Subagent";
}

/**
 * Markdown as the words it stands for, on one line. The server's `resultPreview` strips most
 * markup already; a provider summary or an error message can still arrive as written.
 */
export function plainSubagentPreview(text: string | null | undefined): string | null {
  if (text === null || text === undefined) return null;
  const plain = text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/^[ \t]*[-*+][ \t]+/gmu, "")
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gmu, "")
    .replace(/\*{1,3}|_{2,3}|~~|`{1,3}/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  return plain === "" ? null : plain;
}

export interface SubagentGroupTiming {
  startedAt: number | null;
  /** The latest member's end once every member is terminal; `null` while anyone still works. */
  endedAt: number | null;
  live: boolean;
}

/**
 * T3's group clock (`subagentGroupTiming`): first start to last end, not the sum of parallel runs.
 * An unknown start stays unknown; the parent turn's duration is never borrowed.
 */
export function subagentGroupTiming(
  members: readonly Pick<ChatSubagentDescriptor, "status" | "startedAt" | "endedAt">[],
): SubagentGroupTiming {
  let startedAt: number | null = null;
  let endedAt: number | null = null;
  let live = false;
  for (const member of members) {
    if (member.startedAt !== null && member.startedAt !== undefined) {
      startedAt = startedAt === null ? member.startedAt : Math.min(startedAt, member.startedAt);
    }
    if (ACTIVE.has(member.status)) live = true;
    if (member.endedAt !== null && member.endedAt !== undefined) {
      endedAt = endedAt === null ? member.endedAt : Math.max(endedAt, member.endedAt);
    }
  }
  return { startedAt, endedAt: live ? null : endedAt, live };
}

const BREAKDOWN: ReadonlyArray<{
  key: Exclude<SubagentStatus, "running">;
  word: string;
}> = [
  { key: "waiting", word: "waiting" },
  { key: "completed", word: "done" },
  { key: "failed", word: "failed" },
  { key: "canceled", word: "canceled" },
];

/** `1 working, 1 done`: the reference's breakdown, with a member still running counted first. */
export function summarizeSubagentStatuses(statuses: readonly SubagentStatus[]): string {
  const working = statuses.filter((status) => status === "running").length;
  const parts = working > 0 ? [`${working} working`] : [];
  for (const { key, word } of BREAKDOWN) {
    const count = statuses.filter((status) => status === key).length;
    if (count > 0) parts.push(`${count} ${word}`);
  }
  return parts.join(", ");
}

export function LiveDuration({ startedAt }: { startedAt: number }) {
  const now = useNow(1000);
  return <>{formatTurnDuration(now - startedAt)}</>;
}

/** A member's own clock: ticking while it is active, frozen once it ended. */
function DurationText({ startedAt, endedAt }: { startedAt: number; endedAt: number | null }) {
  if (endedAt === null) return <LiveDuration startedAt={startedAt} />;
  return <>{formatTurnDuration(endedAt - startedAt)}</>;
}

export function StatusLabel({ status }: { status: SubagentStatus }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
      {STATUS_LABEL[status]}
    </span>
  );
}

function StatusAvatar({ kind }: { kind: AgentKind }) {
  return (
    <span
      aria-hidden
      className="relative inline-flex size-6 shrink-0 items-center justify-center rounded-full border border-border bg-muted"
    >
      <AgentIcon kind={kind} size="default" />
    </span>
  );
}

export interface SubagentRowProps {
  title: string;
  status: SubagentStatus;
  kind: AgentKind;
  model?: string | null | undefined;
  startedAt?: number | null | undefined;
  endedAt?: number | null | undefined;
  /** The terminal one-line text under the title; absence falls back to the status. */
  resultPreview?: string | null | undefined;
  /** A group member measures itself; a result row reports its outcome and completion time. */
  variant: "group-member" | "result";
  onOpen?: ((alternate?: boolean) => void) | undefined;
  /** A trailing control that belongs to the row's state, never to its identity. */
  action?: ReactNode | undefined;
}

/**
 * The one subagent row: group member, standalone result and the expanded waiting card.
 * T3's `SubagentTimelineLink` is the reference — provider mark, title kept
 * whole, one line under it, a trailing time, and a chevron only when there is a chat to open.
 */
export function SubagentRow({
  title,
  status,
  kind,
  model,
  startedAt,
  endedAt,
  resultPreview,
  variant,
  onOpen,
  action,
}: SubagentRowProps) {
  const active = ACTIVE.has(status);
  const start = startedAt ?? null;
  const settledEnd = active ? null : (endedAt ?? null);
  const terminal = isTerminalStatus(status);
  const links = useLocalLinks();
  const openLocation = links?.openLocation ?? "beside";
  const statusLabel =
    variant === "result" && terminal ? RESULT_LABEL[status] : STATUS_LABEL[status];
  const detail = (terminal ? plainSubagentPreview(resultPreview) : null) ?? statusLabel;
  const reason = model === null || model === undefined ? statusLabel : `${statusLabel}, ${model}`;
  const content = (
    <>
      <StatusAvatar kind={kind} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-body font-label text-foreground">{title}</span>
        <span
          className={[
            "block truncate text-xs",
            status === "failed" ? "text-destructive" : "text-muted-foreground",
          ].join(" ")}
        >
          {detail}
        </span>
      </span>
      {variant === "result" ? (
        <span data-subagent-trace className="shrink-0 text-xs text-muted-foreground tabular-nums">
          {settledEnd === null ? statusLabel : `${statusLabel} ${formatMessageTime(settledEnd)}`}
        </span>
      ) : start === null || (!active && settledEnd === null) ? null : (
        <span data-subagent-trace className="shrink-0 text-xs text-muted-foreground tabular-nums">
          <DurationText startedAt={start} endedAt={settledEnd} />
        </span>
      )}
      {onOpen !== undefined && <DisclosureIcon open={false} />}
    </>
  );
  const className = "flex w-full min-w-0 items-center gap-2.5 px-2 py-1.5 text-left";
  const row =
    onOpen === undefined ? (
      <CompactTooltip label={title} reason={reason}>
        <div role="group" aria-label={`${title}, ${statusLabel}`} className={className}>
          {content}
        </div>
      </CompactTooltip>
    ) : (
      <RowMenu
        label={`Subagent actions for ${title}`}
        trigger={
          <span className="flex min-w-0 flex-1">
            <CompactTooltip label={title} reason={reason}>
              <Button
                variant="ghost"
                size="subagent"
                layout="navigation"
                aria-label={`${title}, ${statusLabel}`}
                aria-description={model === null || model === undefined ? undefined : model}
                onMouseDown={(event) => {
                  if (event.button === 1) event.preventDefault();
                }}
                onAuxClick={(event) => {
                  if (event.button !== 1) return;
                  event.preventDefault();
                  onOpen(true);
                }}
                onClick={(event) => {
                  if (event.button !== 0) return;
                  const activation = activationFromMouse(event);
                  if (activation === undefined) return;
                  onOpen(activation === "alternate");
                }}
              >
                {content}
              </Button>
            </CompactTooltip>
          </span>
        }
      >
        <DropdownMenuItem onClick={() => onOpen(false)}>Open</DropdownMenuItem>
        <DropdownMenuItem onClick={() => onOpen(true)}>
          {openLocation === "current" ? "Open to side" : "Open in this group"}
        </DropdownMenuItem>
      </RowMenu>
    );
  return action == null ? (
    row
  ) : (
    <div className="flex min-w-0 items-center gap-1">
      <div className="min-w-0 flex-1">{row}</div>
      {action}
    </div>
  );
}

export interface SubagentResultRowProps {
  item: ChatSubagentResultItem;
  onOpen?: OpenSubagentById | undefined;
}

/** One result row, kept in the timeline at its completion moment and never folded away. */
export function SubagentResultRow({ item, onOpen }: SubagentResultRowProps) {
  const open =
    onOpen === undefined
      ? undefined
      : (alternate?: boolean) => onOpen(item.subagentId, alternate ? { alternate: true } : {});
  return (
    <div
      data-item-id={item.id}
      tabIndex={-1}
      className="my-1 rounded-md border border-border bg-layer-01 focus-visible:outline focus-visible:outline-ring"
    >
      <SubagentRow
        variant="result"
        title={subagentTitle(item)}
        status={item.status}
        kind={item.agentKind}
        model={item.model ?? null}
        endedAt={item.endedAt}
        resultPreview={item.resultPreview}
        {...(open === undefined ? {} : { onOpen: open })}
      />
    </div>
  );
}

export interface SubagentGroupCardProps {
  /** The fold's own key: it opens and closes without the parent turn's fold. */
  groupKey: string;
  members: readonly ChatSubagentDescriptor[];
  expanded: boolean;
  onToggle: () => void;
  onOpen?: OpenSubagentById | undefined;
}

/**
 * A turn's subagents as one independent card: overlapping marks and a status breakdown above a
 * single bordered list. Its clock runs from the first start to the last end — or to now while
 * anyone still works — so it keeps ticking after the parent answers (T3's subagent group).
 */
export function SubagentGroupCard({
  groupKey,
  members,
  expanded,
  onToggle,
  onOpen,
}: SubagentGroupCardProps) {
  const timing = subagentGroupTiming(members);
  const count = members.length;
  const title = `${count} ${count === 1 ? "subagent" : "subagents"}`;
  const summary = summarizeSubagentStatuses(members.map((member) => member.status));
  return (
    <div
      className="my-1 overflow-hidden rounded-md border border-border bg-layer-01"
      data-group-key={groupKey}
    >
      {/* One surface, as a settled result row: the card keeps its border and fill in both states;
          opening only adds the rule below the header, so nothing about the card jumps. */}
      <Button
        variant="panel"
        size="subagent"
        layout="navigation"
        aria-expanded={expanded}
        aria-label={title}
        aria-description={summary}
        onClick={onToggle}
      >
        <span aria-hidden className="flex shrink-0 items-center -space-x-1.5">
          {members.slice(0, 3).map((member) => (
            <StatusAvatar key={member.id} kind={member.kind} />
          ))}
          {count > 3 && (
            <span className="relative inline-flex size-6 items-center justify-center rounded-full bg-muted text-xs font-label text-muted-foreground ring-2 ring-background">
              {`+${count - 3}`}
            </span>
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-body font-label text-foreground">{title}</span>
          <span className="block truncate text-xs text-muted-foreground">{summary}</span>
        </span>
        <span
          data-subagent-group-timer
          className="shrink-0 text-xs text-muted-foreground tabular-nums"
        >
          {timing.startedAt === null ? null : timing.live ? (
            <LiveDuration startedAt={timing.startedAt} />
          ) : timing.endedAt === null ? null : (
            formatTurnDuration(timing.endedAt - timing.startedAt)
          )}
        </span>
        <DisclosureIcon open={expanded} />
      </Button>
      {expanded && (
        <div className="divide-y divide-border/60 border-t border-border/60 p-1">
          {members.map((member) => (
            <SubagentRow
              key={member.id}
              variant="group-member"
              title={subagentTitle(member)}
              status={member.status}
              kind={member.kind}
              model={member.model ?? null}
              startedAt={member.startedAt ?? null}
              endedAt={member.endedAt ?? null}
              resultPreview={member.resultPreview}
              {...(onOpen === undefined
                ? {}
                : {
                    onOpen: (alternate?: boolean) =>
                      onOpen(member.id, alternate ? { alternate: true } : {}),
                  })}
            />
          ))}
        </div>
      )}
    </div>
  );
}
