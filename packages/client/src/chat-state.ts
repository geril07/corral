import type {
  ChatDriverCapabilities,
  ChatEvent,
  ChatItem,
  ChatQueuedMessage,
  ChatSessionState,
  ChatStreamMessage,
  ChatSubagentDescriptor,
  ChatTurnTiming,
  ChatVariantChoice,
} from "@corral/protocol/chat";
import type { ChatHistoryOutput, ChatUnavailableReason } from "@corral/protocol/rpc";

/** Why a chat stream stopped, when it did; `code` is the RPC error code or a client-side one. */
export interface ChatFailure {
  code: string;
  /** A sentence to show, taken from the refusal's `data.message` when it carried one. */
  message: string;
  /** For `CHAT_UNAVAILABLE`: whether a retry can help (`not-started`) or cannot (`no-driver`). */
  reason?: ChatUnavailableReason;
}

/** What a chat store holds: the session state, the loaded items, pagination state, and stream cursor. */
export interface ChatStoreSnapshot {
  /** False until the first snapshot or history page has been applied; the rest is empty until then. */
  loaded: boolean;
  /** Scope generation token from the server; `null` before the first load. */
  epoch: string | null;
  /** The last live stream sequence applied; `null` before the first live snapshot. */
  sequence: number | null;
  state: ChatSessionState;
  items: readonly ChatItem[];
  /** Whether older persisted items exist before `oldestSeq`. */
  hasOlder: boolean;
  /** Lowest persisted `seq` currently loaded, or `null` when empty. */
  oldestSeq: number | null;
  /** True while a backward `chat.history` fetch is in flight. */
  loadingOlder: boolean;
  /** Why the last backward `chat.history` page failed, if it did; cleared on retry or success. */
  olderFailure?: ChatFailure | null;
  /** Why the last watch stopped, so a frozen view can say so; cleared when a watch is accepted, a message applies, or a stopped history reload succeeds. */
  failure: ChatFailure | null;
  /** True only after a message from the current watch attempt arrived; a reconnecting or cold view is not live. */
  live: boolean;
  /** Child conversations the main session reports; a child store's own snapshot is empty. */
  subagents: readonly ChatSubagentDescriptor[];
}

/** The chat of a session before anything has arrived: idle, no items. */
export const initialChatSnapshot: ChatStoreSnapshot = {
  loaded: false,
  epoch: null,
  sequence: null,
  state: {
    turn: "idle",
    turnStartedAt: null,
    turnEndedAt: null,
    steering: [],
    queue: [],
    model: null,
    models: [],
    reasoning: null,
    reasoningLevels: [],
    context: null,
  },
  items: [],
  hasOlder: false,
  oldestSeq: null,
  loadingOlder: false,
  olderFailure: null,
  failure: null,
  live: false,
  subagents: [],
};

/** `applied` carries the next snapshot; `resync` means the stream was not contiguous. */
export type ChatApply = { type: "applied"; snapshot: ChatStoreSnapshot } | { type: "resync" };

/**
 * Applies a `chat.history` page to the store snapshot.
 * - `initial`: cold-open load of the latest tail page.
 * - `older`: backward pagination prepend before `oldestSeq`, deduplicated by `item.id`.
 */
export function applyChatHistoryPage(
  current: ChatStoreSnapshot,
  page: ChatHistoryOutput,
  mode: "initial" | "older",
  pendingTurns?: ReadonlyMap<string, ChatTurnTiming>,
): ChatStoreSnapshot {
  const pageItems = page.items.map(({ item }) => {
    if (item.kind !== "user-message" || item.turn?.endedAt !== undefined) return item;
    const turn = pendingTurns?.get(item.id);
    return turn ? { ...item, turn } : item;
  });
  if (mode === "initial" || (current.epoch !== null && current.epoch !== page.epoch)) {
    return {
      ...current,
      loaded: true,
      epoch: page.epoch,
      state:
        mode === "initial" && page.selection !== undefined
          ? { ...current.state, selection: page.selection }
          : current.state,
      items: pageItems,
      hasOlder: page.hasOlder,
      oldestSeq: page.oldestSeq,
      loadingOlder: false,
      olderFailure: null,
      // History pages do not clear a live watch failure; the store clears it only when a
      // stopped reload succeeds or a watch is accepted.
      failure: current.failure,
      // Child descriptors are not part of a history page; a cold main view keeps what
      // `chat.subagents` already loaded instead of dropping the pill and cards.
      subagents: current.subagents,
    };
  }
  const existingIds = new Set(current.items.map((item) => item.id));
  const prepended = pageItems.filter((item) => !existingIds.has(item.id));
  const nextOldest =
    page.oldestSeq === null
      ? current.oldestSeq
      : current.oldestSeq === null
        ? page.oldestSeq
        : Math.min(page.oldestSeq, current.oldestSeq);
  return {
    ...current,
    loaded: true,
    epoch: page.epoch,
    items: prepended.length === 0 ? current.items : [...prepended, ...current.items],
    hasOlder: page.hasOlder,
    oldestSeq: nextOldest,
    loadingOlder: false,
    olderFailure: null,
    failure: current.failure,
  };
}

/**
 * Applies one message of `chat.watch`. A snapshot replaces the tail (preserving any older pages
 * already loaded within the same epoch); an event must be the next sequence, or the client cannot
 * know what it missed and must ask for a snapshot again.
 */
export function applyChatMessage(
  current: ChatStoreSnapshot,
  message: ChatStreamMessage,
): ChatApply {
  if (message.type === "snapshot") {
    const snap = message.snapshot;
    const tailItems = snap.items.map((entry) => entry.item);
    const sameEpochWithOlder =
      current.epoch === snap.epoch &&
      current.oldestSeq !== null &&
      snap.oldestSeq !== null &&
      current.oldestSeq < snap.oldestSeq &&
      current.items.length > 0;
    let items: readonly ChatItem[] = tailItems;
    let hasOlder = snap.hasOlder;
    let oldestSeq = snap.oldestSeq;
    if (sameEpochWithOlder) {
      const tailIds = new Set(tailItems.map((item) => item.id));
      const olderKept = current.items.filter((item) => !tailIds.has(item.id));
      items = [...olderKept, ...tailItems];
      hasOlder = current.hasOlder;
      oldestSeq = current.oldestSeq;
    }
    return {
      type: "applied",
      snapshot: {
        loaded: true,
        epoch: snap.epoch,
        sequence: snap.sequence,
        state: snap.state,
        items,
        hasOlder,
        oldestSeq,
        loadingOlder: current.loadingOlder,
        olderFailure: current.olderFailure ?? null,
        failure: null,
        live: current.live,
        subagents: snap.subagents,
      },
    };
  }
  if (!current.loaded || current.sequence === null || message.sequence !== current.sequence + 1) {
    return { type: "resync" };
  }
  const applied = applyChatEvent(current, message.event);
  return applied === undefined
    ? { type: "resync" }
    : {
        type: "applied",
        snapshot: {
          ...current,
          loaded: true,
          failure: null,
          sequence: message.sequence,
          state: applied.state,
          items: applied.items,
          subagents: applied.subagents ?? current.subagents,
        },
      };
}

/** The state and items after one event; `undefined` when the event does not fit the timeline. */
function applyChatEvent(
  current: ChatStoreSnapshot,
  event: ChatEvent,
):
  | {
      state: ChatSessionState;
      items: readonly ChatItem[];
      subagents?: readonly ChatSubagentDescriptor[];
    }
  | undefined {
  switch (event.type) {
    case "item":
      return { state: current.state, items: replaceOrAppend(current.items, event.item) };
    case "delta": {
      const index = current.items.findIndex((item) => item.id === event.itemId);
      const item = index === -1 ? undefined : current.items[index];
      if (item === undefined) return undefined;
      // Only the two text items stream; a delta for anything else means the client lost an item.
      if (item.kind !== "assistant-message" && item.kind !== "reasoning") return undefined;
      return {
        state: current.state,
        items: current.items.with(index, { ...item, text: item.text + event.text }),
      };
    }
    case "remove":
      return {
        state: current.state,
        items: current.items.filter((item) => item.id !== event.itemId),
      };
    case "state": {
      const { state, turnUpdate } = event;
      const { items } = current;
      if (!turnUpdate) return { state, items };
      const index = items.findLastIndex((item) => item.id === turnUpdate.itemId);
      const opener = items[index];
      // The opener can precede the loaded tail. History supplies its persisted timing.
      if (opener?.kind !== "user-message") return { state, items };
      return { state, items: items.with(index, { ...opener, turn: turnUpdate.turn }) };
    }
    case "subagent": {
      const index = current.subagents.findIndex((entry) => entry.id === event.subagent.id);
      return {
        state: current.state,
        items: current.items,
        subagents:
          index === -1
            ? [...current.subagents, event.subagent]
            : current.subagents.with(index, { ...current.subagents[index], ...event.subagent }),
      };
    }
  }
  // Every event type is handled above; this only spells out the impossible path for the linter.
  return undefined;
}

function replaceOrAppend(items: readonly ChatItem[], item: ChatItem): readonly ChatItem[] {
  const index = items.findIndex((existing) => existing.id === item.id);
  return index === -1 ? [...items, item] : items.with(index, item);
}

/**
 * Strictly `status === "queued"` entries for the visible queue UI. Entries that are already
 * `sending`, `accepted`, or `completed` never appear in the pending queue.
 */
export function visibleQueuedEntries(state: ChatSessionState): readonly ChatQueuedMessage[] {
  return state.queue.filter((entry) => entry.status === "queued");
}

/**
 * Non-completed, non-active queue entries that require user visibility or recovery
 * (`undelivered`, `uncertain`, `boundary-unknown`, `uncertain-idle`, `accepted-idle`).
 */
export function recoveryQueueEntries(state: ChatSessionState): readonly ChatQueuedMessage[] {
  return state.queue.filter(
    (entry) =>
      entry.status !== "queued" &&
      entry.status !== "sending" &&
      entry.status !== "accepted" &&
      entry.status !== "completed",
  );
}

export interface QueuedEntrySendNowState {
  available: boolean;
  mode: "steer" | "prompt" | null;
  reason?: "blocked" | "steer-unsupported" | "target-mismatch" | "switch-cannot-steer";
}

/**
 * Computes whether `Send now` is available for a queued entry, matching server `sendQueuedNow`
 * invariants so tooltips and button states stay 100% consistent with server guarantees.
 */
export function queuedEntrySendNowState(
  entry: ChatQueuedMessage,
  state: ChatSessionState,
  capabilities: Pick<ChatDriverCapabilities, "steer"> | null | undefined,
): QueuedEntrySendNowState {
  if (entry.status !== "queued") return { available: false, mode: null };

  if (state.turn === "working") {
    if (entry.switchTarget !== undefined) {
      return { available: false, mode: null, reason: "switch-cannot-steer" };
    }
    if (!capabilities?.steer) {
      return { available: false, mode: null, reason: "steer-unsupported" };
    }
    if (entry.selection !== null && entry.selection.model !== null) {
      if (state.model === null) {
        return { available: false, mode: null, reason: "target-mismatch" };
      }
      const sameModel =
        state.model.id === entry.selection.model.id &&
        state.model.provider === entry.selection.model.provider;
      const sameLevel = state.reasoning === entry.selection.level;
      const sameVariant = variantsMatch(entry.selection.variant, state.variant);
      if (!sameModel || !sameLevel || !sameVariant) {
        return { available: false, mode: null, reason: "target-mismatch" };
      }
    }
    if (
      state.sendBlocked !== null &&
      state.sendBlocked !== undefined &&
      state.sendBlocked.reason !== "dispatching"
    ) {
      return { available: false, mode: null, reason: "blocked" };
    }
    return { available: true, mode: "steer" };
  }

  if (state.sendBlocked !== null && state.sendBlocked !== undefined) {
    return { available: false, mode: null, reason: "blocked" };
  }
  return { available: true, mode: "prompt" };
}

function variantsMatch(
  entryVariant: ChatVariantChoice | undefined,
  activeVariant: string | null | undefined,
): boolean {
  if (entryVariant === undefined) return activeVariant === undefined;
  if (entryVariant.kind === "default") return activeVariant === null;
  return activeVariant === entryVariant.name;
}
