import { accessTokenProtocols, protocolUrl, ticketProtocols } from "@corral/protocol/handshake";
import type { ServerTarget } from "@corral/protocol/server-target";
import type { TerminalExit, TerminalSize } from "@corral/protocol/rpc";
import {
  ServerTerminalMessage,
  TERMINAL_NOT_FOUND_CLOSE_CODE,
  terminalStreamPath,
  type ClientTerminalMessage,
} from "@corral/protocol/terminal-stream";
import { isTicketServerTarget, requestWsTicket, type ClientServerTarget } from "./auth-client.ts";
import type { ConnectionState } from "./connection-state.ts";
import { ReconnectingSocket, type Backoff, type CreateSocket } from "./reconnecting-socket.ts";
import { Store, type ReadableStore } from "./store.ts";

/** The part of xterm.js (and @xterm/headless) the stream writes into. */
export interface TerminalSurface {
  /** `callback` runs once the terminal has parsed `data`, in write order. */
  write(data: string | Uint8Array, callback?: () => void): void;
  reset(): void;
  resize(cols: number, rows: number): void;
}

export type TerminalStreamState =
  | ConnectionState
  /** The process ended; the screen stays. The stream does not reconnect. */
  | { status: "exited"; exit: TerminalExit }
  /** The server has no such terminal (closed, or never existed). */
  | { status: "not-found" };

export interface TerminalStreamOptions {
  server: ClientServerTarget;
  /** Re-read before each attempt; a restarted server has a new access token. */
  refreshServer?: (() => Promise<ServerTarget | undefined>) | undefined;
  terminalId: string;
  surface: TerminalSurface;
  backoff?: Backoff;
  createSocket?: CreateSocket;
  /** Called when the caller closes this stream; the client uses it to drop it from recovery. */
  onClosed?: (() => void) | undefined;
  /** Called after a snapshot has reset and replayed the surface. */
  onSnapshot?: ((size: TerminalSize) => void) | undefined;
  /** Called when the server announces a new shared PTY size. */
  onResized?: ((size: TerminalSize) => void) | undefined;
}

/**
 * Keeps `surface` showing one server terminal: replays the snapshot and output into it, acks
 * output once the surface has parsed it, and re-attaches (getting a fresh snapshot) after a
 * dropped connection.
 */
export class TerminalStream {
  readonly #state = new Store<TerminalStreamState>({
    status: "connecting",
    attempt: 1,
    startedAt: Date.now(),
  });
  readonly #surface: TerminalSurface;
  readonly #connection: ReconnectingSocket;
  readonly #options: TerminalStreamOptions;
  /** The open socket; input is accepted from here on, the server orders it after the snapshot. */
  #open: WebSocket | undefined;
  /**
   * Input typed before the first connection opens, e.g. right after creating a terminal. It is
   * sent on open; if that first attempt fails it is dropped, as typing is never replayed later.
   */
  #earlyInput: Uint8Array<ArrayBuffer>[] | undefined = [];
  /** Set once the current socket has delivered its first snapshot. */
  #attached: WebSocket | undefined;
  /**
   * Set by `close()`: a surface the caller is about to dispose gets no further calls. xterm runs a
   * write callback from a timer that `dispose()` does not cancel, and the terminal pane closes this
   * stream immediately before disposing its terminal: a reset or resize then would reach a terminal
   * whose renderer is gone and throw on the next animation frame.
   */
  #closed = false;
  #desiredSize: TerminalSize | undefined;
  #lastSentSize: TerminalSize | undefined;
  #serverSize: TerminalSize | undefined;

  constructor(options: TerminalStreamOptions) {
    this.#options = options;
    this.#surface = options.surface;
    const refreshServer = options.refreshServer;
    const server = options.server;
    const streamPath = terminalStreamPath(options.terminalId);
    const shared = {
      backoff: options.backoff,
      createSocket: options.createSocket,
      onState: (state: ConnectionState) => this.#state.set(state),
      onOpen: (socket: WebSocket) => {
        this.#open = socket;
        for (const data of this.#earlyInput ?? []) socket.send(data);
        this.#earlyInput = undefined;
        socket.addEventListener("message", (event) => this.#onMessage(socket, event));
      },
      onClose: (event: CloseEvent) => this.#onClose(event),
    };
    this.#connection = new ReconnectingSocket(
      isTicketServerTarget(server)
        ? {
            ...shared,
            url: protocolUrl(server.url, streamPath),
            protocols: [],
            authMode: "ticket",
            refreshEndpoint: async () => {
              const { ticket } = await requestWsTicket(
                server.auth.httpOrigin,
                { target: "terminal", terminalId: options.terminalId },
                server.auth.fetch,
              );
              return {
                url: protocolUrl(server.url, streamPath),
                protocols: ticketProtocols(ticket),
              };
            },
          }
        : {
            ...shared,
            url: protocolUrl(server.url, streamPath),
            protocols: accessTokenProtocols(server.accessToken),
            ...(refreshServer === undefined
              ? {}
              : {
                  refreshEndpoint: async () => {
                    const target = await refreshServer();
                    return target === undefined
                      ? undefined
                      : {
                          url: protocolUrl(target.url, streamPath),
                          protocols: accessTokenProtocols(target.accessToken),
                        };
                  },
                }),
          },
    );
  }

  get state(): ReadableStore<TerminalStreamState> {
    return this.#state;
  }

  /** Keyboard input. Dropped while not connected (after the first attempt): replaying old typing would surprise. */
  input(data: string | Uint8Array<ArrayBuffer>): void {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    if (this.#open) this.#open.send(bytes);
    else this.#earlyInput?.push(bytes);
  }

  /** Asks for this size, now or as soon as the terminal is attached; the latest request wins. */
  resize(size: TerminalSize): void {
    this.#desiredSize = size;
    this.#sendDesiredSize();
  }

  /** Retry now with the current target, e.g. after the user supplied a new access token. */
  retry(): void {
    this.#connection.retry();
  }

  /** Tear down any live/stalled socket and reconnect immediately. */
  forceReconnect(): void {
    this.#connection.forceReconnect();
  }

  close(): void {
    this.#closed = true;
    this.#connection.close();
    this.#open = undefined;
    this.#earlyInput = undefined;
    this.#attached = undefined;
    this.#options.onClosed?.();
  }

  #onClose(event: CloseEvent): "retry" | "stop" {
    this.#open = undefined;
    this.#earlyInput = undefined;
    this.#attached = undefined;
    this.#lastSentSize = undefined;
    if (event.code === TERMINAL_NOT_FOUND_CLOSE_CODE) {
      this.#state.set({ status: "not-found" });
      return "stop";
    }
    return this.#state.getSnapshot().status === "exited" ? "stop" : "retry";
  }

  #onMessage(socket: WebSocket, event: MessageEvent): void {
    if (this.#closed) return;
    if (typeof event.data === "string") {
      const message = parseServerMessage(event.data);
      if (message) this.#onControl(socket, message);
      else socket.close(1008, "invalid message");
    } else if (event.data instanceof ArrayBuffer) {
      this.#onOutput(socket, new Uint8Array(event.data));
    }
  }

  #onControl(socket: WebSocket, message: ServerTerminalMessage): void {
    switch (message.type) {
      case "snapshot": {
        const { size, data } = message;
        this.#serverSize = size;
        this.#lastSentSize = undefined;
        // In write order, so output still queued is parsed before the screen is replaced. The
        // callback runs after the replay, when a fit would no longer be overwritten by it.
        this.#surface.write("", () => {
          if (this.#closed) return;
          this.#surface.reset();
          this.#surface.resize(size.cols, size.rows);
        });
        this.#surface.write(data, () => {
          if (this.#closed) return;
          this.#options.onSnapshot?.(size);
        });
        if (this.#attached !== socket) {
          this.#attached = socket;
          this.#sendDesiredSize();
        }
        break;
      }
      case "resized":
        this.#serverSize = message.size;
        this.#lastSentSize = undefined;
        this.#desiredSize = undefined;
        this.#surface.write("", () => {
          if (this.#closed) return;
          this.#surface.resize(message.size.cols, message.size.rows);
        });
        this.#options.onResized?.(message.size);
        break;
      case "exit":
        this.#state.set({ status: "exited", exit: message.exit });
        break;
    }
  }

  #onOutput(socket: WebSocket, bytes: Uint8Array): void {
    this.#surface.write(bytes, () => {
      if (this.#attached === socket && socket.readyState === WebSocket.OPEN) {
        send(socket, { type: "ack", bytes: bytes.length });
      }
    });
  }

  #sendDesiredSize(): void {
    const socket = this.#attached;
    const size = this.#desiredSize;
    if (!socket || !size || socket.readyState !== WebSocket.OPEN) return;
    this.#desiredSize = undefined;
    const known = this.#lastSentSize ?? this.#serverSize;
    if (known && known.cols === size.cols && known.rows === size.rows) return;
    this.#lastSentSize = size;
    send(socket, { type: "resize", size });
  }
}

function send(socket: WebSocket, message: ClientTerminalMessage): void {
  socket.send(JSON.stringify(message));
}

function parseServerMessage(text: string): ServerTerminalMessage | undefined {
  try {
    const parsed = ServerTerminalMessage.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}
