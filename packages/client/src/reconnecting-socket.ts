import {
  ACCESS_TOKEN_REFUSED_CLOSE_CODE,
  PROTOCOL_MISMATCH_CLOSE_CODE,
  ProtocolMismatchReason,
  WS_CLOSE_REASON_REVOKED,
  WS_CLOSE_REASON_TICKET_INVALID,
} from "@corral/protocol/handshake";
import { PairingRequiredError } from "./auth-client.ts";
import type { ConnectionState } from "./connection-state.ts";

const POLICY_VIOLATION_CLOSE_CODE = 1008;

export interface Backoff {
  initialMs: number;
  maxMs: number;
}

export const DEFAULT_BACKOFF: Backoff = { initialMs: 250, maxMs: 5000 };

/** Delay before retry number `failures` (1 for the first retry): doubles from `initialMs` up to `maxMs`. */
export function reconnectDelayMs(failures: number, backoff: Backoff): number {
  return Math.min(backoff.maxMs, backoff.initialMs * 2 ** Math.max(0, failures - 1));
}

export type CreateSocket = (url: string, protocols: string[]) => WebSocket;

export interface SocketEndpoint {
  url: string;
  protocols: string[];
}

export type RefreshEndpointResult = SocketEndpoint | { kind: "pairing-required" } | undefined;

export type SocketAuthMode = "access-token" | "ticket";

export interface ReconnectingSocketOptions {
  url: string;
  /** Sent on every attempt, including reconnects, so an access token never needs re-provisioning. */
  protocols: string[];
  /**
   * Controls how `4002` close codes are interpreted: `"access-token"` treats them as a refused
   * access token; `"ticket"` distinguishes revoked devices from one-use invalid tickets.
   */
  authMode?: SocketAuthMode | undefined;
  /**
   * Asked before every attempt when the server may have restarted with a new access token, or when
   * each connection requires a fresh one-use ticket. `undefined` means the endpoint is not
   * available yet (retries with backoff); `{ kind: "pairing-required" }` or throwing
   * `PairingRequiredError` stops retrying immediately.
   */
  refreshEndpoint?: (() => Promise<RefreshEndpointResult>) | undefined;
  backoff?: Backoff | undefined;
  createSocket?: CreateSocket | undefined;
  onState(state: ConnectionState): void;
  /** Every time a socket opens; attach message listeners here. */
  onOpen(socket: WebSocket): void;
  /**
   * Every time a socket closes; say whether a transient drop should try again. A protocol
   * mismatch or refused access token also reports here so the caller can clear its socket; the
   * return value is ignored for those terminal states.
   */
  onClose(event: CloseEvent): "retry" | "stop";
}

/** One logical connection to a URL: reopens the socket with backoff until stopped or refused. */
export class ReconnectingSocket {
  readonly #options: ReconnectingSocketOptions;
  readonly #backoff: Backoff;
  #socket: WebSocket | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #failures = 0;
  #attempts = 0;
  #consecutiveTicketInvalid = 0;
  #startedAt = Date.now();
  #stopped = false;
  #refreshing = false;

  constructor(options: ReconnectingSocketOptions) {
    this.#options = options;
    this.#backoff = options.backoff ?? DEFAULT_BACKOFF;
    this.#connect();
  }

  close(): void {
    this.#stopped = true;
    clearTimeout(this.#timer);
    this.#socket?.close();
    this.#socket = undefined;
  }

  /** Retry now instead of waiting for the backoff; a no-op while one is already in flight. */
  retry(): void {
    if (this.#stopped || this.#socket !== undefined || this.#refreshing) return;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#consecutiveTicketInvalid = 0;
    this.#connect();
  }

  /**
   * Tear down any live or stalled socket and open a fresh one immediately. Used by mobile wakeup
   * probes when a socket still reports `OPEN` after backgrounding but no longer answers.
   */
  forceReconnect(): void {
    if (this.#stopped) return;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#consecutiveTicketInvalid = 0;
    const previous = this.#socket;
    if (previous !== undefined) {
      this.#socket = undefined;
      this.#options.onClose(new CloseEvent("close", { code: 1000, reason: "force-reconnect" }));
      previous.close();
    }
    if (!this.#refreshing) this.#connect();
  }

  #connect(): void {
    if (this.#stopped || this.#refreshing) return;
    this.#attempts += 1;
    this.#options.onState({
      status: "connecting",
      attempt: this.#attempts,
      startedAt: this.#startedAt,
    });
    const refresh = this.#options.refreshEndpoint;
    if (!refresh) {
      this.#open(this.#options.url, this.#options.protocols);
      return;
    }
    this.#refreshing = true;
    void refresh().then(
      (endpoint) => {
        this.#refreshing = false;
        if (this.#stopped) return;
        if (endpoint !== undefined && "kind" in endpoint) {
          this.#options.onState({ status: "pairing-required" });
          return;
        }
        if (endpoint === undefined && (this.#options.authMode ?? "access-token") === "ticket") {
          // A ticket socket has no static fallback subprotocol; wait for the next retry window.
          this.#scheduleRetry();
          return;
        }
        this.#open(
          endpoint?.url ?? this.#options.url,
          endpoint?.protocols ?? this.#options.protocols,
        );
      },
      (error: unknown) => {
        this.#refreshing = false;
        if (this.#stopped) return;
        if (error instanceof PairingRequiredError) {
          this.#options.onState({ status: "pairing-required" });
          return;
        }
        this.#scheduleRetry();
      },
    );
  }

  #open(url: string, protocols: string[]): void {
    let socket: WebSocket;
    try {
      socket = this.#options.createSocket?.(url, protocols) ?? new WebSocket(url, protocols);
    } catch (error) {
      // An access token that is not a valid subprotocol token throws here, before any socket exists.
      // Retrying the same target cannot help; a new access token can, so `retry()` stays available.
      this.#options.onState({
        status: "invalid-access-token",
        detail: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    socket.binaryType = "arraybuffer";
    this.#socket = socket;
    socket.addEventListener("open", () => {
      if (this.#socket !== socket) return;
      this.#failures = 0;
      this.#attempts = 1;
      this.#startedAt = Date.now();
      // Opened first: whoever reacts to "connected" expects the socket to be wired up.
      this.#options.onOpen(socket);
      this.#options.onState({ status: "connected" });
    });
    // The server upgrades before closing `4002 "ticket-invalid"`, so `open` fires even for a
    // rejected ticket. Reset the consecutive invalid-ticket counter only once real traffic arrives
    // (or a non-ticket-invalid close occurs).
    socket.addEventListener(
      "message",
      () => {
        if (this.#socket === socket) this.#consecutiveTicketInvalid = 0;
      },
      { once: true },
    );
    socket.addEventListener("close", (event) => this.#onClose(socket, event));
  }

  #onClose(socket: WebSocket, event: CloseEvent): void {
    if (this.#socket !== socket) return;
    this.#socket = undefined;
    if (event.code === PROTOCOL_MISMATCH_CLOSE_CODE) {
      this.#options.onClose(event);
      this.#options.onState({
        status: "protocol-mismatch",
        serverProtocolVersion: parseServerVersion(event.reason),
      });
      return;
    }
    if (event.code === POLICY_VIOLATION_CLOSE_CODE) {
      this.#options.onClose(event);
      this.#options.onState({ status: "forbidden" });
      return;
    }
    if (event.code === ACCESS_TOKEN_REFUSED_CLOSE_CODE) {
      this.#options.onClose(event);
      if ((this.#options.authMode ?? "access-token") === "ticket") {
        if (event.reason === WS_CLOSE_REASON_REVOKED) {
          this.#options.onState({ status: "pairing-required" });
          return;
        }
        if (event.reason === WS_CLOSE_REASON_TICKET_INVALID) {
          this.#consecutiveTicketInvalid += 1;
          if (this.#consecutiveTicketInvalid === 1) {
            this.#connect();
            return;
          }
          this.#options.onState({ status: "pairing-required" });
          return;
        }
        this.#options.onState({ status: "pairing-required" });
        return;
      }
      this.#options.onState({
        status: "access-token-refused",
        attempt: this.#attempts,
        startedAt: this.#startedAt,
      });
      return;
    }
    this.#consecutiveTicketInvalid = 0;
    if (this.#options.onClose(event) === "stop") return;
    this.#scheduleRetry();
  }

  #scheduleRetry(): void {
    // Elapsed time is how long this trouble has lasted, not how long the last connection did.
    if (this.#failures === 0) this.#startedAt = Date.now();
    this.#options.onState({
      status: "disconnected",
      attempt: this.#attempts,
      startedAt: this.#startedAt,
    });
    this.#failures += 1;
    this.#timer = setTimeout(
      () => this.#connect(),
      reconnectDelayMs(this.#failures, this.#backoff),
    );
  }
}

function parseServerVersion(reason: string): number | undefined {
  try {
    const parsed = ProtocolMismatchReason.safeParse(JSON.parse(reason));
    return parsed.success ? parsed.data.serverProtocolVersion : undefined;
  } catch {
    return undefined;
  }
}
