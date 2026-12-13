import { recoveryQueueEntries } from "@corral/client/chat-state";
import type { ChatStoreSnapshot } from "@corral/client/chat-state";
import type { MouseEvent } from "react";
import { Button, IconButton } from "../../common/ui/index.ts";

/**
 * Recovery rows for messages proven not to have been delivered (`undelivered`).
 * Uncertain and boundary-unknown outcomes stay on their transcript item and, while sending is
 * paused with an empty queue, at the Send-button blocked marker instead of duplicating text here.
 */
export function ChatQueueHints({
  snapshot,
  onRestoreUndelivered,
  onDismissUndelivered,
  onRetryQueuedSwitch,
  keepKeyboardInComposer,
}: {
  snapshot: ChatStoreSnapshot;
  onRestoreUndelivered: ((id: string) => Promise<void>) | undefined;
  onDismissUndelivered: ((id: string) => Promise<void>) | undefined;
  onRetryQueuedSwitch: ((id: string) => Promise<void>) | undefined;
  keepKeyboardInComposer: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const entries = recoveryQueueEntries(snapshot.state).filter(
    (entry) => entry.status === "undelivered",
  );
  if (entries.length === 0) return undefined;
  return (
    <div
      role="region"
      aria-label="Not sent"
      tabIndex={0}
      className="chat-message-hints flex flex-col gap-1 focus-visible:outline focus-visible:outline-ring"
    >
      {entries.map((entry) => {
        const fileCount = entry.attachments?.length ?? entry.attachmentIds?.length ?? 0;
        const isSwitch = entry.switchTarget !== undefined;
        return (
          <div key={entry.id} className="flex min-w-0 items-center gap-1.5">
            <p className="m-0 min-w-0 flex-1 whitespace-pre-wrap break-words text-xs text-muted-foreground">
              Not sent: {entry.text}
              {fileCount > 0 ? ` (${fileCount} ${fileCount === 1 ? "file" : "files"})` : ""}
            </p>
            {isSwitch && onRetryQueuedSwitch !== undefined && (
              <Button
                type="button"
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
            {!isSwitch && onRestoreUndelivered !== undefined && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onMouseDown={(event) => event.preventDefault()}
                onClick={(event) => {
                  keepKeyboardInComposer(event);
                  void onRestoreUndelivered(entry.id);
                }}
              >
                Edit in composer
              </Button>
            )}
            {onDismissUndelivered !== undefined && (
              <IconButton
                label={isSwitch ? "Cancel provider switch" : "Dismiss unsent message"}
                icon="close"
                size="icon-micro"
                onMouseDown={(event) => event.preventDefault()}
                onClick={(event) => {
                  keepKeyboardInComposer(event);
                  void onDismissUndelivered(entry.id);
                }}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}
