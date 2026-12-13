import type { ChatStore } from "@corral/client/chat-store";
import type { CorralClient } from "@corral/client/corral-client";
import { createChatAttachmentClient } from "@corral/client/chat-attachments";
import type {
  ChatAnswer,
  ChatModelRef,
  ChatRememberedChoice,
  ChatSwitchTarget,
  ChatVariantChoice,
} from "@corral/protocol/chat";
import type {
  ChatRespondOutput,
  ChatDeclinePermissionsOutput,
  ChatForkOutput,
  ChatRewindOutput,
  ChatSendMode,
  ChatSendQueuedNowOutput,
  ChatCancelQueuedOutput,
  Session,
} from "@corral/protocol/rpc";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ChatAttachmentApi } from "./chat-attachments.tsx";
import type { QueuedEdit, QueuedEditInput } from "./use-queued-edit.ts";

export type SubagentPanel = "closed" | "list" | { subagentId: string };

export interface ChatSessionHandle {
  store: ChatStore;
  send: (text: string, mode: ChatSendMode) => Promise<void>;
  /** Removes one not-yet-sent queue row; the answer says whether it could still be removed. */
  cancelQueued: (id: string) => Promise<ChatCancelQueuedOutput>;
  /** Replaces one queued row in place, keeping its order, target and accepted time. */
  editQueued: QueuedEdit;
  /** Dispatches one queued row now, steering or starting its own turn. */
  sendQueuedNow: (id: string) => Promise<ChatSendQueuedNowOutput>;
  /** Explicitly retries an undelivered provider-switch row with its captured payload. */
  retryQueuedSwitch: (id: string) => Promise<void>;
  /** True while this session's abort RPC is pending, from the button, prefix or palette. */
  aborting: boolean;
  abort: () => Promise<void>;
  /** Restarts the live watch after `chat.reload` replaced the server's frontend under it. */
  refresh: () => void;
  declinePermissions: (requestIds: string[]) => Promise<ChatDeclinePermissionsOutput>;
  respond: (requestId: string, value: ChatAnswer) => Promise<ChatRespondOutput>;
  /** Runs the session on another model from its `models` list. */
  setModel: (
    model: ChatModelRef,
    level?: string,
    variant?: ChatVariantChoice,
    expectedMemory?: ChatRememberedChoice,
  ) => Promise<void>;
  /** Sets the reasoning level to one from `reasoningLevels`. */
  setReasoning: (level: string) => Promise<void>;
  /** Switches providers on the next turn (or queues behind a working turn). */
  switchProvider: (
    target: ChatSwitchTarget,
    text: string,
    mode?: ChatSendMode,
    attachmentIds?: string[],
  ) => Promise<void>;
  /** Same-session attachment upload and timeline preview. */
  attachments: ChatAttachmentApi;
  /** Retries a failed provider-switch cutover without duplicating the handoff wrapper. */
  retrySwitch: () => Promise<void>;
  /** Sends the first turn a definite pre-dispatch failure kept, on the same or a new target. */
  retryFirstTurn: (target?: ChatSwitchTarget) => Promise<void>;
  panel: SubagentPanel;
  subagentStore: ChatStore | undefined;
  setPanel: (panel: SubagentPanel) => void;
  sendSubagent: (subagentId: string, text: string, mode: ChatSendMode) => Promise<void>;
  abortSubagent: (subagentId: string) => Promise<void>;
  respondSubagent: (
    subagentId: string,
    requestId: string,
    value: ChatAnswer,
  ) => Promise<ChatRespondOutput>;
  /** Copies this conversation through `itemId` into a new task and returns it. */
  fork: (itemId: string, epoch: string, title?: string) => Promise<ChatForkOutput>;
  /** Removes this conversation starting at `itemId`; the server rotates the epoch. */
  rewind: (itemId: string, epoch: string) => Promise<ChatRewindOutput>;
  /** Reloads the visible transcript from the server after a rewind. */
  reloadTranscript: () => Promise<void>;
}

/**
 * Opens the chat store of the selected chat session regardless of whether it is running or
 * stopped, and closes it when the selection changes. While running it streams via `chat.watch`;
 * while stopped or exited it loads persisted history via `chat.history` with zero provider
 * launches, and switches seamlessly to live streaming if the session resumes.
 */
export function useChatSession(
  client: CorralClient,
  session: Session | undefined,
): ChatSessionHandle | undefined {
  const sessionId = session !== undefined && session.kind !== "shell" ? session.id : undefined;
  const running = session?.state === "running";
  const initialRunning = useRef(running);
  initialRunning.current = running;
  const store = useMemo(
    () =>
      sessionId === undefined
        ? undefined
        : client.openChat(sessionId, { watch: initialRunning.current }),
    [client, sessionId],
  );
  useEffect(() => {
    store?.setWatching(running);
  }, [store, running]);
  useEffect(() => () => store?.close(), [store]);
  // A tab switch must not even briefly subscribe to the old child under the new session.
  const [selection, setSelection] = useState<{
    sessionId: string | undefined;
    panel: SubagentPanel;
  }>({ sessionId, panel: "closed" });
  const panel = selection.sessionId === sessionId ? selection.panel : "closed";
  if (selection.sessionId !== sessionId) setSelection({ sessionId, panel: "closed" });
  const setPanel = useCallback(
    (next: SubagentPanel) => setSelection({ sessionId, panel: next }),
    [sessionId],
  );
  const subagentId = typeof panel === "object" ? panel.subagentId : null;
  const subagentStore = useMemo(
    () =>
      sessionId === undefined || subagentId === null
        ? undefined
        : client.openChat(sessionId, { watch: initialRunning.current, subagentId }),
    [client, sessionId, subagentId],
  );
  useEffect(() => {
    subagentStore?.setWatching(running);
  }, [subagentStore, running]);
  useEffect(() => () => subagentStore?.close(), [subagentStore]);
  const [pendingAborts, setPendingAborts] = useState<ReadonlySet<string>>(() => new Set());
  const abortPending = useRef(new Set<string>());
  const aborting = sessionId !== undefined && pendingAborts.has(sessionId);
  const attachmentClient = useMemo(
    () => createChatAttachmentClient(client.server),
    [client.server],
  );
  const attachments = useMemo<ChatAttachmentApi>(
    () => ({
      upload: (file) => {
        if (sessionId === undefined) return Promise.reject(new Error("no chat session"));
        return attachmentClient.upload(sessionId, file);
      },
      preview: (attachment) => {
        if (sessionId === undefined) return Promise.reject(new Error("no chat session"));
        return attachmentClient.preview(sessionId, attachment);
      },
    }),
    [attachmentClient, sessionId],
  );
  const send = useCallback(
    async (text: string, mode: ChatSendMode, _submitted?: string, attachmentIds?: string[]) => {
      if (sessionId === undefined) return;
      await client.connection.api.chat.send({
        sessionId,
        text,
        mode,
        ...(attachmentIds === undefined || attachmentIds.length === 0 ? {} : { attachmentIds }),
      });
    },
    [client, sessionId],
  );
  const cancelQueued = useCallback(
    async (id: string): Promise<ChatCancelQueuedOutput> => {
      if (sessionId === undefined) return { text: null };
      return client.connection.api.chat.cancelQueued({ sessionId, id });
    },
    [client, sessionId],
  );
  const editQueued = useCallback<QueuedEdit>(
    async (input: QueuedEditInput) => {
      if (sessionId === undefined) throw new Error("no chat session");
      return client.connection.api.chat.editQueued({ sessionId, ...input });
    },
    [client, sessionId],
  );
  const sendQueuedNow = useCallback(
    async (id: string) => {
      if (sessionId === undefined) throw new Error("no chat session");
      return client.connection.api.chat.sendQueuedNow({ sessionId, id });
    },
    [client, sessionId],
  );
  const retryQueuedSwitch = useCallback(
    async (id: string) => {
      if (sessionId === undefined) return;
      await client.connection.api.chat.retryQueuedSwitch({ sessionId, id });
    },
    [client, sessionId],
  );
  const refresh = useCallback(() => {
    if (store === undefined) return;
    // The old stream ended with the replaced frontend; a stopped watch followed by a live one
    // clears that failure and asks for a fresh snapshot instead of waiting for a connection change.
    store.setWatching(false);
    store.setWatching(true);
  }, [store]);
  const abort = useCallback(async () => {
    if (sessionId === undefined || abortPending.current.has(sessionId)) return;
    abortPending.current.add(sessionId);
    setPendingAborts(new Set(abortPending.current));
    try {
      await client.connection.api.chat.abort({ sessionId });
    } finally {
      abortPending.current.delete(sessionId);
      setPendingAborts(new Set(abortPending.current));
    }
  }, [client, sessionId]);
  const declinePermissions = useCallback(
    async (requestIds: string[]) => {
      if (sessionId === undefined) throw new Error("no chat session");
      return client.connection.api.chat.declinePermissions({ sessionId, requestIds });
    },
    [client, sessionId],
  );
  const respond = useCallback(
    async (requestId: string, value: ChatAnswer) => {
      if (sessionId === undefined) throw new Error("no chat session");
      return client.connection.api.chat.respond({ sessionId, requestId, value });
    },
    [client, sessionId],
  );
  const sendSubagent = useCallback(
    async (targetSubagentId: string, text: string, mode: ChatSendMode) => {
      if (sessionId === undefined) return;
      await client.connection.api.chat.send({
        sessionId,
        subagentId: targetSubagentId,
        text,
        mode,
      });
    },
    [client, sessionId],
  );
  const abortSubagent = useCallback(
    async (targetSubagentId: string) => {
      if (sessionId === undefined) return;
      await client.connection.api.chat.abort({ sessionId, subagentId: targetSubagentId });
    },
    [client, sessionId],
  );
  const respondSubagent = useCallback(
    async (targetSubagentId: string, requestId: string, value: ChatAnswer) => {
      if (sessionId === undefined) throw new Error("no chat session");
      return client.connection.api.chat.respond({
        sessionId,
        subagentId: targetSubagentId,
        requestId,
        value,
      });
    },
    [client, sessionId],
  );
  const setModel = useCallback(
    async (
      model: ChatModelRef,
      level?: string,
      variant?: ChatVariantChoice,
      expectedMemory?: ChatRememberedChoice,
    ) => {
      if (sessionId === undefined) return;
      await client.connection.api.chat.setModel({
        sessionId,
        model,
        ...(level ? { level } : {}),
        ...(variant === undefined ? {} : { variant }),
        ...(expectedMemory === undefined ? {} : { expectedMemory }),
      });
    },
    [client, sessionId],
  );
  const setReasoning = useCallback(
    async (level: string) => {
      if (sessionId === undefined) return;
      await client.connection.api.chat.setReasoning({ sessionId, level });
    },
    [client, sessionId],
  );
  const switchProvider = useCallback(
    async (
      target: ChatSwitchTarget,
      text: string,
      mode?: ChatSendMode,
      attachmentIds?: string[],
    ) => {
      if (sessionId === undefined) return;
      await client.connection.api.chat.switchProvider({
        sessionId,
        target,
        text,
        ...(mode === undefined ? {} : { mode }),
        ...(attachmentIds === undefined || attachmentIds.length === 0 ? {} : { attachmentIds }),
      });
      refresh();
    },
    [client, refresh, sessionId],
  );
  const retrySwitch = useCallback(async () => {
    if (sessionId === undefined) return;
    await client.connection.api.chat.retrySwitch({ sessionId });
    refresh();
  }, [client, refresh, sessionId]);
  const retryFirstTurn = useCallback(
    async (target?: ChatSwitchTarget) => {
      if (sessionId === undefined) return;
      await client.connection.api.chat.retryFirstTurn({
        sessionId,
        ...(target === undefined ? {} : { target }),
      });
      refresh();
    },
    [client, refresh, sessionId],
  );
  const fork = useCallback(
    async (itemId: string, epoch: string, title?: string) => {
      if (sessionId === undefined) throw new Error("no chat session");
      return client.connection.api.chat.fork({
        sessionId,
        itemId,
        epoch,
        ...(title === undefined ? {} : { title }),
      });
    },
    [client, sessionId],
  );
  const rewind = useCallback(
    async (itemId: string, epoch: string) => {
      if (sessionId === undefined) throw new Error("no chat session");
      return client.connection.api.chat.rewind({ sessionId, itemId, epoch });
    },
    [client, sessionId],
  );
  const reloadTranscript = useCallback(async () => {
    await store?.reloadHistory();
  }, [store]);
  return store === undefined || sessionId === undefined
    ? undefined
    : {
        store,
        send,
        cancelQueued,
        editQueued,
        sendQueuedNow,
        retryQueuedSwitch,
        abort,
        aborting,
        refresh,
        respond,
        declinePermissions,
        setModel,
        setReasoning,
        switchProvider,
        attachments,
        retrySwitch,
        retryFirstTurn,
        panel,
        subagentStore,
        setPanel,
        sendSubagent,
        abortSubagent,
        respondSubagent,
        fork,
        rewind,
        reloadTranscript,
      };
}

const NEVER_SUBSCRIBE = () => () => {};

/** The turn only, so the palette's abort action updates on turn changes and not on every delta. */
export function useChatTurn(store: ChatStore | undefined) {
  return useSyncExternalStore(
    store?.subscribe ?? NEVER_SUBSCRIBE,
    () => store?.getSnapshot().state.turn ?? "idle",
  );
}
