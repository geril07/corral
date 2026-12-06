import type { ChatStore } from "@corral/client/chat-store";
import type { CorralClient } from "@corral/client/corral-client";
import { terminalChatRefusal } from "@corral/client/rpc-errors";
import type { ChatSendMode } from "@corral/protocol/rpc";
import { useCallback, useEffect, useMemo } from "react";

/** How long the transcript may take to show a message the PTY already accepted. */
const DELIVERY_VISIBLE_MS = 4000;
const POLL_MS = 50;

/** A send attempt that outlives the composer. Bound to the conversation it was written to. */
export interface TerminalSubmission {
  id: string;
  sessionId: string;
  binding: string;
  text: string;
  /** How many identical user messages the transcript held before this attempt was written. */
  before: number;
  state: "pending" | "uncertain";
  note: string;
}

export interface TerminalSubmissionActions {
  add(submission: TerminalSubmission): void;
  update(id: string, patch: Partial<Pick<TerminalSubmission, "state" | "note">>): void;
  remove(id: string): void;
}

/**
 * The terminal-backed chat: a read-only store plus one guarded write path through the TUI's PTY.
 * The send owner clears only the submitted draft, once, and records the attempt against the
 * binding it was written to. Transcript text matching is a display hint, not delivery proof:
 * a match removes the record, while a timeout leaves an honest recoverable warning.
 */
export function useTerminalChatSession(
  client: CorralClient,
  sessionId: string,
  enabled: boolean,
  options: {
    submissions: TerminalSubmissionActions;
    onDraftCleared(binding: string, submitted: string): void;
  },
):
  | {
      store: ChatStore;
      send: (text: string, mode: ChatSendMode, submitted: string) => Promise<void>;
    }
  | undefined {
  const store = useMemo(
    () => (enabled ? client.openTerminalChat(sessionId) : undefined),
    [client, enabled, sessionId],
  );
  useEffect(() => () => store?.close(), [store]);
  const send = useCallback(
    async (text: string, _mode: ChatSendMode, submitted: string) => {
      if (store === undefined) return;
      const snapshot = store.getSnapshot();
      const binding = snapshot.state.terminalBinding;
      if (binding === null || binding === undefined)
        throw new Error("The terminal's conversation is not confirmed. Use the terminal.");
      if (snapshot.state.externalInputRequired !== false)
        throw new Error("The terminal is waiting for input. Use the terminal.");
      if (snapshot.state.turn === "working")
        throw new Error("The agent is working; wait or continue in the terminal.");
      const before = userMessageCount(store, text);
      const id = crypto.randomUUID();
      options.submissions.add({
        id,
        sessionId,
        binding,
        text,
        before,
        state: "pending",
        note: "Sending through the terminal…",
      });
      try {
        await client.connection.api.terminalChat.send({ sessionId, text, binding });
      } catch (error) {
        const refusal = terminalChatRefusal(error);
        if (refusal?.uncertain === true)
          options.submissions.update(id, { state: "uncertain", note: refusal.message });
        else options.submissions.remove(id);
        throw error;
      }
      // The one owner of the draft clears it after the PTY accepted the text, using the exact
      // draft that was submitted; text typed after it stays.
      options.onDraftCleared(binding, submitted);
      options.submissions.update(id, {
        state: "pending",
        note: "Waiting for the conversation to show the message.",
      });
      void followSubmission(store, id, binding, text, before, options.submissions);
    },
    [client, options, sessionId, store],
  );
  if (store === undefined) return undefined;
  return { store, send };
}

/** Follows one attempt until the transcript shows it or the state becomes honestly uncertain. */
async function followSubmission(
  store: ChatStore,
  id: string,
  binding: string,
  text: string,
  before: number,
  submissions: TerminalSubmissionActions,
): Promise<void> {
  const deadline = Date.now() + DELIVERY_VISIBLE_MS;
  while (Date.now() < deadline) {
    const snapshot = store.getSnapshot();
    if (snapshot.state.terminalBinding !== binding) {
      submissions.update(id, {
        state: "uncertain",
        note: "The terminal moved to another conversation before this message appeared. Check the terminal before sending again.",
      });
      return;
    }
    if (userMessageCount(store, text) > before) {
      submissions.remove(id);
      return;
    }
    // oxlint-disable-next-line no-await-in-loop -- the transcript is the display hint
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  submissions.update(id, {
    state: "uncertain",
    note: "The message may have been submitted but has not appeared in the conversation yet. Check the terminal before sending again.",
  });
}

function userMessageCount(store: ChatStore, text: string): number {
  return store
    .getSnapshot()
    .items.filter((item) => item.kind === "user-message" && item.text === text).length;
}
