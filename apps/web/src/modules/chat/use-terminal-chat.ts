import type { ChatStore } from "@corral/client/chat-store";
import type { CorralClient } from "@corral/client/corral-client";
import { terminalChatRefusal } from "@corral/client/rpc-errors";
import type { ChatSendMode } from "@corral/protocol/rpc";
import { useCallback, useEffect, useMemo } from "react";

/** A send attempt that outlives the composer. Bound to the conversation it was written to. */
export interface TerminalSubmission {
  id: string;
  sessionId: string;
  binding: string;
  text: string;
  state: "pending" | "uncertain" | "refused";
  note: string;
}

export interface TerminalSubmissionActions {
  add(submission: TerminalSubmission): "stored" | "full" | "storage-failed";
  update(id: string, patch: Partial<Pick<TerminalSubmission, "state" | "note">>): void;
  remove(id: string): void;
}

/**
 * The terminal-backed chat: a read-only store plus one guarded write path through the TUI's PTY.
 * Equal transcript text cannot identify which client submitted it, so only the server's own
 * guarded write and Enter handoff can end a send record; everything else stays recoverable.
 */
export function useTerminalChatSession(
  client: CorralClient,
  sessionId: string,
  enabled: boolean,
  options: {
    submissions: TerminalSubmissionActions;
  },
):
  | {
      store: ChatStore;
      send: (
        text: string,
        mode: ChatSendMode,
        submitted: string,
        renderedBinding: string,
        draft: { take(): boolean; restore(): boolean },
      ) => Promise<void>;
    }
  | undefined {
  const store = useMemo(
    () => (enabled ? client.openTerminalChat(sessionId) : undefined),
    [client, enabled, sessionId],
  );
  useEffect(() => () => store?.close(), [store]);
  const send = useCallback(
    async (
      text: string,
      _mode: ChatSendMode,
      submitted: string,
      renderedBinding: string,
      draft: { take(): boolean; restore(): boolean },
    ) => {
      if (store === undefined) return;
      const snapshot = store.getSnapshot();
      // The binding is the one the composer was rendered with, never the store's latest: a view
      // that has moved to another conversation must refuse this draft, not submit it there.
      if (snapshot.state.terminalBinding !== renderedBinding)
        throw new Error("The terminal's conversation changed. The message was not sent.");
      if (!snapshot.live || snapshot.state.externalInputRequired !== false)
        throw new Error("The terminal's conversation is not confirmed. Use the terminal.");
      if (snapshot.state.turn === "working")
        throw new Error("The agent is working; wait or continue in the terminal.");
      const id = crypto.randomUUID();
      const reservation = options.submissions.add({
        id,
        sessionId,
        binding: renderedBinding,
        text: submitted,
        state: "pending",
        note: "Sending through the terminal…",
      });
      if (reservation === "full")
        throw new Error("Message not sent. Discard a saved recovery copy before sending again.");
      if (reservation === "storage-failed")
        throw new Error(
          "Message not sent. Recovery storage is unavailable; copy your draft before continuing.",
        );
      if (!draft.take()) {
        options.submissions.remove(id);
        throw new Error("Message not sent. The draft changed or could not be saved.");
      }
      try {
        await client.connection.api.terminalChat.send({
          sessionId,
          text,
          binding: renderedBinding,
        });
      } catch (error) {
        const refusal = terminalChatRefusal(error);
        if (refusal !== undefined && !refusal.uncertain) {
          // Only a refusal the server reached before the PTY write is definitive. Any other
          // failure could have crossed the write and Enter, so the text stays recoverable.
          if (draft.restore()) options.submissions.remove(id);
          else options.submissions.update(id, { state: "refused", note: refusal.message });
        } else {
          options.submissions.update(id, {
            state: "uncertain",
            note:
              refusal?.message ??
              "The connection dropped before the terminal confirmed delivery. Check the terminal before sending again.",
          });
        }
        throw error;
      }
      // The server resolves only after the guarded write and its single Enter, so a clean resolve
      // is an accepted handoff rather than a guess: it leaves no unconfirmed row to clean up.
      options.submissions.remove(id);
    },
    [client, options, sessionId, store],
  );
  if (store === undefined) return undefined;
  return { store, send };
}
