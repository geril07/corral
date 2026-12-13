import type { ChatStreamMessage, ChatSubagentDescriptor } from "@corral/protocol/chat";
import { redactHandoffText } from "./chat-handoff.ts";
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
  model?: string | null;
  startedAt?: number | null;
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
  activeCount(): number;
  setWaited(id: string, waited: boolean): void;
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
  onActivity?: () => void;
}

export class SqliteChatSubagentHost implements ChatSubagentHost {
  readonly sessionId: string;
  readonly #store: ChatTimelineStore;
  readonly #root: ChatTimeline;
  readonly #runId: string | null;
  readonly #onActivity: (() => void) | undefined;
  readonly #now: () => number;
  readonly #activeIds = new Set<string>();
  readonly #timelines = new Map<string, ChatTimeline>();

  constructor(options: ChatSubagentHostOptions) {
    this.sessionId = options.sessionId;
    this.#store = options.store;
    this.#root = options.root;
    this.#runId = options.runId;
    this.#onActivity = options.onActivity;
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
      status: existing?.status ?? input.status ?? "running",
      startedAt: existing
        ? (existing.startedAt ?? null)
        : input.startedAt === undefined
          ? now
          : input.startedAt,
      endedAt: existing?.endedAt ?? null,
      resultPreview: existing?.resultPreview ?? null,
      model: input.model ?? existing?.model ?? null,
      stoppable: existing?.stoppable ?? false,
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
    normalizeStatus(descriptor);
    const scope = this.#store.getOrCreateChildScope(
      this.sessionId,
      input.id,
      descriptor.origin,
      JSON.stringify(descriptor),
    );
    this.#persist(descriptor);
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
    this.#publish(descriptor, existing);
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
    if (descriptor.origin === "provider_native" && !active(existing)) {
      descriptor.resultPreview = existing.resultPreview;
      descriptor.endedAt = existing.endedAt;
      if (active(descriptor)) descriptor.status = existing.status;
    }
    normalizeStatus(descriptor);
    if (!active(descriptor) && active(existing)) {
      const timeline = this.timeline(id);
      timeline?.flush();
      descriptor.endedAt = patch.endedAt === undefined ? descriptor.updatedAt : patch.endedAt;
      if (descriptor.origin === "provider_native") {
        const last = timeline
          ?.snapshot()
          .items.findLast(
            ({ item }) => item.kind === "assistant-message" || item.kind === "error",
          )?.item;
        descriptor.resultPreview = resultPreview(
          last?.kind === "assistant-message" || last?.kind === "error"
            ? last.text
            : patch.resultPreview,
        );
      }
      this.setWaited(id, false);
    }
    this.#persist(descriptor);
    this.#publish(descriptor, existing);
    return descriptor;
  }

  finish(id: string, status: ChatSubagentDescriptor["status"]): void {
    this.update(id, { status });
  }

  descriptor(id: string): ChatSubagentDescriptor | undefined {
    return (
      this.#root.subagents.find((entry) => entry.id === id) ??
      this.#store.listSubagents(this.sessionId).find((entry) => entry.id === id)
    );
  }

  timeline(id: string): ChatTimeline | undefined {
    return this.#timelines.get(id);
  }

  anyRunning(): boolean {
    return this.activeCount() > 0;
  }

  activeCount(): number {
    return this.#activeIds.size;
  }

  setWaited(id: string, waited: boolean): void {
    this.#root.setWaitedSubagent(id, waited);
  }

  #publish(descriptor: ChatSubagentDescriptor, previous?: ChatSubagentDescriptor): void {
    const oldCount = this.activeCount();
    if (active(descriptor)) this.#activeIds.add(descriptor.id);
    else this.#activeIds.delete(descriptor.id);
    this.#root.putSubagent(descriptor);
    if (!active(descriptor) && (!previous || active(previous))) {
      appendResult(this.#root, descriptor);
    }
    if (this.activeCount() !== oldCount) this.#onActivity?.();
  }

  list(): ChatSubagentDescriptor[] {
    return [...this.#root.subagents];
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
    this.#activeIds.clear();
  }

  #persist(descriptor: ChatSubagentDescriptor): void {
    const scope = this.#store.getScope(this.sessionId, descriptor.id);
    if (scope === undefined) return;
    this.#store.updateScopeDescriptor(
      scope.id,
      descriptor.origin,
      JSON.stringify({ ...descriptor, stoppable: false }),
    );
  }
}

export function active(descriptor: ChatSubagentDescriptor): boolean {
  return descriptor.status === "running" || descriptor.status === "waiting";
}

function normalizeStatus(descriptor: ChatSubagentDescriptor): void {
  if (active(descriptor)) {
    descriptor.status = (descriptor.pendingRequestCount ?? 0) > 0 ? "waiting" : "running";
  } else {
    descriptor.stoppable = false;
    descriptor.pendingRequestCount = 0;
  }
}

export function resultPreview(text: string | null | undefined): string | null {
  if (!text) return null;
  const plain = redactHandoffText(text)
    .replace(/^\s*(?:(?:#{1,6}|>|[-+*]|\d+\.)\s+)+/gm, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*+|`+|~~|__/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!plain || /^(?:\(no reply\)|\(no output\)|\.{3}|…)$/i.test(plain)) return null;
  const chars = Array.from(plain);
  return chars.length > 260 ? `${chars.slice(0, 259).join("").trimEnd()}…` : plain;
}

export function appendResult(root: ChatTimeline, descriptor: ChatSubagentDescriptor): void {
  const {
    status,
    origin,
    title,
    model,
    endedAt,
    resultPreview,
    id: subagentId,
    kind: agentKind,
  } = descriptor;
  if (status === "running" || status === "waiting") return;
  // Resumed child drivers can reuse message ids, so only the parent sequence advances reliably.
  const id = `subagent-result:${subagentId}:${origin === "corral_managed" ? root.nextSeq : "native"}`;
  if (root.activeItem(id)) return;
  root.put({
    kind: "subagent-result",
    id,
    subagentId,
    origin,
    agentKind,
    title,
    model,
    status,
    endedAt: endedAt ?? null,
    resultPreview: resultPreview ?? null,
    timestamp: endedAt ?? descriptor.updatedAt,
  });
}
