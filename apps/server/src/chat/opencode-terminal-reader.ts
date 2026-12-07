import type { ChatModel } from "@corral/protocol/chat";
import type { ChatTimeline } from "./timeline.ts";
import { openCodeMessagePath, readOpenCodeHistory } from "./opencode-history.ts";
import { readOpenCodePending } from "./opencode-pending.ts";
import { OpenCodeProjection } from "./opencode-projection.ts";
import { openCodeAuthHeaders, type OpenCodeServerAddress } from "./opencode-server.ts";
import { ServerSentEvents } from "./server-sent-events.ts";

const RECONNECT_DELAY_MS = 250;
const RECONNECT_ATTEMPTS = 3;
const READY_TIMEOUT_MS = 15_000;
const REQUEST_TIMEOUT_MS = 10_000;

export class TerminalChatReaderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TerminalChatReaderError";
  }
}

/**
 * Read-only projection of one native OpenCode conversation for the terminal-backed chat view.
 * Unlike `OpenCodeDriver` it never creates a session, prompts, aborts, answers or accepts a
 * permission: the running TUI stays the one writer. History is the native transcript, and the
 * model and variant shown are whatever the agent last confirmed for this conversation.
 */
export class OpenCodeTerminalReader {
  readonly timeline: ChatTimeline;
  readonly #server: OpenCodeServerAddress;
  readonly #sessionId: string;
  readonly #projection: OpenCodeProjection;
  readonly #ready = Promise.withResolvers<void>();
  readonly #abort = new AbortController();
  #body: ReadableStream<Uint8Array> | undefined;
  #closed = false;
  #hydrated = false;
  #connecting = false;
  #readyTimer: NodeJS.Timeout | undefined;
  #pendingGeneration = 0;
  #pendingReading = false;
  #modelGeneration = 0;
  #modelReading = false;
  readonly #onInvalidated: (() => void) | undefined;

  constructor(options: {
    server: OpenCodeServerAddress;
    sessionId: string;
    timeline: ChatTimeline;
    dialogTimeoutMs?: number;
    /** Ends the current watch when a rebuild would otherwise upsert over a native rollback. */
    onInvalidated?: () => void;
  }) {
    this.#server = options.server;
    this.#sessionId = options.sessionId;
    this.timeline = options.timeline;
    this.#onInvalidated = options.onInvalidated;
    // A request event is not projected: this view cannot answer it, and an item that looks
    // answerable would be a control that silently does nothing.
    this.#projection = new OpenCodeProjection(this.timeline, {
      now: () => Date.now(),
      dialogTimeoutMs: options.dialogTimeoutMs ?? 10 * 60 * 1000,
      publishHistoryModel: false,
    });
    void this.#ready.promise.catch(() => undefined);
  }

  /** Resolves once the conversation and its transcript have been read at least once. */
  whenReady(): Promise<void> {
    return this.#ready.promise;
  }

  get closed(): boolean {
    return this.#closed;
  }

  start(): void {
    this.#readyTimer = setTimeout(
      () => this.#fail("the opencode conversation did not answer in time"),
      READY_TIMEOUT_MS,
    ).unref();
    void this.#run();
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    clearTimeout(this.#readyTimer);
    this.#abort.abort();
    if (!this.#hydrated) this.#ready.reject(new Error("the conversation read stopped"));
    void this.#body?.cancel().catch(() => undefined);
    this.timeline.close();
  }

  async #run(): Promise<void> {
    let attempts = 0;
    while (!this.#closed) {
      // oxlint-disable-next-line no-await-in-loop -- one connection attempt per iteration is the point
      const outcome = await this.#connect();
      if (this.#hydrated && !this.#closed) this.timeline.setState({ transcriptStale: true });
      if (outcome === "connected") {
        attempts = 0;
        if (this.#closed) return;
        // oxlint-disable-next-line no-await-in-loop -- the stream ended; one delay before reconnecting
        await delay(RECONNECT_DELAY_MS);
        continue;
      }
      attempts += 1;
      if (!this.#hydrated && attempts >= RECONNECT_ATTEMPTS) {
        this.#fail(outcome);
        return;
      }
      // oxlint-disable-next-line no-await-in-loop -- one reconnect attempt per iteration is the point
      await delay(RECONNECT_DELAY_MS);
    }
  }

  async #connect(): Promise<string> {
    if (this.#connecting) return "already connecting";
    this.#connecting = true;
    const buffered: unknown[] = [];
    let connected = false;
    try {
      // No abort signal on the stream: aborting a fetch with an open body destroys an undici
      // response with an error nobody can observe. Cancelling the body stops the read instead.
      const response = await fetch(this.#url("/api/event"), {
        headers: {
          ...openCodeAuthHeaders(this.#server),
          accept: "text/event-stream",
          "cache-control": "no-cache",
        },
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return `the opencode server answered ${response.status} for its events`;
      }
      const body = response.body;
      if (body === null) return "the opencode server sent no event stream";
      this.#body = body;
      if (this.#closed) {
        await body.cancel().catch(() => undefined);
        return "connected";
      }
      const parser = new ServerSentEvents();
      const decoder = new TextDecoder();
      for await (const chunk of body) {
        if (this.#closed) return "connected";
        const events = parser.push(decoder.decode(chunk, { stream: true }));
        for (const event of events) {
          if (!connected) {
            buffered.push(event);
            if (typeOfEvent(event) === "server.connected") {
              connected = true;
              if (this.#hydrated) {
                // A reconnect would upsert the rebuilt history over rows a native revert deleted.
                // End this watch instead; the client receives a fresh snapshot from a new reader.
                this.#invalidate();
                return "connected";
              }
              // oxlint-disable-next-line no-await-in-loop -- hydrate once, before the buffered events
              const failure = await this.#hydrate();
              if (failure !== undefined) return failure;
              for (const queued of buffered.splice(0)) this.#onEvent(queued, true);
            }
            continue;
          }
          this.#onEvent(event);
        }
      }
      return connected ? "connected" : "the opencode event stream ended before it connected";
    } catch (error) {
      if (this.#closed) return "connected";
      return `lost the opencode server: ${error instanceof Error ? error.message : String(error)}`;
    } finally {
      this.#connecting = false;
      this.#body = undefined;
    }
  }

  async #hydrate(): Promise<string | undefined> {
    try {
      const info = await this.#json("GET", `/api/session/${encodeURIComponent(this.#sessionId)}`);
      this.#applySessionInfo(info);
      const history = await readOpenCodeHistory(
        (cursor) => this.#json("GET", openCodeMessagePath(this.#sessionId, cursor)),
        { signal: this.#abort.signal },
      );
      if (!history.complete)
        throw new TerminalChatReaderError(
          `the conversation history is incomplete: ${history.failure ?? "a page could not be read"}`,
        );
      this.#projection.loadHistory(history.messages);
      // History carries the model each old turn used; the session info is the agent's current
      // selection and has to win, or a model switched in the TUI would be hidden by yesterday's turn.
      this.#applySessionInfo(info);
      await this.#refreshPending();
      this.timeline.setState({ transcriptStale: false });
      this.#hydrated = true;
      clearTimeout(this.#readyTimer);
      this.#ready.resolve();
      return undefined;
    } catch (error) {
      if (this.#closed) return "closed";
      return error instanceof Error ? error.message : String(error);
    }
  }

  /** Records the last values the agent confirmed for this conversation, never a TUI-local choice. */
  #applySessionInfo(info: unknown): void {
    if (this.#closed) return;
    const data = recordField(info, "data") ?? info;
    const model = modelOf(recordField(data, "model"));
    if (model !== null)
      this.timeline.setState({
        model,
        variant: variantOf(recordField(data, "model")) ?? null,
      });
    // The transcript's last idle describes the turn that ended; a busy session is the turn that
    // is running now. Applied after history so that ending does not hide a live turn.
    if (busy(recordField(data, "time"))) this.timeline.setState({ turn: "working" });
  }

  #onEvent(event: unknown, replay = false): void {
    if (this.#closed) return;
    const type = typeOfEvent(event);
    if (type === undefined) return;
    const data = recordOf(recordField(event, "data"));
    if (data === undefined) return;
    const sessionId =
      stringField(data, "sessionID") ?? stringField(recordOf(data["form"]), "sessionID");
    if (sessionId !== this.#sessionId) return;
    if (type === "session.model.selected") {
      // The event says a choice happened, not that it is still the latest one. A queued event can
      // predate the REST snapshot, so re-read the serialized value instead of publishing the event.
      this.#invalidateModel();
      return;
    }
    if (type.startsWith("permission.") || type.startsWith("form.")) {
      // Descendant and location-global requests block the same TUI, so any request event asks for
      // a fresh family-wide read rather than mutating an exact-session list.
      this.#invalidatePending();
      return;
    }
    if (type.startsWith("session.revert.")) {
      this.#invalidate();
      return;
    }
    this.#projection.applyEvent({ type, data, ...eventShape(event) }, { replay });
  }

  #invalidateModel(): void {
    this.#modelGeneration += 1;
    void this.#refreshModel();
  }

  async #refreshModel(): Promise<void> {
    if (this.#modelReading || this.#closed) return;
    this.#modelReading = true;
    try {
      while (!this.#closed) {
        const generation = this.#modelGeneration;
        // oxlint-disable-next-line no-await-in-loop -- a newer selection invalidates the previous read
        const info = await this.#json("GET", `/api/session/${encodeURIComponent(this.#sessionId)}`);
        if (this.#closed) return;
        if (generation !== this.#modelGeneration) continue;
        this.#applySessionInfo(info);
        return;
      }
    } catch {
      // The next selection event or reconnect retries; a stale model is not worth failing the read.
    } finally {
      this.#modelReading = false;
    }
  }

  #invalidatePending(): void {
    this.#pendingGeneration += 1;
    void this.#refreshPending();
  }

  async #refreshPending(): Promise<void> {
    if (this.#pendingReading || this.#closed) return;
    this.#pendingReading = true;
    try {
      while (!this.#closed) {
        const generation = this.#pendingGeneration;
        // oxlint-disable-next-line no-await-in-loop -- a newer request invalidates the previous read
        const pending = await readOpenCodePending(
          this.#server,
          this.#sessionId,
          AbortSignal.any([this.#abort.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
        );
        if (this.#closed) return;
        if (generation !== this.#pendingGeneration) continue;
        this.timeline.setState({
          externalInputRequired: pending === null ? null : pending,
        });
        return;
      }
    } catch {
      if (!this.#closed) {
        this.timeline.setState({ externalInputRequired: null });
      }
    } finally {
      this.#pendingReading = false;
    }
  }

  #invalidate(): void {
    if (this.#closed) return;
    if (this.#onInvalidated !== undefined) this.#onInvalidated();
    else this.close();
  }

  #fail(reason: string): void {
    if (this.#closed) return;
    this.timeline.put({
      kind: "error",
      id: "terminal-chat:read",
      text: `The conversation could not be read: ${reason}`,
    });
    this.#ready.reject(new Error(reason));
    this.close();
  }

  #url(path: string): string {
    return `${this.#server.url}${path}`;
  }

  async #json(method: string, path: string): Promise<unknown> {
    const response = await fetch(this.#url(path), {
      method,
      headers: {
        ...openCodeAuthHeaders(this.#server),
        accept: "application/json",
      },
      signal: AbortSignal.any([this.#abort.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new TerminalChatReaderError(
        text === ""
          ? `the opencode server answered ${response.status}`
          : `${text} (${response.status})`,
      );
    }
    if (response.status === 204) return undefined;
    const text = await response.text();
    if (text === "") return undefined;
    try {
      return JSON.parse(text);
    } catch {
      throw new TerminalChatReaderError("the opencode server answered with non-JSON");
    }
  }
}

function variantOf(value: unknown): string | undefined {
  const variant = stringField(recordOf(value), "variant");
  return variant === undefined || variant === "" ? undefined : variant;
}

function busy(value: unknown): boolean {
  const record = recordOf(value);
  if (record === undefined) return false;
  const busyAt = record["busy"];
  const idleAt = record["idle"];
  return typeof busyAt === "number" && (typeof idleAt !== "number" || busyAt > idleAt);
}

function modelOf(value: unknown): ChatModel | null {
  const record = recordOf(value);
  if (record === undefined) return null;
  const id = stringField(record, "id") ?? stringField(record, "modelID");
  if (id === undefined) return null;
  return {
    provider: stringField(record, "providerID") ?? stringField(record, "provider") ?? null,
    id,
    name: stringField(record, "name") ?? id,
  };
}

function typeOfEvent(event: unknown): string | undefined {
  return stringField(recordOf(event), "type");
}

function eventShape(event: unknown): { id?: string; created?: number } {
  const record = recordOf(event);
  const id = stringField(record, "id");
  const created = record?.["created"];
  return {
    ...(id === undefined ? {} : { id }),
    ...(typeof created === "number" ? { created } : {}),
  };
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function recordField(value: unknown, key: string): unknown {
  return recordOf(value)?.[key];
}

function stringField(value: unknown, key: string): string | undefined {
  const field = recordField(value, key);
  return typeof field === "string" ? field : undefined;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(1, ms)).unref());
}
