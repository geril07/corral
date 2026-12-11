import type { ChatStreamMessage, ChatSubagentDescriptor } from "@corral/protocol/chat";
import type { ChatTimelineStore } from "./chat-timeline-store.ts";
import { ChatTimeline } from "./timeline.ts";

/** What a driver supplies to create or refresh one child conversation. */
export interface ChatSubagentInput {
  id: string;
  parentSubagentId?: string | null;
  origin?: ChatSubagentDescriptor["origin"];
  kind: ChatSubagentDescriptor["kind"];
  runId?: string | null;
  toolCallId?: string | null;
  title?: string | null;
  subtitle?: string | null;
  status?: ChatSubagentDescriptor["status"];
  cwd?: string | null;
  branch?: string | null;
  pendingRequestCount?: number;
  createdAt?: number;
}

/**
 * The child conversations of one live frontend. A driver opens a child when its provider reports
 * one, writes that child's items through the returned timeline, and finishes it when the provider
 * says so. The host persists every descriptor on its `chat_scopes` row and streams descriptor
 * changes into the main timeline, so a client that cannot launch a driver still sees them through
 * `chat.subagents`.
 */
export interface ChatSubagentHost {
  readonly sessionId: string;
  open(input: ChatSubagentInput): ChatTimeline;
  update(id: string, patch: Partial<ChatSubagentDescriptor>): ChatSubagentDescriptor | undefined;
  finish(id: string, status: ChatSubagentDescriptor["status"]): void;
  descriptor(id: string): ChatSubagentDescriptor | undefined;
  timeline(id: string): ChatTimeline | undefined;
  anyRunning(): boolean;
  list(): ChatSubagentDescriptor[];
  /** The child's live timeline, or undefined when this frontend never opened it. */
  watch(
    id: string,
    after: number | undefined,
    signal: AbortSignal | undefined,
    epoch?: string,
  ): AsyncGenerator<ChatStreamMessage> | undefined;
  flush(): void;
  close(): void;
}

export interface ChatSubagentHostOptions {
  sessionId: string;
  store: ChatTimelineStore;
  root: ChatTimeline;
  runId: string | null;
  now?: () => number;
}

export class SqliteChatSubagentHost implements ChatSubagentHost {
  readonly sessionId: string;
  readonly #store: ChatTimelineStore;
  readonly #root: ChatTimeline;
  readonly #runId: string | null;
  readonly #now: () => number;
  readonly #timelines = new Map<string, ChatTimeline>();

  constructor(options: ChatSubagentHostOptions) {
    this.sessionId = options.sessionId;
    this.#store = options.store;
    this.#root = options.root;
    this.#runId = options.runId;
    this.#now = options.now ?? Date.now;
  }

  open(input: ChatSubagentInput): ChatTimeline {
    const existing = this.descriptor(input.id);
    const now = this.#now();
    const descriptor: ChatSubagentDescriptor = {
      id: input.id,
      parentSubagentId: input.parentSubagentId ?? existing?.parentSubagentId ?? null,
      origin: input.origin ?? existing?.origin ?? "provider_native",
      kind: input.kind,
      runId: input.runId === undefined ? (existing?.runId ?? this.#runId) : input.runId,
      toolCallId: input.toolCallId ?? existing?.toolCallId ?? null,
      title: input.title ?? existing?.title ?? null,
      subtitle: input.subtitle ?? existing?.subtitle ?? null,
      status: input.status ?? existing?.status ?? "running",
      ...(input.cwd !== undefined
        ? { cwd: input.cwd }
        : existing?.cwd !== undefined
          ? { cwd: existing.cwd }
          : {}),
      ...(input.branch !== undefined
        ? { branch: input.branch }
        : existing?.branch !== undefined
          ? { branch: existing.branch }
          : {}),
      ...(input.pendingRequestCount !== undefined
        ? { pendingRequestCount: input.pendingRequestCount }
        : existing?.pendingRequestCount !== undefined
          ? { pendingRequestCount: existing.pendingRequestCount }
          : {}),
      createdAt: existing?.createdAt ?? input.createdAt ?? now,
      updatedAt: now,
    };
    const scope = this.#store.getOrCreateChildScope(
      this.sessionId,
      input.id,
      descriptor.origin,
      JSON.stringify(descriptor),
    );
    this.#store.updateScopeDescriptor(scope.id, descriptor.origin, JSON.stringify(descriptor));
    let timeline = this.#timelines.get(input.id);
    if (timeline === undefined) {
      timeline = new ChatTimeline({
        startAt: Math.max(scope.nextSeq, now),
        epoch: scope.epoch,
        scopeId: scope.id,
        runId: descriptor.runId,
        store: this.#store,
      });
      this.#timelines.set(input.id, timeline);
    }
    this.#root.putSubagent(descriptor);
    return timeline;
  }

  update(id: string, patch: Partial<ChatSubagentDescriptor>): ChatSubagentDescriptor | undefined {
    const existing = this.descriptor(id);
    if (existing === undefined) return undefined;
    const descriptor: ChatSubagentDescriptor = {
      ...existing,
      ...patch,
      id,
      updatedAt: this.#now(),
    };
    this.#persist(descriptor);
    this.#root.putSubagent(descriptor);
    return descriptor;
  }

  finish(id: string, status: ChatSubagentDescriptor["status"]): void {
    this.update(id, { status });
  }

  descriptor(id: string): ChatSubagentDescriptor | undefined {
    return this.#store.listSubagents(this.sessionId).find((entry) => entry.id === id);
  }

  timeline(id: string): ChatTimeline | undefined {
    return this.#timelines.get(id);
  }

  anyRunning(): boolean {
    return this.#store.listSubagents(this.sessionId).some((entry) => entry.status === "running");
  }

  list(): ChatSubagentDescriptor[] {
    return this.#store.listSubagents(this.sessionId);
  }

  watch(
    id: string,
    after: number | undefined,
    signal: AbortSignal | undefined,
    epoch?: string,
  ): AsyncGenerator<ChatStreamMessage> | undefined {
    const live = this.#timelines.get(id);
    if (live !== undefined) return live.watch(after, signal, epoch);
    // A child written by an earlier frontend has no live timeline after a resume. Reopen its
    // scope from SQLite so the drill-in reads it cold instead of failing as unavailable.
    const scope = this.#store.getScope(this.sessionId, id);
    const descriptor = this.descriptor(id);
    if (scope === undefined || descriptor === undefined) return undefined;
    const timeline = new ChatTimeline({
      startAt: Math.max(scope.nextSeq, this.#now()),
      epoch: scope.epoch,
      scopeId: scope.id,
      runId: descriptor.runId,
      store: this.#store,
    });
    this.#timelines.set(id, timeline);
    return timeline.watch(after, signal, epoch);
  }

  flush(): void {
    for (const timeline of this.#timelines.values()) timeline.flush();
  }

  close(): void {
    for (const timeline of this.#timelines.values()) timeline.close();
    this.#timelines.clear();
  }

  #persist(descriptor: ChatSubagentDescriptor): void {
    const scope = this.#store.getScope(this.sessionId, descriptor.id);
    if (scope === undefined) return;
    this.#store.updateScopeDescriptor(scope.id, descriptor.origin, JSON.stringify(descriptor));
  }
}
