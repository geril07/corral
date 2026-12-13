import type { ChatAnswer, ChatSubagentDescriptor } from "@corral/protocol/chat";
import {
  OpenCodeProjection,
  openCodePermissionDecision,
  openCodePermissionItem,
} from "./opencode-projection.ts";
import type { ChatSubagentHost } from "./subagent-host.ts";
import type { ChatTimeline } from "./timeline.ts";

/** The HTTP reads and writes the tracker needs from the driver's OpenCode server client. */
export interface OpenCodeChildApi {
  now(): number;
  dialogTimeoutMs: number;
  children(parentId: string): Promise<unknown[]>;
  session(id: string): Promise<unknown>;
  history(id: string): Promise<{ messages: unknown[]; truncated: boolean }>;
  permissions(id: string): Promise<unknown[]>;
  reply(childId: string, requestId: string, decision: string): Promise<void>;
}

interface ChildSession {
  id: string;
  parentId: string | null;
  title: string | null;
  timeline: ChatTimeline;
  projection: OpenCodeProjection;
}

interface BubbledPermission {
  itemId: string;
  childId: string;
  requestId: string;
  timer: NodeJS.Timeout;
}

const MAX_DEPTH = 16;

/**
 * OpenCode child sessions: every session on the shared server whose `parentID` is this session or
 * a tracked descendant. Each child gets its own `chat_scopes` row and projection; its permissions
 * become parent-scope requests because the child's own timeline has no composer to answer them.
 */
export class OpenCodeSubagentTracker {
  readonly #host: ChatSubagentHost;
  readonly #mainSessionId: string;
  readonly #mainTimeline: ChatTimeline;
  readonly #api: OpenCodeChildApi;
  readonly #children = new Map<string, ChildSession>();
  readonly #bubbled = new Map<string, BubbledPermission>();
  readonly #adopting = new Set<string>();

  constructor(
    host: ChatSubagentHost,
    mainSessionId: string,
    mainTimeline: ChatTimeline,
    api: OpenCodeChildApi,
  ) {
    this.#host = host;
    this.#mainSessionId = mainSessionId;
    this.#mainTimeline = mainTimeline;
    this.#api = api;
  }

  /** Lists the main session's children and their descendants, adopting each. */
  async hydrate(): Promise<void> {
    await this.#walk(this.#mainSessionId, 0);
  }

  /** A `session.created` frame: adopt the session when its parent is this tree. */
  async observeCreated(sessionId: string): Promise<void> {
    if (sessionId === this.#mainSessionId) return;
    if (this.#children.has(sessionId)) return;
    await this.#adoptById(sessionId);
    const child = this.#children.get(sessionId);
    if (child !== undefined) await this.#walk(child.id, 1);
  }

  /** Routes a child event; `false` when it names no tracked child. */
  onEvent(type: string, data: Record<string, unknown>, replay: boolean): boolean {
    const sessionId = stringOrUndefined(data["sessionID"]);
    if (sessionId === undefined || sessionId === this.#mainSessionId) return false;
    const child = this.#children.get(sessionId);
    if (child === undefined) return false;
    if (type === "permission.asked") {
      this.#bubble(child, data);
      return true;
    }
    if (type === "permission.replied") {
      this.#closeBubbled(child.id, stringOrUndefined(data["requestID"]));
      return true;
    }
    if (type === "session.deleted") {
      this.#host.finish(child.id, "canceled");
      return true;
    }
    child.projection.applyEvent({ type, data }, { replay });
    this.#trackStatus(child, type, data, replay);
    return true;
  }

  /** Answers a bubbled child permission; `false` when the item is not one. */
  respond(itemId: string, value: ChatAnswer): boolean {
    const pending = this.#bubbled.get(itemId);
    if (pending === undefined) return false;
    this.#bubbled.delete(itemId);
    this.#syncPending(pending.childId);
    clearTimeout(pending.timer);
    const item = this.#mainTimeline.item(itemId);
    if (item?.kind === "user-request") {
      this.#mainTimeline.put({
        ...item,
        status: value === null ? "dismissed" : "answered",
        answer: value ?? null,
      });
    }
    void this.#api
      .reply(pending.childId, pending.requestId, openCodePermissionDecision(value))
      .catch(() => undefined);
    return true;
  }

  anyRunning(): boolean {
    return this.#host.anyRunning();
  }

  flush(): void {
    for (const child of this.#children.values()) child.timeline.flush();
  }

  close(): void {
    for (const pending of this.#bubbled.values()) clearTimeout(pending.timer);
    this.#bubbled.clear();
  }

  async #walk(parentId: string, depth: number): Promise<void> {
    if (depth > MAX_DEPTH) return;
    let children: unknown[];
    try {
      children = await this.#api.children(parentId);
    } catch {
      return;
    }
    for (const raw of children) {
      const info = isRecord(raw);
      if (info === undefined) continue;
      const id = stringOrUndefined(info["id"]);
      if (id === undefined || id === this.#mainSessionId) continue;
      // oxlint-disable-next-line no-await-in-loop -- each child is adopted once, in order
      await this.#adopt(info);
      // oxlint-disable-next-line no-await-in-loop -- a tracked child's own children follow
      await this.#walk(id, depth + 1);
    }
  }

  async #adoptById(sessionId: string): Promise<void> {
    if (this.#adopting.has(sessionId) || this.#children.has(sessionId)) return;
    this.#adopting.add(sessionId);
    try {
      const info = isRecord(await this.#api.session(sessionId));
      if (info !== undefined) await this.#adopt(info);
    } catch {
      // A session that cannot be read is not adopted; a later frame may name it again.
    } finally {
      this.#adopting.delete(sessionId);
    }
  }

  async #adopt(info: JsonRecord): Promise<void> {
    const id = stringOrUndefined(info["id"]);
    if (id === undefined || id === this.#mainSessionId || this.#children.has(id)) return;
    const parentId = stringOrUndefined(info["parentID"]) ?? null;
    const isChild =
      parentId === this.#mainSessionId || (parentId !== null && this.#children.has(parentId));
    if (!isChild) return;
    const title = stringOrUndefined(info["title"]) ?? stringOrUndefined(info["name"]) ?? null;
    const timeline = this.#host.open({
      id,
      parentSubagentId: parentId === this.#mainSessionId ? null : parentId,
      kind: "opencode",
      model: modelOf(info) ?? null,
      toolCallId: null,
      title,
      subtitle: null,
      status: "running",
    });
    const projection = new OpenCodeProjection(timeline, {
      now: () => this.#api.now(),
      dialogTimeoutMs: this.#api.dialogTimeoutMs,
    });
    const child: ChildSession = { id, parentId, title, timeline, projection };
    this.#children.set(id, child);
    try {
      const history = await this.#api.history(id);
      projection.loadHistory(history.messages);
      const status = statusFromHistory(history.messages);
      if (status !== undefined) this.#host.update(id, { status, endedAt: null });
      if (history.truncated) {
        timeline.put({
          kind: "notice",
          id: "notice:subagent-history",
          text: "Earlier subagent messages were not loaded.",
        });
      }
      const permissions = await this.#api.permissions(id);
      for (const request of permissions) {
        const record = isRecord(request);
        if (record !== undefined) this.#bubble(child, record);
      }
    } catch {
      // A child whose transcript cannot be read still exists; its live events keep arriving.
    }
  }

  #bubble(child: ChildSession, data: Record<string, unknown>): void {
    const requestId = stringOrUndefined(data["id"]);
    if (requestId === undefined) return;
    const itemId = `subagent:permission:${child.id}:${requestId}`;
    if (this.#bubbled.has(itemId)) return;
    const item = openCodePermissionItem(
      itemId,
      data,
      this.#api.now(),
      this.#api.dialogTimeoutMs,
      child.title,
    );
    if (item === null) return;
    this.#mainTimeline.put(item);
    const timer = setTimeout(
      () => {
        const pending = this.#bubbled.get(itemId);
        if (pending === undefined) return;
        this.#bubbled.delete(itemId);
        this.#syncPending(pending.childId);
        const current = this.#mainTimeline.item(itemId);
        if (current?.kind === "user-request" && current.status === "pending") {
          this.#mainTimeline.put({ ...current, status: "expired" });
        }
      },
      Math.max(1, this.#api.dialogTimeoutMs),
    );
    timer.unref();
    this.#bubbled.set(itemId, { itemId, childId: child.id, requestId, timer });
    this.#syncPending(child.id);
  }

  #syncPending(childId: string): void {
    const pendingRequestCount = [...this.#bubbled.values()].filter(
      (entry) => entry.childId === childId,
    ).length;
    this.#host.update(childId, { pendingRequestCount });
  }

  #closeBubbled(childId: string, requestId: string | undefined): void {
    if (requestId === undefined) return;
    const itemId = `subagent:permission:${childId}:${requestId}`;
    const pending = this.#bubbled.get(itemId);
    if (pending === undefined) return;
    this.#bubbled.delete(itemId);
    this.#syncPending(pending.childId);
    clearTimeout(pending.timer);
    const item = this.#mainTimeline.item(itemId);
    if (item?.kind === "user-request" && item.status === "pending") {
      // Another frontend answered it: the item settles, but this server did not choose the value.
      this.#mainTimeline.put({ ...item, status: "answered" });
    }
  }

  #trackStatus(
    child: ChildSession,
    type: string,
    data: Record<string, unknown>,
    replay: boolean,
  ): void {
    const status = statusOf(type, data);
    const model = modelOf(data);
    if (status === undefined && !model) return;
    const error =
      stringOrUndefined(data["error"]) ?? stringOrUndefined(isRecord(data["error"])?.["message"]);
    this.#host.update(child.id, {
      ...(status && { status }),
      ...(replay && status && status !== "running" && { endedAt: null }),
      ...(model && { model }),
      ...(error && { resultPreview: error }),
    });
    if (status === "completed" || status === "failed" || status === "canceled") {
      // A finished child still has a live timeline until this frontend closes; leave it readable.
      child.timeline.flush();
    }
  }
}

function statusOf(
  type: string,
  data: Record<string, unknown>,
): ChatSubagentDescriptor["status"] | undefined {
  switch (type) {
    case "session.execution.started":
    case "session.step.started":
      return "running";
    case "session.execution.succeeded":
      return "completed";
    case "session.execution.interrupted":
      return "canceled";
    case "session.execution.failed":
      return "failed";
    case "session.step.failed":
      return "failed";
    case "session.idle": {
      const outcome = stringOrUndefined(data["outcome"]);
      if (outcome === "failed") return "failed";
      if (outcome === "interrupted") return "canceled";
      return "completed";
    }
    default:
      return undefined;
  }
}

/** A rebuilt child transcript's last `idle` outcome; `running` when it has none. */
function statusFromHistory(
  messages: readonly unknown[],
): ChatSubagentDescriptor["status"] | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const record = isRecord(messages[index]);
    if (record?.["type"] !== "idle") continue;
    const outcome = stringOrUndefined(record["outcome"]);
    if (outcome === "failed") return "failed";
    if (outcome === "interrupted") return "canceled";
    return "completed";
  }
  return undefined;
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): JsonRecord | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return Object.assign({}, value) as JsonRecord;
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function modelOf(data: JsonRecord): string | undefined {
  return (
    stringOrUndefined(data["modelID"]) ??
    stringOrUndefined(data["model"]) ??
    stringOrUndefined(isRecord(data["model"])?.["id"]) ??
    stringOrUndefined(isRecord(data["model"])?.["modelID"])
  );
}
