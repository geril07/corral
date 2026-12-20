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
import type { ReviewCommentRecord } from "@corral/protocol/composer-context";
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
import { chatFeedback } from "./chat-feedback.tsx";
import type { QueuedEdit, QueuedEditInput } from "./use-queued-edit.ts";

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
  /** Incremented whenever `refresh()` runs so cold command/skill catalogs can bypass TTL. */
  reloadRevision?: number | undefined;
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
    reviewComments?: ReviewCommentRecord[],
  ) => Promise<void>;
  /** Same-session attachment upload and timeline preview. */
  attachments: ChatAttachmentApi;
  /** Retries a failed provider-switch cutover without duplicating the handoff wrapper. */
  retrySwitch: () => Promise<void>;
  /** Sends the first turn a definite pre-dispatch failure kept, on the same or a new target. */
  retryFirstTurn: (target?: ChatSwitchTarget) => Promise<void>;
  abortSubagent: (subagentId: string) => Promise<void>;
  /** Copies this conversation through `itemId` into a new task and returns it. */
  fork: (itemId: string, epoch: string, title?: string) => Promise<ChatForkOutput>;
  /** Removes this conversation starting at `itemId`; the server rotates the epoch. */
  rewind: (itemId: string, epoch: string) => Promise<ChatRewindOutput>;
  /** Reloads the visible transcript from the server after a rewind. */
  reloadTranscript: () => Promise<void>;
}

interface RetainedStoresState {
  readonly client: CorralClient;
  readonly stores: ReadonlyMap<string, ChatStore>;
}

/**
 * Retains open `ChatStore` instances keyed by `sessionId` across the active workspace slots
 * (main and companion panes) so moving a chat tab between groups keeps the exact same store
 * and live stream without closing or reloading.
 */
export function useChatSessionStores(
  client: CorralClient,
  mainSession: Session | undefined,
  companionSession: Session | undefined,
): ReadonlyMap<string, ChatStore> {
  const [state, setState] = useState<RetainedStoresState>(() => {
    const stores = new Map<string, ChatStore>();
    for (const session of [mainSession, companionSession]) {
      if (session !== undefined && !stores.has(session.id)) {
        stores.set(session.id, client.openChat(session.id, { watch: session.state === "running" }));
      }
    }
    return { client, stores };
  });

  const activeSessions = new Map<string, Session>();
  if (mainSession !== undefined) activeSessions.set(mainSession.id, mainSession);
  if (companionSession !== undefined) activeSessions.set(companionSession.id, companionSession);
  const clientChanged = state.client !== client;
  const needsAdd = [...activeSessions.keys()].some((id) => clientChanged || !state.stores.has(id));
  const needsRemove =
    clientChanged || [...state.stores.keys()].some((id) => !activeSessions.has(id));

  let current = state;
  if (needsAdd || needsRemove) {
    const next = new Map<string, ChatStore>();
    for (const [id, session] of activeSessions) {
      const existing = clientChanged ? undefined : state.stores.get(id);
      next.set(id, existing ?? client.openChat(id, { watch: session.state === "running" }));
    }
    current = { client, stores: next };
    setState(current);
  }

  const liveRef = useRef<Set<ChatStore>>(new Set());
  useEffect(() => {
    const currentSet = new Set(current.stores.values());
    for (const store of liveRef.current) {
      if (!currentSet.has(store)) {
        store.close();
        liveRef.current.delete(store);
      }
    }
    for (const [id, store] of current.stores) {
      liveRef.current.add(store);
      const session = activeSessions.get(id);
      if (session !== undefined) store.setWatching(session.state === "running");
    }
  });

  useEffect(() => {
    const live = liveRef.current;
    return () => {
      for (const store of live) store.close();
      live.clear();
    };
  }, []);

  return current.stores;
}

/**
 * Opens the chat store of the selected chat session regardless of whether it is running or
 * stopped, and closes it when the selection changes. While running it streams via `chat.watch`;
 * while stopped or exited it loads persisted history via `chat.history` with zero provider
 * launches, and switches seamlessly to live streaming if the session resumes.
 * When `retainedStore` is supplied (from `useChatSessionStores`), the caller owns its lifecycle.
 */
export function useChatSession(
  client: CorralClient,
  session: Session | undefined,
  retainedStore?: ChatStore,
): ChatSessionHandle | undefined {
  const sessionId = session?.id;
  const running = session?.state === "running";
  const initialRunning = useRef(running);
  initialRunning.current = running;
  const ownedStore = useMemo(
    () =>
      retainedStore !== undefined || sessionId === undefined
        ? undefined
        : client.openChat(sessionId, { watch: initialRunning.current }),
    [client, retainedStore, sessionId],
  );
  const store = retainedStore ?? ownedStore;
  useEffect(() => {
    ownedStore?.setWatching(running);
  }, [ownedStore, running]);
  useEffect(() => () => ownedStore?.close(), [ownedStore]);
  const [pendingAborts, setPendingAborts] = useState<ReadonlySet<string>>(() => new Set());
  const abortPending = useRef(new Set<string>());
  const aborting = sessionId !== undefined && pendingAborts.has(sessionId);
  const attachmentClient = useMemo(
    () => createChatAttachmentClient(client.server),
    [client.server],
  );
  const attachments = useMemo<ChatAttachmentApi>(
    () => ({
      upload: (file, options) => {
        if (sessionId === undefined) return Promise.reject(new Error("no chat session"));
        return attachmentClient.upload(sessionId, file, options);
      },
      preview: (attachment) => {
        if (sessionId === undefined) return Promise.reject(new Error("no chat session"));
        return attachmentClient.preview(sessionId, attachment);
      },
    }),
    [attachmentClient, sessionId],
  );
  const send = useCallback(
    async (
      text: string,
      mode: ChatSendMode,
      _submitted?: string,
      attachmentIds?: string[],
      reviewComments?: ReviewCommentRecord[],
    ) => {
      if (sessionId === undefined) return;
      await client.connection.api.chat.send({
        sessionId,
        text,
        mode,
        ...(attachmentIds === undefined || attachmentIds.length === 0 ? {} : { attachmentIds }),
        ...(reviewComments === undefined || reviewComments.length === 0 ? {} : { reviewComments }),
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
  const [reloadRevision, setReloadRevision] = useState(0);
  const refresh = useCallback(() => {
    if (store === undefined) return;
    // The old stream ended with the replaced frontend; a stopped watch followed by a live one
    // clears that failure and asks for a fresh snapshot instead of waiting for a connection change.
    store.setWatching(false);
    store.setWatching(true);
    setReloadRevision((current) => current + 1);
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
  const abortSubagent = useCallback(
    async (targetSubagentId: string) => {
      if (sessionId === undefined) return;
      await client.connection.api.chat.abort({ sessionId, subagentId: targetSubagentId });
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
      reviewComments?: ReviewCommentRecord[],
    ) => {
      if (sessionId === undefined) return;
      await client.connection.api.chat.switchProvider({
        sessionId,
        target,
        text,
        ...(mode === undefined ? {} : { mode }),
        ...(attachmentIds === undefined || attachmentIds.length === 0 ? {} : { attachmentIds }),
        ...(reviewComments === undefined || reviewComments.length === 0 ? {} : { reviewComments }),
      });
      refresh();
    },
    [client, refresh, sessionId],
  );
  const retrySwitch = useCallback(async () => {
    if (sessionId === undefined) return;
    try {
      await client.connection.api.chat.retrySwitch({ sessionId });
      refresh();
    } catch (error) {
      chatFeedback(sessionId, session?.label ?? session?.kind)("retry provider switch", error);
    }
  }, [client, refresh, session?.kind, session?.label, sessionId]);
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
        reloadRevision,
        respond,
        declinePermissions,
        setModel,
        setReasoning,
        switchProvider,
        attachments,
        retrySwitch,
        retryFirstTurn,
        abortSubagent,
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
