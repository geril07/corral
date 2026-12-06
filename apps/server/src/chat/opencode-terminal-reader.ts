import type { ChatModel } from "@corral/protocol/chat";
import type { ChatTimeline } from "./timeline.ts";
import { readOpenCodeHistory } from "./opencode-history.ts";
import { OpenCodeProjection } from "./opencode-projection.ts";
import { openCodeAuthHeaders, type OpenCodeServerAddress } from "./opencode-server.ts";
import { ServerSentEvents } from "./server-sent-events.ts";

const RECONNECT_DELAY_MS = 250;
const RECONNECT_ATTEMPTS = 3;
const READY_TIMEOUT_MS = 15_000;
const REQUEST_TIMEOUT_MS = 10_000;
const MODEL_REFRESH_MS = 2000;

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
 * model/reasoning shown is whatever the agent last confirmed for this conversation.
 */
export class OpenCodeTerminalReader {
  readonly timeline: ChatTimeline;
  readonly #server: OpenCodeServerAddress;
  readonly #sessionId: string;
  readonly #projection: OpenCodeProjection;
  readonly #ready = Promise.withResolvers<void>();
  #body: ReadableStream<Uint8Array> | undefined;
  #closed = false;
  #hydrated = false;
  #connecting = false;
  #modelRefresh: NodeJS.Timeout | undefined;
  #readyTimer: NodeJS.Timeout | undefined;
  #refreshing = false;

  constructor(options: {
    server: OpenCodeServerAddress;
    sessionId: string;
    timeline: ChatTimeline;
    dialogTimeoutMs?: number;
  }) {
    this.#server = options.server;
    this.#sessionId = options.sessionId;
    this.timeline = options.timeline;
    // A request event is not projected: this view cannot answer it, and an item that looks
    // answerable would be a control that silently does nothing.
    this.#projection = new OpenCodeProjection(this.timeline, {
      now: () => Date.now(),
      dialogTimeoutMs: options.dialogTimeoutMs ?? 10 * 60 * 1000,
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
    if (!this.#hydrated) this.#ready.reject(new Error("the conversation read stopped"));
    clearInterval(this.#modelRefresh);
    void this.#body?.cancel().catch(() => undefined);
    this.timeline.close();
  }

  async #run(): Promise<void> {
    let attempts = 0;
    while (!this.#closed) {
      // oxlint-disable-next-line no-await-in-loop -- one connection attempt per iteration is the point
      const outcome = await this.#connect();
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
      const parser = new ServerSentEvents();
      for await (const chunk of body) {
        if (this.#closed) return "connected";
        const events = parser.push(new TextDecoder().decode(chunk, { stream: true }));
        for (const event of events) {
          if (!connected) {
            buffered.push(event);
            if (typeOfEvent(event) === "server.connected") {
              connected = true;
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
      const history = await readOpenCodeHistory((cursor) =>
        this.#json(
          "GET",
          `/api/session/${encodeURIComponent(this.#sessionId)}/message?limit=200&order=asc${
            cursor === undefined ? "" : `&cursor=${encodeURIComponent(cursor)}`
          }`,
        ),
      );
      if (!history.complete)
        throw new TerminalChatReaderError(
          `the conversation history is incomplete: ${history.failure ?? "a page could not be read"}`,
        );
      this.#projection.loadHistory(history.messages);
      // History carries the model each old turn used; the session info is the agent's current
      // selection and has to win, or a model switched in the TUI would be hidden by yesterday's turn.
      this.#applySessionInfo(info);
      this.#hydrated = true;
      clearTimeout(this.#readyTimer);
      this.#ready.resolve();
      this.#startModelRefresh();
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
      this.timeline.setState({ model, reasoning: reasoningOf(recordField(data, "model")) });
    // The transcript's last idle describes the turn that ended; a busy session is the turn that
    // is running now. Applied after history so that ending does not hide a live turn.
    if (busy(recordField(data, "time"))) this.timeline.setState({ turn: "working" });
  }

  #onEvent(event: unknown, replay = false): void {
    if (this.#closed) return;
    const type = typeOfEvent(event);
    if (type === undefined) return;
    const data = recordOf(recordField(event, "data"));
    if (data === undefined || stringField(data, "sessionID") !== this.#sessionId) return;
    if (type === "session.model.selected") {
      const model = modelOf(data["model"]);
      if (model !== null) this.timeline.setState({ model, reasoning: reasoningOf(data["model"]) });
      return;
    }
    if (type.startsWith("permission.") || type.startsWith("form.")) return;
    this.#projection.applyEvent({ type, data, ...eventShape(event) }, { replay });
  }

  #startModelRefresh(): void {
    if (this.#modelRefresh !== undefined) return;
    this.#modelRefresh = setInterval(() => {
      if (this.#closed || this.#refreshing) return;
      this.#refreshing = true;
      void this.#json("GET", `/api/session/${encodeURIComponent(this.#sessionId)}`)
        .then((info) => this.#applySessionInfo(info))
        .catch(() => undefined)
        .finally(() => {
          this.#refreshing = false;
        });
    }, MODEL_REFRESH_MS);
    this.#modelRefresh.unref();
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
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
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

function reasoningOf(model: unknown): string | null {
  const variant = stringField(recordOf(model), "variant");
  return variant === undefined || variant === "default" ? null : variant;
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
