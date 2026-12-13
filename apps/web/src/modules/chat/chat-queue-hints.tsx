import { recoveryQueueEntries } from "@corral/client/chat-state";
import type { ChatStoreSnapshot } from "@corral/client/chat-state";
import { chatVariantMessageFailure, type ChatQueueStatus } from "@corral/protocol/chat";
import type { MouseEvent } from "react";
import { Button, IconButton } from "../../common/ui/index.ts";

/** Only the delivery outcomes that need the user: a queued, sending, accepted or completed row
 * belongs to the queue and the transcript, not to a caption here. */
const recoveryLabels: Partial<Record<ChatQueueStatus, string>> = {
  undelivered: "Not sent",
  uncertain: "Delivery unknown",
  "uncertain-idle": "Delivery unknown",
  "boundary-unknown": "Turn outcome unknown",
  "boundary-unverified": "Turn outcome unknown",
  "accepted-idle": "Turn outcome unknown",
};

/**
 * The delivery recoveries a session still owes the user: a row that was definitely not sent, one
 * whose delivery is unknown, or one whose turn boundary could not be confirmed. Stage 2C redesigns
 * these states; until then they keep their rows, their text and their recovery actions.
 */
export function ChatQueueHints({
  snapshot,
  onCancelQueued,
  onRetryQueuedSwitch,
  keepKeyboardInComposer,
}: {
  snapshot: ChatStoreSnapshot;
  onCancelQueued: ((id: string) => Promise<void>) | undefined;
  onRetryQueuedSwitch: ((id: string) => Promise<void>) | undefined;
  keepKeyboardInComposer: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const entries = recoveryQueueEntries(snapshot.state);
  if (entries.length === 0) return undefined;
  // A confirmed outcome that blocks later turns is the pause the next send has to explain.
  const waitingForBoundary = entries.some(
    (entry) =>
      entry.status === "boundary-unknown" ||
      entry.status === "boundary-unverified" ||
      entry.status === "accepted-idle",
  );
  const labels = [...new Set(entries.map((entry) => recoveryLabels[entry.status] ?? "Queued"))];
  return (
    <div
      role="region"
      aria-label={labels.join(", ")}
      tabIndex={0}
      className="chat-message-hints flex flex-col gap-0.5 focus-visible:outline focus-visible:outline-ring"
    >
      {waitingForBoundary && (
        <p role="status" className="m-0 text-xs text-muted-foreground">
          Waiting for the previous message and turn to be confirmed. Later turns are paused.
        </p>
      )}
      {entries.map((entry) => {
        const fileCount = entry.attachments?.length ?? entry.attachmentIds?.length ?? 0;
        const canCancel =
          entry.status === "undelivered" &&
          entry.switchTarget === undefined &&
          onCancelQueued !== undefined;
        const variant = entry.selection?.variant;
        const variantFailure =
          entry.status === "undelivered" && variant?.kind === "named"
            ? snapshot.items.find(
                (item) =>
                  item.kind === "error" &&
                  item.id === `chat:queue:${entry.id}` &&
                  (item.text === chatVariantMessageFailure(variant.name, "unconfirmed") ||
                    item.text === chatVariantMessageFailure(variant.name, "unavailable")),
              )
            : undefined;
        return (
          <div key={entry.id} className="flex min-w-0 flex-col">
            {variantFailure?.kind === "error" && (
              <p role="status" className="m-0 text-xs text-muted-foreground">
                {variantFailure.text}
              </p>
            )}
            <div className="flex min-w-0 items-start gap-1">
              <p className="m-0 min-w-0 flex-1 whitespace-pre-wrap break-words text-xs text-muted-foreground">
                {recoveryLabels[entry.status]}: {entry.text}
                {fileCount > 0 ? ` (${fileCount} ${fileCount === 1 ? "file" : "files"})` : ""}
              </p>
              {entry.status === "undelivered" &&
                entry.switchTarget !== undefined &&
                onRetryQueuedSwitch !== undefined && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={(event) => {
                      keepKeyboardInComposer(event);
                      void onRetryQueuedSwitch(entry.id);
                    }}
                  >
                    Retry switch
                  </Button>
                )}
              <IconButton
                label="Cancel this queued message"
                tooltip={canCancel ? undefined : (recoveryLabels[entry.status] ?? "Queued")}
                icon="close"
                size="icon-micro"
                disabled={!canCancel}
                focusableWhenDisabled
                onMouseDown={(event) => event.preventDefault()}
                onClick={(event) => {
                  keepKeyboardInComposer(event);
                  void onCancelQueued?.(entry.id);
                }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}
