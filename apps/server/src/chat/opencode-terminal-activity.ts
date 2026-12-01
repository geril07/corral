import type { StatusReport } from "@corral/protocol/status-report";
import { get, type IncomingMessage } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { openCodeAuthHeaders, type OpenCodeServerAddress } from "./opencode-server.ts";
import { ServerSentEvents } from "./server-sent-events.ts";

const READ_TIMEOUT_MS = 2000;
const RETRY_MS = 1000;
const activityEvents = new Set([
  "session.created",
  "session.status",
  "session.idle",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.interrupted",
  "session.execution.failed",
  "permission.asked",
  "permission.replied",
  "form.created",
  "form.replied",
  "form.cancelled",
]);
const Event = z.object({
  type: z.string(),
  data: z.object({
    sessionID: z.string().optional(),
    form: z.object({ sessionID: z.string() }).optional(),
  }),
});
const ActiveSessions = z.object({
  data: z.record(z.string(), z.object({ type: z.literal("running") })),
});
const PendingRequests = z.object({ data: z.array(z.object({ id: z.string() })) });

/** Watches a shared server without opening a chat or writing to the native session. */
export class OpenCodeTerminalActivity {
  readonly #server: OpenCodeServerAddress;
  readonly #sessionId: string;
  readonly #onChange: (status: StatusReport | null) => void;
  readonly #lifetime = new AbortController();
  #connected = false;
  #version = 0;
  #status: StatusReport | null = null;
  #read: { version: number; result: Promise<StatusReport | null> } | undefined;
  #retry: ReturnType<typeof setTimeout> | undefined;

  constructor(
    server: OpenCodeServerAddress,
    sessionId: string,
    onChange: (status: StatusReport | null) => void,
  ) {
    this.#server = server;
    this.#sessionId = sessionId;
    this.#onChange = onChange;
    void this.#listen();
  }

  get status(): StatusReport | null {
    return this.#status;
  }

  close(): void {
    this.#lifetime.abort();
    clearTimeout(this.#retry);
  }

  /** The menu uses the last observation; a write must ask the native server again. */
  confirm(): Promise<StatusReport | null> {
    this.#version++;
    return this.#refresh();
  }

  async #refresh(): Promise<StatusReport | null> {
    if (!this.#connected || this.#lifetime.signal.aborted) return null;
    const version = this.#version;
    if (this.#read?.version === version) return this.#read.result;
    const result = this.#readStatus().then(
      (status) => this.#record(version, status),
      () => this.#record(version, null),
    );
    this.#read = { version, result };
    return result;
  }

  #record(version: number, status: StatusReport | null): StatusReport | null {
    if (version !== this.#version || this.#lifetime.signal.aborted) return null;
    this.#read = undefined;
    clearTimeout(this.#retry);
    // A turn's final event can precede release of the native drain reported by /session/active.
    if (status?.state !== "idle" && this.#connected) {
      this.#retry = setTimeout(() => void this.#refresh(), RETRY_MS).unref();
    }
    if (status?.state !== this.#status?.state || status?.kind !== this.#status?.kind) {
      this.#status = status;
      this.#onChange(status);
    }
    return status;
  }

  async #listen(): Promise<void> {
    const signal = this.#lifetime.signal;
    while (!signal.aborted) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- one live connection at a time
        await this.#stream(signal);
      } catch {
        // A failed or ended stream invalidates the last observation until we have a new snapshot.
      }
      if (signal.aborted) return;
      this.#connected = false;
      this.#record(++this.#version, null);
      // oxlint-disable-next-line no-await-in-loop -- the backoff precedes the next connection
      await delay(RETRY_MS, undefined, { signal, ref: false }).catch(() => undefined);
    }
  }

  async #stream(signal: AbortSignal): Promise<void> {
    // Aborting an open Undici response can emit an unhandled socket error.
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const request = get(
        `${this.#server.url}/api/event`,
        { headers: { ...openCodeAuthHeaders(this.#server), accept: "text/event-stream" } },
        resolve,
      );
      const disconnect = () => request.destroy();
      const timer = setTimeout(disconnect, READ_TIMEOUT_MS).unref();
      request.once("error", reject);
      request.once("response", () => clearTimeout(timer));
      request.once("close", () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", disconnect);
      });
      signal.addEventListener("abort", disconnect, { once: true });
    });
    if (response.statusCode !== 200) {
      response.destroy();
      return;
    }
    const parser = new ServerSentEvents();
    const chunks: AsyncIterable<unknown> = response.setEncoding("utf8");
    for await (const chunk of chunks) {
      if (typeof chunk !== "string") continue;
      let changed = false;
      for (const raw of parser.push(chunk)) {
        const { data: event } = Event.safeParse(raw);
        if (event === undefined) continue;
        if (event.type === "server.connected") {
          this.#connected = true;
        } else if (
          !activityEvents.has(event.type) ||
          (event.data.sessionID ?? event.data.form?.sessionID) !== this.#sessionId
        ) {
          continue;
        }
        changed = true;
      }
      if (changed) void this.confirm();
    }
  }

  async #readStatus(): Promise<StatusReport> {
    const signal = AbortSignal.timeout(READ_TIMEOUT_MS);
    const headers = { ...openCodeAuthHeaders(this.#server), accept: "application/json" };
    const readJson = async (path: string): Promise<unknown> => {
      const response = await fetch(`${this.#server.url}${path}`, { headers, signal });
      if (response.ok) return response.json();
      await response.body?.cancel();
      throw new Error("OpenCode did not provide an activity snapshot");
    };
    const session = `/api/session/${encodeURIComponent(this.#sessionId)}`;
    // The stream has no replay cursor. Snapshot on attach, reconnect and relevant events so a
    // missed start or approval cannot be mistaken for an idle session.
    const [active, permissions, forms] = await Promise.all([
      readJson("/api/session/active").then((value) => ActiveSessions.parse(value).data),
      readJson(`${session}/permission`).then((value) => PendingRequests.parse(value).data),
      readJson(`${session}/form`).then((value) => PendingRequests.parse(value).data),
    ]);
    if (permissions.length > 0) return { state: "blocked", kind: "permission" };
    if (forms.length > 0) return { state: "blocked", kind: "question" };
    return { state: Object.hasOwn(active, this.#sessionId) ? "working" : "idle" };
  }
}
