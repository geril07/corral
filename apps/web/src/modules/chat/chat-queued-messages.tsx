import { queuedEntrySendNowState, visibleQueuedEntries } from "@corral/client/chat-state";
import type {
  ChatAttachmentRef,
  ChatQueuedMessage,
  ChatSessionState,
  ChatVariantChoice,
} from "@corral/protocol/chat";
import { useId, useRef, useState } from "react";
import { Button, DisclosureIcon, Hint, IconButton } from "../../common/ui/index.ts";
import { AttachmentThumbnail } from "./chat-attachments.tsx";
import { formatMessageTime } from "./chat-timestamp.ts";
import { thinkingLevelLabel } from "../../common/chat-variants.ts";

/**
 * One row of the visible queue: its server entry, or the text of a legacy `followUp` list that a
 * stream recorded before the queue became the server's. A legacy row has no id to address, so it
 * cannot be sent now, edited or removed.
 */
export interface QueuedMessageRow {
  readonly entry: ChatQueuedMessage;
  readonly addressable: boolean;
}

/** T3 shows three rows before the queue collapses (`QUEUE_VISIBLE_ROWS`). */
const QUEUE_VISIBLE_ROWS = 3;

/**
 * The queue the composer's pending turns come from: strictly `queued` entries, so a message the
 * agent already accepted never doubles its transcript row. `followUp` is read only for a stream
 * that has no `queue` at all.
 */
export function queuedMessageRows(state: ChatSessionState): QueuedMessageRow[] {
  if (state.queue === undefined) {
    return state.followUp.map((text, index) => ({
      entry: { id: `follow-up:${index}`, text, selection: null, status: "queued" },
      addressable: false,
    }));
  }
  return visibleQueuedEntries(state).map((entry) => ({ entry, addressable: true }));
}

/** Why `Send now` is unavailable, in the server's own words (`TurnQueue.sendQueuedNow`). */
function sendNowBlockedReason(
  sendNow: ReturnType<typeof queuedEntrySendNowState>,
  state: ChatSessionState,
): string | undefined {
  if (sendNow.available) return undefined;
  switch (sendNow.reason) {
    case "switch-cannot-steer":
      return "A provider switch cannot be sent as a steer.";
    case "steer-unsupported":
      return "This agent does not support steering a running turn.";
    case "target-mismatch":
      return "Queued message targets a different model or reasoning level than the active turn.";
    case "blocked":
      return state.sendBlocked?.message ?? "Sending is currently blocked.";
    default:
      return undefined;
  }
}

function variantKey(choice: {
  readonly variant?: ChatVariantChoice | undefined;
}): string | undefined {
  const variant = choice.variant;
  if (variant === undefined) return undefined;
  return variant.kind === "default" ? "" : variant.name;
}

/**
 * The model and level a queued row will run on, shown only when it is not what the composer would
 * send now: a queued row keeps the target it captured.
 */
function queuedTargetLabel(entry: ChatQueuedMessage, state: ChatSessionState): string | undefined {
  const choice = entry.switchTarget ?? entry.selection;
  if (choice === null || choice.model === null) return undefined;
  const target = choice.model;
  const active = state.selection;
  const current =
    active !== null && active !== undefined
      ? {
          provider: active.model.provider,
          id: active.model.id,
          level: active.level,
          variant: active.variant === undefined ? undefined : variantKey(active),
        }
      : state.model === null
        ? null
        : {
            provider: state.model.provider,
            id: state.model.id,
            level: state.reasoning,
            variant: state.variant === undefined ? undefined : (state.variant ?? ""),
          };
  if (
    current !== null &&
    current.provider === target.provider &&
    current.id === target.id &&
    current.level === choice.level &&
    current.variant === variantKey(choice)
  ) {
    return undefined;
  }
  const model = state.models.find(
    (candidate) => candidate.id === target.id && candidate.provider === target.provider,
  );
  if (model === undefined) return undefined;
  return [model.name, choice.level === null ? null : thinkingLevelLabel(choice.level)]
    .filter((part): part is string => part !== null)
    .join(" · ");
}

function QueuedAttachments({ attachments }: { attachments: readonly ChatAttachmentRef[] }) {
  if (attachments.length === 0) return null;
  return (
    <span className="flex flex-wrap items-center gap-1">
      {attachments.map((attachment) => (
        <AttachmentThumbnail key={attachment.id} attachment={attachment} />
      ))}
    </span>
  );
}

/**
 * T3's `QueuedRunsControl`: the turns waiting behind this one, right-aligned at the end of the
 * transcript. A row is dashed and unfilled because it has not been sent; its actions are the
 * queue's contract (`Send now`, edit in the composer, remove).
 */
export function ChatQueuedMessages({
  rows,
  state,
  steer,
  editingId,
  onSendNow,
  onEdit,
  onCancelEdit,
  onRemove,
}: {
  rows: readonly QueuedMessageRow[];
  state: ChatSessionState;
  /** The driver's steering capability; `undefined` before the answer keeps the offer. */
  steer: boolean | undefined;
  editingId: string | null;
  onSendNow: (id: string) => Promise<void>;
  onEdit: (entry: ChatQueuedMessage) => void;
  onCancelEdit: () => void;
  onRemove: (id: string) => Promise<void>;
}) {
  const [showAll, setShowAll] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const busyRef = useRef(false);
  const listId = useId();
  if (rows.length === 0) return null;

  const run = async (id: string, action: (id: string) => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusyId(id);
    try {
      await action(id);
    } finally {
      busyRef.current = false;
      setBusyId(null);
    }
  };

  const collapsible = rows.length > QUEUE_VISIBLE_ROWS;
  const visibleRows = collapsible && !showAll ? rows.slice(0, QUEUE_VISIBLE_ROWS - 1) : rows;
  const count = rows.length;
  return (
    <section
      aria-label={`${count} queued ${count === 1 ? "message" : "messages"}`}
      className="flex w-full flex-col gap-2 pb-4"
    >
      <span className="sr-only" aria-live="polite">
        {count} queued
      </span>
      <ol id={listId} className="flex flex-col items-end gap-3">
        {visibleRows.map((row, position) => {
          const { entry } = row;
          const isEditing = editingId === entry.id;
          const sendNow = queuedEntrySendNowState(entry, state, { steer: steer !== false });
          const reason = sendNowBlockedReason(sendNow, state);
          const target = queuedTargetLabel(entry, state);
          return (
            <li
              key={entry.id}
              aria-label={`Queued message ${position + 1} of ${count}, not sent`}
              aria-posinset={position + 1}
              aria-setsize={count}
              aria-current={isEditing ? "true" : undefined}
              className="flex w-full flex-col items-end gap-1"
            >
              <div
                className={[
                  "chat-queued-bubble flex min-w-0 flex-col gap-2 border border-dashed px-3 py-2 text-sm",
                  isEditing ? "border-primary/60" : "border-border-strong",
                ].join(" ")}
              >
                <QueuedAttachments attachments={entry.attachments ?? []} />
                {entry.text.trim() === "" ? null : (
                  <p className="whitespace-pre-wrap break-words text-foreground">{entry.text}</p>
                )}
                {target === undefined ? null : (
                  <Hint content={target}>
                    <span className="self-end text-caption text-muted-foreground">{target}</span>
                  </Hint>
                )}
              </div>
              <div className="flex items-center gap-0.5 pe-1 text-xs text-muted-foreground">
                {entry.acceptedAt === undefined ? null : (
                  <time
                    dateTime={new Date(entry.acceptedAt).toISOString()}
                    className="me-1 tabular-nums"
                  >
                    {formatMessageTime(entry.acceptedAt)}
                  </time>
                )}
                {isEditing ? (
                  <>
                    <span className="px-1 text-foreground">Editing in the composer</span>
                    <IconButton
                      size="icon-xs"
                      icon="close"
                      label="Cancel editing queued message"
                      onPointerDown={(event) => event.preventDefault()}
                      onClick={onCancelEdit}
                    />
                  </>
                ) : row.addressable ? (
                  <>
                    <IconButton
                      label={sendNow.mode === "steer" ? "Steer" : "Send now"}
                      icon={sendNow.mode === "steer" ? "steer" : "up"}
                      size="icon-xs"
                      disabledReason={reason}
                      disabled={busyId !== null}
                      onPointerDown={(event) => event.preventDefault()}
                      onClick={() => void run(entry.id, onSendNow)}
                    />
                    <IconButton
                      label="Edit queued message"
                      icon="edit"
                      size="icon-xs"
                      disabled={busyId !== null}
                      onPointerDown={(event) => event.preventDefault()}
                      onClick={() => onEdit(entry)}
                    />
                    <IconButton
                      label="Remove from queue"
                      icon="close"
                      size="icon-xs"
                      disabled={busyId !== null}
                      onPointerDown={(event) => event.preventDefault()}
                      onClick={() => void run(entry.id, onRemove)}
                    />
                  </>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>
      {collapsible ? (
        <div className="self-end pe-1 text-xs">
          <Button
            size="xs"
            variant="ghost"
            aria-expanded={showAll}
            aria-controls={listId}
            // The toggle belongs to the composer's keyboard: a press must not take it away.
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => setShowAll((value) => !value)}
          >
            {showAll ? "Show fewer" : `Show all ${count} queued`}
            <DisclosureIcon open={showAll} />
          </Button>
        </div>
      ) : null}
    </section>
  );
}
