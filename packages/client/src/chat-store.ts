import type { ChatStreamMessage, ChatTurnTiming } from "@corral/protocol/chat";
import type {
  ChatHistoryInput,
  ChatHistoryOutput,
  ChatSubagentsInput,
  ChatSubagentsOutput,
  ChatWatchInput,
  SessionId,
} from "@corral/protocol/rpc";
import {
  applyChatHistoryPage,
  applyChatMessage,
  initialChatSnapshot,
  type ChatFailure,
  type ChatStoreSnapshot,
} from "./chat-state.ts";
import type { ConnectionState } from "./connection-state.ts";
import { chatUnavailableReason, describeError } from "./rpc-errors.ts";
import { Store, type ReadableStore } from "./store.ts";

/**
 * What a chat store needs from the client's connection. `CorralClient` builds it from the RPC
 * connection; a test can drive a stream without a server.
 */
export interface ChatSource {
  /** The connection the store follows: it watches while connected and asks again when it returns. */
  readonly state: ReadableStore<ConnectionState>;
  /** `chat.watch`; `after` and `epoch` resume the stream. The signal ends the stream. */
  watch(input: ChatWatchInput, signal?: AbortSignal): Promise<AsyncIterable<ChatStreamMessage>>;
  /** `chat.history`; fetches persisted pages for cold open and backward pagination. */
  history?(input: ChatHistoryInput): Promise<ChatHistoryOutput>;
  /** `chat.subagents`; lists child conversations for a cold main view. */
  subagents?(input: ChatSubagentsInput): Promise<ChatSubagentsOutput>;
}

export interface ChatStoreOptions {
  /**
   * Whether the store should open a live `chat.watch` stream (default `true`). Set `false` for a
   * stopped/exited chat session so it loads persisted history via `chat.history` with zero provider
   * launches, then call `setWatching(true)` if the session resumes.
   */
  watch?: boolean | undefined;
  /** Follows one child conversation's scope instead of the session's main timeline. */
  subagentId?: string | undefined;
}

export interface ChatStore extends ReadableStore<ChatStoreSnapshot> {
  /** Switches between live `chat.watch` streaming and cold `chat.history` viewing without unmounting. */
  setWatching(watching: boolean): void;
  /** Loads the next older page of persisted history before `oldestSeq`, if any. */
  loadOlder(): Promise<void>;
  /** Loads one page ending at `seq`, so a search hit outside the loaded window can be revealed. */
  loadWindow(seq: number): Promise<void>;
  /** Replaces the loaded transcript with the server's current history, e.g. after a rewind. */
  reloadHistory(): Promise<void>;
  close(): void;
}

/** How one `chat.watch` call ended. Any of these but `interrupted` means the client must decide. */
type WatchOutcome =
  | { type: "interrupted" }
  /** The server ended the iterator cleanly; the contract lets it, so the client watches again. */
  | { type: "ended" }
  | { type: "failed"; failure: ChatFailure }
  /** A message did not continue the client's sequence; a snapshot is needed. */
  | { type: "hole" };

/**
 * Follows one session's chat: in live mode it applies the tail snapshot and sequenced events (and
 * reconnects with `after` + `epoch`); in cold mode it loads the latest persisted page via
 * `chat.history` without starting a provider. Both modes support backward pagination via `loadOlder`.
 */
export function createChatStore(
  source: ChatSource,
  sessionId: SessionId,
  options?: ChatStoreOptions,
): ChatStore {
  const store = new Store<ChatStoreSnapshot>(initialChatSnapshot);
  const subagentId = options?.subagentId;
  let watching = options?.watch ?? true;
  let closed = false;
  /** The follow allowed to write; a reconnect, mode switch, or `close` replaces it. */
  let following: object | undefined;
  /** The in-flight watch; dropping the token is not enough, the iterator must be cancelled too. */
  let activeWatch: AbortController | undefined;
  let historyFetchInFlight: Promise<ChatHistoryOutput> | undefined;
  let initialLoadInFlight: Promise<void> | undefined;
  let olderLoadInFlight: Promise<void> | undefined;
  let pendingTurns: Map<string, ChatTurnTiming> | undefined;

  /** One latest-page fetch shared by the cold load and a concurrent reload. */
  function fetchLatestHistory(): Promise<ChatHistoryOutput> {
    if (historyFetchInFlight !== undefined) return historyFetchInFlight;
    let run!: Promise<ChatHistoryOutput>;
    run = source.history!({
      sessionId,
      ...(subagentId === undefined ? {} : { subagentId }),
    }).finally(() => {
      if (historyFetchInFlight === run) historyFetchInFlight = undefined;
    });
    historyFetchInFlight = run;
    return run;
  }

  async function loadInitialHistory(): Promise<void> {
    if (closed || source.history === undefined) return;
    if (initialLoadInFlight !== undefined) return initialLoadInFlight;
    let run!: Promise<void>;
    run = (async () => {
      try {
        const [page, listing] = await Promise.all([
          fetchLatestHistory(),
          subagentId === undefined && source.subagents !== undefined
            ? source.subagents({ sessionId })
            : Promise.resolve(undefined),
        ]);
        if (closed) return;
        // If live mode took over while this cold fetch was in flight, do not clobber live state.
        if (watching && store.getSnapshot().live) return;
        const applied = applyChatHistoryPage(store.getSnapshot(), page, "initial");
        // A successful stopped load clears a stale history failure; a live-watch failure stays.
        const next = watching ? applied : { ...applied, failure: null };
        store.set(listing === undefined ? next : { ...next, subagents: listing.subagents });
      } catch (error) {
        if (closed || watching) return;
        const failure = failureOf(error);
        console.error("chat.history failed", failure);
        store.set({ ...store.getSnapshot(), failure, live: false });
      } finally {
        if (initialLoadInFlight === run) initialLoadInFlight = undefined;
      }
    })();
    initialLoadInFlight = run;
    await run;
  }

  async function loadPage(windowSeq?: number): Promise<void> {
    if (closed || source.history === undefined) return;
    if (olderLoadInFlight !== undefined) return olderLoadInFlight;
    const snap = store.getSnapshot();
    const beforeSeq = windowSeq === undefined ? snap.oldestSeq : windowSeq + 1;
    if (beforeSeq === null || (windowSeq === undefined && !snap.hasOlder)) return;
    if (windowSeq === undefined) {
      store.set({ ...snap, loadingOlder: true, olderFailure: null });
    } else if (snap.olderFailure !== null) {
      store.set({ ...snap, olderFailure: null });
    }
    // The server may have read an opener before its live settlement reached this store.
    const turns = new Map<string, ChatTurnTiming>();
    pendingTurns = turns;
    let run!: Promise<void>;
    run = (async () => {
      try {
        const page = await source.history!({
          sessionId,
          beforeSeq,
          ...(subagentId === undefined ? {} : { subagentId }),
        });
        if (closed) return;
        const current = store.getSnapshot();
        if (current.epoch !== null && page.epoch !== current.epoch) {
          if (current.loadingOlder) store.set({ ...current, loadingOlder: false });
          return;
        }
        store.set(applyChatHistoryPage(current, page, "older", turns));
      } catch (error) {
        if (closed) return;
        const olderFailure = failureOf(error);
        console.error("chat.history (older) failed", olderFailure);
        store.set({
          ...store.getSnapshot(),
          ...(windowSeq === undefined ? { loadingOlder: false } : {}),
          olderFailure,
        });
      } finally {
        pendingTurns = undefined;
        if (olderLoadInFlight === run) olderLoadInFlight = undefined;
      }
    })();
    olderLoadInFlight = run;
    await run;
  }

  /** Drops the loaded transcript and reads the server's current page, clearing retired rows. */
  async function reloadHistory(): Promise<void> {
    if (closed || source.history === undefined) return;
    const page = await fetchLatestHistory();
    if (closed) return;
    const applied = applyChatHistoryPage(store.getSnapshot(), page, "initial");
    // A stopped reload clears a stale history failure; a live-watch failure stays for Retry.
    store.set(watching ? applied : { ...applied, failure: null });
  }

  async function follow(token: object): Promise<void> {
    try {
      const first = await watchAttempt(token);
      if (first.type === "interrupted") return;
      // Every other outcome means the stream stopped. One immediate retry, then the next
      // connection change starts a new follow because `following` is cleared below.
      const retry = await watchAttempt(token);
      if (retry.type === "interrupted") return;
      store.set({ ...store.getSnapshot(), failure: stoppedFailure(retry) });
    } finally {
      if (following === token) following = undefined;
    }
  }

  /** One protocol attempt: the normal watch, plus the snapshot watch when the stream had a hole. */
  async function watchAttempt(token: object): Promise<WatchOutcome> {
    const first = await watchOnce(token, false);
    return first.type === "hole" ? watchOnce(token, true) : first;
  }

  /** One `chat.watch` call; `resyncing` says `after` was already omitted to ask for a snapshot. */
  async function watchOnce(token: object, resyncing: boolean): Promise<WatchOutcome> {
    const { sequence, epoch } = store.getSnapshot();
    const input: ChatWatchInput =
      resyncing || sequence === null
        ? { sessionId, ...(subagentId === undefined ? {} : { subagentId }) }
        : {
            sessionId,
            ...(subagentId === undefined ? {} : { subagentId }),
            after: sequence,
            ...(epoch === null ? {} : { epoch }),
          };
    const controller = new AbortController();
    activeWatch = controller;
    store.set({ ...store.getSnapshot(), live: false });
    let gap = false;
    try {
      const messages = await source.watch(input, controller.signal);
      if (following !== token) {
        controller.abort();
        return { type: "interrupted" };
      }
      // The call was accepted, so a failure from the previous attempt is no longer the situation.
      if (store.getSnapshot().failure !== null) {
        store.set({ ...store.getSnapshot(), failure: null });
      }
      for await (const message of messages) {
        if (following !== token) {
          controller.abort();
          return { type: "interrupted" };
        }
        const applied = applyChatMessage(store.getSnapshot(), message);
        if (applied.type === "resync") {
          gap = true;
          break;
        }
        if (applied.snapshot.epoch !== store.getSnapshot().epoch) pendingTurns?.clear();
        if (pendingTurns && message.type === "event" && message.event.type === "state") {
          const update = message.event.turnUpdate;
          if (update) pendingTurns.set(update.itemId, update.turn);
        }
        store.set({ ...applied.snapshot, live: true });
      }
    } catch (error) {
      if (following !== token) return { type: "interrupted" };
      // Stopping the abandoned iterator can also throw (oRPC cancels it); a hole stays a hole, and
      // the caller decides whether a snapshot attempt can fix it.
      if (gap) return { type: "hole" };
      const failure = failureOf(error);
      console.error("chat.watch failed", failure);
      store.set({ ...store.getSnapshot(), failure, live: false });
      return { type: "failed", failure };
    } finally {
      if (activeWatch === controller) activeWatch = undefined;
    }
    if (following !== token) return { type: "interrupted" };
    store.set({ ...store.getSnapshot(), live: false });
    return gap ? { type: "hole" } : { type: "ended" };
  }

  const stopFollowing = () => {
    following = undefined;
    activeWatch?.abort();
    activeWatch = undefined;
    store.set({ ...store.getSnapshot(), live: false });
  };

  const sync = () => {
    if (closed) return;
    const connected = source.state.getSnapshot().status === "connected";
    if (!connected) {
      stopFollowing();
      return;
    }
    if (watching) {
      if (!following) {
        following = {};
        void follow(following);
      }
    } else {
      stopFollowing();
      if (!store.getSnapshot().loaded) {
        void loadInitialHistory();
      }
    }
  };
  const unsubscribe = source.state.subscribe(sync);
  sync();

  return {
    subscribe: store.subscribe,
    getSnapshot: store.getSnapshot,
    setWatching: (next: boolean) => {
      if (closed || watching === next) return;
      const wasWatching = watching;
      watching = next;
      if (!next && store.getSnapshot().failure !== null) {
        store.set({ ...store.getSnapshot(), failure: null });
      }
      sync();
      // A stopped session can have stopped after writing its last timeline item (e.g. a failed
      // provider switch); read the tail again so that item is visible instead of the old snapshot.
      if (wasWatching && !next) void loadInitialHistory();
    },
    loadOlder: () => loadPage(),
    loadWindow: loadPage,
    reloadHistory,
    close: () => {
      closed = true;
      unsubscribe();
      stopFollowing();
    },
  };
}

/** The wire error code when the failure did not come from one. */
const CHAT_WATCH_FAILED = "CHAT_WATCH_FAILED";

/**
 * The failure an RPC refusal or a dropped stream becomes. The sentence comes from
 * `describeError`, which reads a refusal's `data.message`: an `ORPCError`'s own `message` is only
 * its code on the wire, and that code is not what a user should read.
 */
function failureOf(error: unknown): ChatFailure {
  const reason = chatUnavailableReason(error);
  return {
    code: errorCode(error),
    message: describeError(error),
    ...(reason === undefined ? {} : { reason }),
  };
}

/** The RPC code an error carries, or a client-side one when it carries none. */
function errorCode(error: unknown): string {
  if (error instanceof Error && "code" in error) {
    const code = error.code;
    if (typeof code === "string") return code;
  }
  return CHAT_WATCH_FAILED;
}

/** The failure to record after two attempts stopped without continuing the chat. */
function stoppedFailure(outcome: WatchOutcome): ChatFailure {
  switch (outcome.type) {
    case "hole":
      return {
        code: "CHAT_OUT_OF_SEQUENCE",
        message: "The chat stream stayed out of sequence after a fresh snapshot.",
      };
    case "failed":
      return outcome.failure;
    case "ended":
      return {
        code: "CHAT_STREAM_ENDED",
        message: "The chat stream ended and did not continue when watched again.",
      };
    case "interrupted":
      // Not a stop: the caller returned before asking, so this is never stored.
      return { code: CHAT_WATCH_FAILED, message: "The chat stream was interrupted." };
  }
  // The union is exhausted above; this only spells out the impossible path for the linter.
  return { code: CHAT_WATCH_FAILED, message: "The chat stream stopped." };
}
