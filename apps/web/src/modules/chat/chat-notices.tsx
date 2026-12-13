import type { ChatStoreSnapshot } from "@corral/client/chat-state";
import type { ChatStore } from "@corral/client/chat-store";
import { describeChatError } from "@corral/client/rpc-errors";
import { useEffect, useState } from "react";
import { Button, toast } from "../../common/ui/index.ts";
import { useChatFeedback } from "./chat-feedback.tsx";

export function ChatReadStatus({
  snapshot,
  store,
  connected,
  sessionId,
  label,
  onRefresh,
}: {
  snapshot: ChatStoreSnapshot;
  store: ChatStore;
  connected: boolean;
  sessionId: string;
  label: string | undefined;
  onRefresh: (() => void) | undefined;
}) {
  const report = useChatFeedback();
  const [reading, setReading] = useState(false);
  const older = snapshot.olderFailure;
  useEffect(() => {
    if (!connected || !older) return undefined;
    const id = `chat-older:${sessionId}`;
    const problem = describeChatError(older.message, { operation: "load older messages" });
    toast.add({
      id,
      type: "error",
      title: problem.title,
      description: label ? `${label} · ${problem.description}` : problem.description,
      ...(older.code === "FORBIDDEN" || older.code === "UNAUTHORIZED"
        ? {}
        : {
            actionProps: {
              children: "Retry",
              onClick: () => {
                if (store.getSnapshot().olderFailure === older) void store.loadOlder();
              },
            },
          }),
    });
    return () => toast.close(id);
  }, [connected, older, store, sessionId, label]);
  const { failure, live, loaded } = snapshot;
  if (!connected || live || !failure) return null;
  const retry = async () => {
    setReading(true);
    try {
      if (onRefresh) onRefresh();
      else await store.reloadHistory();
    } catch (error) {
      report("reload chat", error);
    } finally {
      setReading(false);
    }
  };
  return (
    <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
      <strong>{loaded ? "Chat may be out of date" : "Could not load chat history"}</strong>
      <span>{describeChatError(failure.message, { operation: "read chat" }).description}</span>
      {failure.code !== "FORBIDDEN" &&
        failure.code !== "UNAUTHORIZED" &&
        failure.reason !== "no-driver" && (
          <Button size="xs" variant="outline" disabled={reading} onClick={() => void retry()}>
            Retry
          </Button>
        )}
    </div>
  );
}
