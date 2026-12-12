import type { ChatStoreSnapshot } from "@corral/client/chat-state";
import {
  chatVariantMessageFailure,
  type ChatQueueStatus,
  type ChatSwitchTarget,
} from "@corral/protocol/chat";
import type { MouseEvent } from "react";
import { Button, IconButton } from "../../common/ui/index.ts";
const queueLabels: Record<ChatQueueStatus, string> = {
  queued: "Queued",
  sending: "Sending",
  accepted: "Accepted",
  undelivered: "Not sent",
  uncertain: "Delivery unknown",
  "uncertain-idle": "Delivery unknown",
  "boundary-unknown": "Turn outcome unknown",
  "boundary-unverified": "Turn outcome unknown",
  "accepted-idle": "Turn outcome unknown",
  completed: "Accepted",
};

export function chatQueueEntries(snapshot: ChatStoreSnapshot) {
  // Every row still in the server's queue is shown with the selection it captured; a stream from
  // before the queue became the server's has only texts, which cannot be addressed for cancelling.
  const queueEntries: Array<{
    id: string | undefined;
    text: string;
    status: ChatQueueStatus;
    variant?: string | undefined;
    switchTarget?: ChatSwitchTarget | undefined;
    attachmentCount: number;
  }> =
    snapshot.state.queue === undefined
      ? snapshot.state.followUp.map((text) => ({
          id: undefined,
          text,
          status: "queued",
          attachmentCount: 0,
        }))
      : snapshot.state.queue
          .filter((entry) => entry.status !== "completed")
          .map((entry) => ({
            id: entry.id,
            text: entry.text,
            status: entry.status,
            variant:
              entry.selection?.variant?.kind === "named" ? entry.selection.variant.name : undefined,
            switchTarget: entry.switchTarget,
            attachmentCount: entry.attachmentIds?.length ?? 0,
          }));
  return queueEntries;
}

export function ChatQueueHints({
  snapshot,
  queueEntries,
  onCancelQueued,
  onRetryQueuedSwitch,
  keepKeyboardInComposer,
}: {
  snapshot: ChatStoreSnapshot;
  queueEntries: ReturnType<typeof chatQueueEntries>;
  onCancelQueued: ((id: string) => Promise<void>) | undefined;
  onRetryQueuedSwitch: ((id: string) => Promise<void>) | undefined;
  keepKeyboardInComposer: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const waitingForDelivery =
    snapshot.state.turn !== "working" &&
    queueEntries.some((entry) => entry.status === "sending" || entry.status === "accepted");
  return snapshot.state.steering.length + queueEntries.length > 0 || waitingForDelivery ? (
    <div
      role="region"
      aria-label={[
        ...new Set([
          ...(snapshot.state.steering.length > 0 ? ["Steering"] : []),
          ...queueEntries.map((entry) => queueLabels[entry.status]),
        ]),
      ].join(", ")}
      tabIndex={0}
      className="chat-message-hints flex flex-col gap-0.5 focus-visible:outline focus-visible:outline-ring"
    >
      {waitingForDelivery && (
        <p role="status" className="m-0 text-xs text-muted-foreground">
          Waiting for the previous message and turn to be confirmed. Later turns are paused.
        </p>
      )}
      {snapshot.state.steering.map((text, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- duplicates are allowed
        <p key={`steer-${index}`} className="m-0 truncate text-xs text-muted-foreground">
          Steering: {text}
        </p>
      ))}
      {queueEntries.map((entry, index) => {
        const canCancel =
          (entry.status === "queued" ||
            (entry.status === "undelivered" && entry.switchTarget === undefined)) &&
          entry.id !== undefined &&
          onCancelQueued !== undefined;
        const variantFailure =
          entry.status === "undelivered" && entry.id !== undefined && entry.variant !== undefined
            ? snapshot.items.find(
                (item) =>
                  item.kind === "error" &&
                  item.id === `chat:queue:${entry.id}` &&
                  (item.text === chatVariantMessageFailure(entry.variant!, "unconfirmed") ||
                    item.text === chatVariantMessageFailure(entry.variant!, "unavailable")),
              )
            : undefined;
        return (
          <div key={entry.id ?? `follow-${index}`} className="flex min-w-0 flex-col">
            {variantFailure?.kind === "error" && (
              <p role="status" className="m-0 text-xs text-muted-foreground">
                {variantFailure.text}
              </p>
            )}
            <div className="flex min-w-0 items-start gap-1">
              <p className="m-0 min-w-0 flex-1 whitespace-pre-wrap break-words text-xs text-muted-foreground">
                {queueLabels[entry.status]}: {entry.text}
                {entry.attachmentCount > 0
                  ? ` (${entry.attachmentCount} ${entry.attachmentCount === 1 ? "file" : "files"})`
                  : ""}
              </p>
              {entry.status === "undelivered" &&
                entry.switchTarget !== undefined &&
                entry.id !== undefined &&
                onRetryQueuedSwitch !== undefined && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={(event) => {
                      keepKeyboardInComposer(event);
                      void onRetryQueuedSwitch(entry.id!);
                    }}
                  >
                    Retry switch
                  </Button>
                )}
              <IconButton
                label="Cancel this queued message"
                tooltip={canCancel ? undefined : queueLabels[entry.status]}
                icon="close"
                size="icon-micro"
                disabled={!canCancel}
                focusableWhenDisabled
                onMouseDown={(event) => event.preventDefault()}
                onClick={(event) => {
                  keepKeyboardInComposer(event);
                  void onCancelQueued?.(entry.id!);
                }}
              />
            </div>
          </div>
        );
      })}
    </div>
  ) : undefined;
}
