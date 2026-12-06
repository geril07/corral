import type { ChatStore } from "@corral/client/chat-store";
import type { CorralClient } from "@corral/client/corral-client";
import type { ChatSendMode } from "@corral/protocol/rpc";
import { useCallback, useEffect, useMemo } from "react";

/** How long the native transcript may take to show a message the PTY already accepted. */
const DELIVERY_VISIBLE_MS = 4000;
const POLL_MS = 50;

/**
 * The terminal-backed chat: a read-only store plus one guarded write path through the TUI's PTY.
 * The submitted text leaves the shared draft only after the native transcript shows the user's
 * message, so an unconfirmed or failed delivery leaves it recoverable instead of claiming it
 * arrived.
 */
export function useTerminalChatSession(
  client: CorralClient,
  sessionId: string,
  enabled: boolean,
  onDelivered?: (text: string) => void,
): { store: ChatStore; send: (text: string, mode: ChatSendMode) => Promise<void> } | undefined {
  const store = useMemo(
    () => (enabled ? client.openTerminalChat(sessionId) : undefined),
    [client, enabled, sessionId],
  );
  useEffect(() => () => store?.close(), [store]);
  const send = useCallback(
    async (text: string, _mode: ChatSendMode) => {
      if (store === undefined) return;
      if (store.getSnapshot().state.turn === "working")
        throw new Error("The agent is working; wait or continue in the terminal.");
      const before = userMessageCount(store, text);
      await client.connection.api.terminalChat.send({ sessionId, text });
      try {
        await waitUntil(() => userMessageCount(store, text) > before, DELIVERY_VISIBLE_MS);
        // The view may have been replaced by the terminal since the send began; the draft lives in
        // the workspace, so the confirmation clears it there rather than in an unmounted composer.
        onDelivered?.(text);
      } catch {
        throw new Error(
          "The message was written to the terminal but has not appeared in the conversation yet. Check the terminal before sending again.",
        );
      }
    },
    [client, onDelivered, sessionId, store],
  );
  if (store === undefined) return undefined;
  return { store, send };
}

function userMessageCount(store: ChatStore, text: string): number {
  return store
    .getSnapshot()
    .items.filter((item) => item.kind === "user-message" && item.text === text).length;
}

async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("timed out");
    // oxlint-disable-next-line no-await-in-loop -- the native transcript is the confirmation
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}
