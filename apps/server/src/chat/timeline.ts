import { randomUUID } from "node:crypto";
import type {
  ChatAssistantMessage,
  ChatTurnTiming,
  ChatUserMessage,
  ChatEvent,
  ChatItem,
  ChatSequencedItem,
  ChatSessionState,
  ChatSnapshot,
  ChatStreamMessage,
  ChatSubagentDescriptor,
} from "@corral/protocol/chat";
import { enforceItemBudget } from "./chat-budget.ts";
import type { ChatItemWriteMeta, ChatTimelineStore } from "./chat-timeline-store.ts";

/** The state before anything has happened: idle, no model reported yet. */
export function emptyChatState(): ChatSessionState {
  return {
    turn: "idle",
    startupPhase: null,
    waitingOnSubagents: null,
    turnStartedAt: null,
    turnEndedAt: null,
    steering: [],
    followUp: [],
    queue: [],
    model: null,
    models: [],
    reasoning: null,
    reasoningLevels: [],
    selection: null,
    selectionIssue: null,
    context: null,
  };
}

/**
 * How many events a client may miss and still be caught up by `chat.watch({ after, epoch })`.
 * Beyond this the server answers with a fresh tail snapshot.
 */
export const MAX_REPLAYED_EVENTS = 512;

/** Maximum items retained in RAM for a live `ChatTimeline`; older items live in SQLite. */
export const HOT_TAIL_LIMIT = 100;

/** Default number of items included in a `ChatSnapshot` tail page. */
export const SNAPSHOT_TAIL_LIMIT = 50;

/** Throttle interval for flushing streaming text deltas to SQLite. */
export const STREAM_FLUSH_INTERVAL_MS = 500;

export type ChatSendTiming = Pick<ChatUserMessage, "acceptedAt" | "steer">;

export interface ChatTimelineOptions {
  startAt?: number | undefined;
  epoch?: string | undefined;
  scopeId?: number | undefined;
  /** Active `chat_runs.id` stamped onto every item written through this timeline by default. */
  runId?: string | null | undefined;
  store?: ChatTimelineStore | undefined;
  hotTailLimit?: number | undefined;
  snapshotTailLimit?: number | undefined;
  flushIntervalMs?: number | undefined;
  now?: (() => number) | undefined;
}

/**
 * One live session's chat as the server streams it: a bounded hot tail of items, the session-level
 * state, and the live event replay ring. When backed by a `ChatTimelineStore`, every item is
 * persisted to SQLite (with streaming text deltas batched on a ~500 ms throttle and flushed
 * immediately on settle, turn end, or close) while older items are evicted from RAM.
 */
export class ChatTimeline {
  readonly #startAt: number;
  #epoch: string;
  readonly #scopeId: number | undefined;
  readonly #runId: string | null;
  readonly #store: ChatTimelineStore | undefined;
  readonly #hotTailLimit: number;
  readonly #snapshotTailLimit: number;
  readonly #flushIntervalMs: number;
  #sequence: number;
  #localNextSeq = 1;
  #state: ChatSessionState = emptyChatState();
  #entries: ChatSequencedItem[] = [];
  #indexById = new Map<string, number>();
  /** Child descriptors of the main scope, seeded from SQLite and kept current by the host. */
  #waited = new Set<string>();
  #internalPrompts = new Set<string>();
  #internalItemIds = new Set<string>();
  #subagents: ChatSubagentDescriptor[] = [];
  #hasEvicted = false;
  #events: { sequence: number; event: ChatEvent }[] = [];
  #listeners = new Set<() => void>();
  /** Observers of every item put, outside the streaming watch: who else needs to know it happened. */
  #itemObservers = new Set<(item: ChatItem) => void>();
  /** Observers of the session state, for the turn boundary the chat service drives. */
  #stateObservers = new Set<(state: ChatSessionState) => void>();
  /** Streaming item ids with unflushed text deltas waiting for the throttle timer. */
  #dirtyIds = new Set<string>();
  #flushTimer: ReturnType<typeof setTimeout> | undefined;
  /** The clock the turn's start and end are stamped with; injectable so a test can pin it. */
  readonly #now: () => number;
  #closed = false;
  #promptId: string | undefined;
  /** A rewind replaced this generation; the next watch step must send a snapshot, not events. */
  #resyncRequired = false;

  constructor(startAtOrOptions: number | ChatTimelineOptions = 0, now: () => number = Date.now) {
    const options: ChatTimelineOptions =
      typeof startAtOrOptions === "number" ? { startAt: startAtOrOptions, now } : startAtOrOptions;
    const startAt = options.startAt ?? 0;
    if (!Number.isInteger(startAt) || startAt < 0) throw new Error(`bad chat start ${startAt}`);
    this.#startAt = startAt;
    this.#sequence = startAt;
    this.#epoch = options.epoch ?? randomUUID();
    this.#scopeId = options.scopeId;
    this.#runId = options.runId ?? null;
    this.#store = options.store;
    this.#hotTailLimit = Math.max(1, options.hotTailLimit ?? HOT_TAIL_LIMIT);
    this.#snapshotTailLimit = Math.max(1, options.snapshotTailLimit ?? SNAPSHOT_TAIL_LIMIT);
    this.#flushIntervalMs = Math.max(1, options.flushIntervalMs ?? STREAM_FLUSH_INTERVAL_MS);
    this.#now = options.now ?? now;

    if (this.#store !== undefined && this.#scopeId !== undefined) {
      const tail = this.#store.tail(this.#scopeId, this.#hotTailLimit);
      this.#entries = tail.items;
      this.#hasEvicted = tail.hasOlder;
      for (let i = 0; i < this.#entries.length; i += 1) {
        this.#indexById.set(this.#entries[i]!.item.id, i);
      }
    }
  }

  get epoch(): string {
    return this.#epoch;
  }

  get sequence(): number {
    return this.#sequence;
  }

  get state(): ChatSessionState {
    return this.#state;
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** Next monotonic `seq` that will be assigned to a newly inserted item in this scope. */
  get nextSeq(): number {
    if (this.#store !== undefined && this.#scopeId !== undefined) {
      const last = this.#entries[this.#entries.length - 1];
      return Math.max(this.#localNextSeq, (last?.seq ?? 0) + 1);
    }
    return this.#localNextSeq;
  }

  /** Number of items currently resident in the in-memory hot tail window. */
  get residentCount(): number {
    return this.#entries.length;
  }

  /** The child conversations this timeline's snapshot advertises, in creation order. */
  get subagents(): readonly ChatSubagentDescriptor[] {
    return this.#subagents;
  }

  /** Loads persisted child descriptors without emitting events; used when the frontend attaches. */
  seedSubagents(subagents: readonly ChatSubagentDescriptor[]): void {
    this.#subagents = [...subagents];
  }

  /** Creates or replaces a child descriptor and streams the change to the main watch. */
  putSubagent(subagent: ChatSubagentDescriptor): void {
    const index = this.#subagents.findIndex((entry) => entry.id === subagent.id);
    this.#subagents =
      index === -1 ? [...this.#subagents, subagent] : this.#subagents.with(index, subagent);
    this.#emit({ type: "subagent", subagent });
  }

  /** The item with this id in the hot tail window, or undefined. */
  item(id: string): ChatItem | undefined {
    const index = this.#indexById.get(id);
    return index === undefined ? undefined : this.#entries[index]?.item;
  }

  /** A native echo or a long turn may refer to a row older than the hot tail. */
  activeItem(id: string): ChatItem | undefined {
    return (
      this.item(id) ??
      (this.#scopeId === undefined ? undefined : this.#store?.activeItem(this.#scopeId, id))
    );
  }

  /** Only a live final frame is evidence of receipt. History and interrupted streams use put. */
  putFinal(item: ChatAssistantMessage): void {
    this.put({ ...item, streaming: false, receivedAt: this.#now() });
  }

  snapshot(): ChatSnapshot {
    const tailItems =
      this.#entries.length > this.#snapshotTailLimit
        ? this.#entries.slice(this.#entries.length - this.#snapshotTailLimit)
        : [...this.#entries];
    const oldestSeq = tailItems[0]?.seq ?? null;
    const hasOlder =
      this.#entries.length > tailItems.length ||
      this.#hasEvicted ||
      (oldestSeq !== null &&
        this.#store !== undefined &&
        this.#scopeId !== undefined &&
        this.#store.hasOlderThan(this.#scopeId, oldestSeq));
    return {
      epoch: this.#epoch,
      sequence: this.#sequence,
      state: { ...this.#state },
      items: tailItems,
      hasOlder,
      oldestSeq,
      subagents: [...this.#subagents],
    };
  }

  expectInternalPrompt(text: string): () => void {
    this.#internalPrompts.add(text);
    return () => this.#internalPrompts.delete(text);
  }

  setWaitedSubagent(id: string, waited: boolean): void {
    if (this.#waited.has(id) === waited) return;
    if (waited) this.#waited.add(id);
    else this.#waited.delete(id);
    if (this.#state.turn !== "working") this.setState({});
  }

  /** Appends an item, or replaces the one with the same id in place, persists it, and streams it. */
  put(item: ChatItem, meta?: ChatItemWriteMeta): void {
    // OpenCode echoes the optimistic prompt later with the same inbox id.
    if (item.kind === "user-message") {
      if (this.#internalItemIds.has(item.id)) return;
      if (this.#internalPrompts.delete(item.text)) {
        this.#internalItemIds.add(item.id);
        return;
      }
    }
    const budgeted = enforceItemBudget(item);
    let storedItem = budgeted;
    let seq: number;

    if (this.#store !== undefined && this.#scopeId !== undefined) {
      this.#dirtyIds.delete(budgeted.id);
      const effectiveMeta: ChatItemWriteMeta =
        meta?.runId !== undefined ? meta : { ...meta, runId: this.#runId };
      const written = this.#store.putItem(this.#scopeId, budgeted, effectiveMeta);
      seq = written.seq;
      storedItem = written.item;
    } else {
      const existingIndex = this.#indexById.get(budgeted.id);
      if (existingIndex !== undefined) {
        seq = this.#entries[existingIndex]!.seq;
      } else {
        seq = this.#localNextSeq++;
      }
    }

    const index = this.#indexById.get(storedItem.id);
    if (index === undefined) {
      this.#indexById.set(storedItem.id, this.#entries.length);
      this.#entries = [...this.#entries, { seq, item: storedItem }];
      this.#evictHotTail();
    } else {
      this.#entries = this.#entries.with(index, { seq, item: storedItem });
    }
    if (
      storedItem.kind === "user-message" &&
      storedItem.acceptedAt !== undefined &&
      !storedItem.steer &&
      storedItem.turn === undefined
    ) {
      this.#promptId = storedItem.id;
    }
    for (const observer of this.#itemObservers) observer(storedItem);
    this.#emit({ type: "item", item: storedItem });
  }

  /**
   * Retires one item: removes it from the hot tail, retires its persisted row, and streams the
   * removal. A client that does not hold it ignores the event; a fresh snapshot no longer lists it.
   */
  remove(itemId: string): void {
    const retired =
      this.#store !== undefined && this.#scopeId !== undefined
        ? this.#store.retireItem(this.#scopeId, itemId)
        : false;
    const held = this.#indexById.has(itemId);
    if (!held && !retired) return;
    if (held) {
      this.#entries = this.#entries.filter((entry) => entry.item.id !== itemId);
      this.#indexById = new Map(this.#entries.map((entry, index) => [entry.item.id, index]));
      this.#dirtyIds.delete(itemId);
    }
    this.#emit({ type: "remove", itemId });
  }

  /**
   * Called with every item put, before it reaches a watcher. The changes read model uses it to
   * recompute a task after a tool call; it must not consume the item or await anything.
   */
  observeItems(observer: (item: ChatItem) => void): () => void {
    this.#itemObservers.add(observer);
    return () => this.#itemObservers.delete(observer);
  }

  /**
   * Called with every new session state, after it is stored and before a watcher sees it. The chat
   * service uses it to notice a turn boundary: it may apply the next selection or start a queued
   * turn. It must not await or write back synchronously, or it would recurse through `setState`.
   */
  observeState(observer: (state: ChatSessionState) => void): () => void {
    this.#stateObservers.add(observer);
    return () => this.#stateObservers.delete(observer);
  }

  /**
   * Appends streamed text: the hot tail grows in RAM immediately and fans out as a delta while
   * SQLite writes are batched on a ~500 ms throttle.
   */
  appendText(itemId: string, text: string): void {
    if (text === "") return;
    const index = this.#indexById.get(itemId);
    const entry = index === undefined ? undefined : this.#entries[index];
    const item = entry?.item;
    if (
      index !== undefined &&
      entry !== undefined &&
      item !== undefined &&
      (item.kind === "assistant-message" || item.kind === "reasoning")
    ) {
      const appended = item.text + text;
      const budgeted = enforceItemBudget({ ...item, text: appended });
      this.#entries = this.#entries.with(index, { seq: entry.seq, item: budgeted });
      if (this.#store !== undefined && this.#scopeId !== undefined) {
        this.#dirtyIds.add(itemId);
        this.#scheduleFlush();
      }
      if (budgeted.kind === item.kind && budgeted.text !== appended) {
        // The item hit its size budget: send the truncated item so clients match the persisted form.
        this.#emit({ type: "item", item: budgeted });
        return;
      }
    }
    this.#emit({ type: "delta", itemId, text });
  }

  /**
   * Replaces the whole session state and streams it. The turn's clock is stamped here, at the one
   * place every driver changes the turn: entering `working` starts it, leaving `working` ends it,
   * and a repeated report of the same turn changes neither.
   */
  setState(patch: Partial<ChatSessionState>, options: { replay?: boolean } = {}): void {
    let turnUpdate: Extract<ChatEvent, { type: "state" }>["turnUpdate"];
    const next = { ...this.#state, ...patch };
    next.waitingOnSubagents =
      next.turn === "working" || this.#waited.size === 0
        ? null
        : {
            startedAt: this.#state.waitingOnSubagents?.startedAt ?? this.#now(),
            subagentIds: [...this.#waited],
          };
    if (patch.turn !== undefined && patch.turn !== this.#state.turn) {
      if (patch.turn !== "idle" && patch.startupPhase === undefined) {
        next.startupPhase = null;
      }
      const at = options.replay ? null : this.#now();
      if (patch.turn === "working") {
        next.turnStartedAt = at;
        next.turnEndedAt = null;
        if (at !== null) turnUpdate = this.#recordTurn({ startedAt: at });
      } else if (this.#state.turn === "working") {
        next.turnEndedAt = at;
        if (at !== null && next.turnStartedAt !== null && patch.turn !== "idle") {
          turnUpdate = this.#recordTurn({
            startedAt: next.turnStartedAt,
            endedAt: at,
            outcome: patch.turn,
          });
        }
      }
      if (patch.turn === "settled" || patch.turn === "aborted" || patch.turn === "error") {
        this.flush();
      }
      if (patch.turn !== "working" && (!options.replay || this.#state.turn === "working"))
        this.#promptId = undefined;
    }
    this.#state = next;
    for (const observer of this.#stateObservers) observer(this.#state);
    this.#emit({
      type: "state",
      state: { ...this.#state },
      ...(turnUpdate === undefined ? {} : { turnUpdate }),
    });
  }

  #recordTurn(turn: ChatTurnTiming) {
    const itemId = this.#promptId;
    if (itemId === undefined) return undefined;
    const prompt = this.activeItem(itemId);
    if (prompt?.kind !== "user-message") return undefined;
    const item = { ...prompt, turn };
    // Updating an evicted prompt through put would append it to the tail out of order.
    if (this.#scopeId !== undefined) this.#store?.updateItemPayload(this.#scopeId, item);
    const index = this.#indexById.get(itemId);
    if (index !== undefined)
      this.#entries = this.#entries.with(index, { ...this.#entries[index]!, item });
    return { itemId, turn };
  }

  /** Immediately flushes any throttled streaming text updates to SQLite. */
  flush(): void {
    if (this.#flushTimer !== undefined) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = undefined;
    }
    if (this.#store === undefined || this.#scopeId === undefined || this.#dirtyIds.size === 0) {
      this.#dirtyIds.clear();
      return;
    }
    for (const id of this.#dirtyIds) {
      const index = this.#indexById.get(id);
      if (index === undefined) continue;
      const entry = this.#entries[index];
      if (entry === undefined) continue;
      this.#store.updateItemPayload(this.#scopeId, entry.item);
    }
    this.#dirtyIds.clear();
  }

  /** The events after `after`, or undefined when they are gone and only a snapshot can help. */
  eventsAfter(after: number, epoch?: string): { sequence: number; event: ChatEvent }[] | undefined {
    if (epoch !== undefined && epoch !== this.#epoch) return undefined;
    if (!Number.isInteger(after) || after < 0 || after > this.#sequence) return undefined;
    if (after < this.#startAt) return undefined;
    const oldest = this.#events[0]?.sequence;
    if (oldest !== undefined && after + 1 < oldest) return undefined;
    return this.#events.filter((entry) => entry.sequence > after);
  }

  /**
   * Replaces the live generation after a rewind: flushes pending text, adopts the scope's new
   * epoch, rebuilds the hot tail from what the scope kept, and makes every watcher take a fresh
   * snapshot before any later event. The watch streams stay open, so a client sees the resync on
   * the stream it already holds instead of reconnecting to discover the change.
   */
  resetForRewind(epoch: string): void {
    this.flush();
    this.#epoch = epoch;
    this.#entries = [];
    this.#indexById.clear();
    this.#hasEvicted = false;
    if (this.#store !== undefined && this.#scopeId !== undefined) {
      const tail = this.#store.tail(this.#scopeId, this.#hotTailLimit);
      this.#entries = tail.items;
      this.#hasEvicted = tail.hasOlder;
      for (let i = 0; i < this.#entries.length; i += 1) {
        this.#indexById.set(this.#entries[i]!.item.id, i);
      }
    }
    this.#events = [];
    this.#resyncRequired = true;
    this.#notify();
  }

  /** Flushes pending writes and ends every watch once existing events have been delivered. */
  close(): void {
    if (this.#closed) return;
    this.flush();
    this.#closed = true;
    this.#notify();
  }

  /**
   * `chat.watch`: a tail snapshot when `after` is absent, `epoch` mismatches, or events are no
   * longer replayable; else the missed events, then every later event.
   */
  async *watch(
    after: number | undefined,
    signal: AbortSignal | undefined,
    epoch?: string,
  ): AsyncGenerator<ChatStreamMessage> {
    let cursor = after;
    const replay = cursor === undefined ? undefined : this.eventsAfter(cursor, epoch);
    if (cursor === undefined || replay === undefined) {
      const snapshot = this.snapshot();
      this.#resyncRequired = false;
      cursor = snapshot.sequence;
      yield { type: "snapshot", snapshot };
    } else {
      for (const entry of replay) {
        yield { type: "event", sequence: entry.sequence, event: entry.event };
        cursor = entry.sequence;
      }
    }
    let wake: (() => void) | undefined;
    const listener = () => wake?.();
    const onAbort = () => wake?.();
    this.#listeners.add(listener);
    signal?.addEventListener("abort", onAbort);
    try {
      // oxlint-disable-next-line no-unmodified-loop-condition -- `aborted` flips from the abort listener
      while (!signal?.aborted) {
        if (this.#resyncRequired) {
          this.#resyncRequired = false;
          const snapshot = this.snapshot();
          cursor = snapshot.sequence;
          yield { type: "snapshot", snapshot };
          continue;
        }
        const pending = this.eventsAfter(cursor);
        if (pending === undefined) {
          const snapshot = this.snapshot();
          cursor = snapshot.sequence;
          yield { type: "snapshot", snapshot };
          continue;
        }
        if (pending.length > 0) {
          for (const entry of pending) {
            yield { type: "event", sequence: entry.sequence, event: entry.event };
            cursor = entry.sequence;
          }
          continue;
        }
        if (this.#closed) return;
        // oxlint-disable-next-line no-await-in-loop -- one wait per change is the point
        await new Promise<void>((resolve) => (wake = resolve));
        wake = undefined;
      }
    } finally {
      this.#listeners.delete(listener);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  #evictHotTail(): void {
    if (this.#entries.length <= this.#hotTailLimit) return;
    const drop = this.#entries.length - this.#hotTailLimit;
    // Flush any dirty item that is about to leave the hot tail so its latest text is durable.
    if (this.#store !== undefined && this.#scopeId !== undefined && this.#dirtyIds.size > 0) {
      for (let i = 0; i < drop; i += 1) {
        const evicted = this.#entries[i]!;
        if (this.#dirtyIds.delete(evicted.item.id)) {
          this.#store.updateItemPayload(this.#scopeId, evicted.item);
        }
      }
    }
    this.#entries = this.#entries.slice(drop);
    this.#hasEvicted = true;
    this.#indexById.clear();
    for (let i = 0; i < this.#entries.length; i += 1) {
      this.#indexById.set(this.#entries[i]!.item.id, i);
    }
  }

  #scheduleFlush(): void {
    if (this.#flushTimer !== undefined) return;
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = undefined;
      this.flush();
    }, this.#flushIntervalMs);
    this.#flushTimer.unref();
  }

  #emit(event: ChatEvent): void {
    this.#sequence += 1;
    this.#events.push({ sequence: this.#sequence, event });
    if (this.#events.length > MAX_REPLAYED_EVENTS) this.#events.shift();
    this.#notify();
  }

  #notify(): void {
    for (const listener of this.#listeners) listener();
  }
}
