import {
  ACCESS_TOKEN_REFUSED_CLOSE_CODE,
  PROTOCOL_MISMATCH_CLOSE_CODE,
  PROTOCOL_VERSION,
  WS_CLOSE_REASON_REVOKED,
  WS_CLOSE_REASON_TICKET_INVALID,
} from "@corral/protocol/handshake";
import { expect, test, vi } from "vite-plus/test";
import { PairingRequiredError } from "./auth-client.ts";
import type { ConnectionState } from "./connection-state.ts";
import {
  reconnectDelayMs,
  ReconnectingSocket,
  type CreateSocket,
  type ReconnectingSocketOptions,
} from "./reconnecting-socket.ts";

test("retry delays double from the initial one and stop growing at the cap", () => {
  const backoff = { initialMs: 250, maxMs: 2000 };
  expect([1, 2, 3, 4, 5, 6].map((failures) => reconnectDelayMs(failures, backoff))).toEqual([
    250, 500, 1000, 2000, 2000, 2000,
  ]);
});

/** The events ReconnectingSocket listens for; the test drives open and close explicitly. */
class FakeSocket extends EventTarget {
  binaryType: BinaryType = "blob";
  readyState = 0;

  open(): void {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }

  close(): void {
    this.readyState = 3;
  }

  fail(code: number, reason = ""): void {
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent("close", { code, reason }));
  }
}

function harness(overrides: Partial<ReconnectingSocketOptions> = {}) {
  const sockets: FakeSocket[] = [];
  const states: ConnectionState[] = [];
  const createSocket: CreateSocket = () => {
    const socket = new FakeSocket();
    sockets.push(socket);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the test drives only the events the socket listens for
    return socket as unknown as WebSocket;
  };
  const socket = new ReconnectingSocket({
    url: "ws://127.0.0.1:4100/rpc?protocol=11",
    protocols: ["corral.access-token", "token"],
    backoff: { initialMs: 10, maxMs: 10 },
    createSocket,
    onState: (state) => states.push(state),
    onOpen: () => undefined,
    onClose: () => "retry",
    ...overrides,
  });
  return { socket, sockets, states };
}

test("a refused access token stops retrying and names the state", () => {
  vi.useFakeTimers();
  try {
    const { socket, sockets, states } = harness();
    expect(sockets).toHaveLength(1);
    sockets[0]?.open();
    expect(states.at(-1)).toEqual({ status: "connected" });

    sockets[0]?.fail(ACCESS_TOKEN_REFUSED_CLOSE_CODE);
    expect(states.at(-1)).toMatchObject({ status: "access-token-refused", attempt: 1 });

    vi.advanceTimersByTime(10_000);
    expect(sockets).toHaveLength(1);
    expect(states.some((state) => state.status === "disconnected")).toBe(false);
    socket.close();
  } finally {
    vi.useRealTimers();
  }
});

test("a dropped socket keeps retrying, and the attempt count advances", () => {
  vi.useFakeTimers();
  try {
    const { socket, sockets, states } = harness();
    sockets[0]?.open();
    sockets[0]?.fail(1006);
    expect(states.at(-1)).toMatchObject({ status: "disconnected", attempt: 1 });

    // An abnormal close is still transient: the next attempt is scheduled and counted.
    vi.advanceTimersByTime(10);
    expect(sockets).toHaveLength(2);
    expect(states.at(-1)).toMatchObject({ status: "connecting", attempt: 2 });
    sockets[1]?.open();
    expect(states.at(-1)).toEqual({ status: "connected" });
    socket.close();
  } finally {
    vi.useRealTimers();
  }
});

test("a daemon speaking the previous protocol stops without scheduling a retry", () => {
  vi.useFakeTimers();
  try {
    const { socket, sockets, states } = harness();
    // An older daemon that does not know this build's required fields is refused, not retried.
    sockets[0]?.fail(
      PROTOCOL_MISMATCH_CLOSE_CODE,
      JSON.stringify({ serverProtocolVersion: PROTOCOL_VERSION - 1 }),
    );
    expect(states.at(-1)).toEqual({
      status: "protocol-mismatch",
      serverProtocolVersion: PROTOCOL_VERSION - 1,
    });
    vi.advanceTimersByTime(10_000);
    expect(sockets).toHaveLength(1);
    socket.close();
  } finally {
    vi.useRealTimers();
  }
});

test("a WebSocket constructor error becomes a typed cause instead of escaping", () => {
  const states: ConnectionState[] = [];
  const socket = new ReconnectingSocket({
    url: "ws://127.0.0.1:4100/rpc?protocol=12",
    protocols: ["corral.access-token", "bad token"],
    createSocket: () => {
      throw new SyntaxError("The string did not match the expected pattern.");
    },
    onState: (state) => states.push(state),
    onOpen: () => undefined,
    onClose: () => "retry",
  });

  expect(states.at(-1)).toEqual({
    status: "invalid-access-token",
    detail: "The string did not match the expected pattern.",
  });
  socket.close();
});

test("retry now opens a new attempt after a refused access token instead of waiting", () => {
  vi.useFakeTimers();
  try {
    const { socket, sockets, states } = harness();
    sockets[0]?.open();
    sockets[0]?.fail(ACCESS_TOKEN_REFUSED_CLOSE_CODE);

    socket.retry();
    expect(sockets).toHaveLength(2);
    expect(states.at(-1)).toMatchObject({ status: "connecting", attempt: 2 });
    socket.close();
  } finally {
    vi.useRealTimers();
  }
});

test("policy violation (1008) stops retrying and transitions to forbidden", () => {
  vi.useFakeTimers();
  try {
    const onClose = vi.fn<() => "retry">(() => "retry");
    const { socket, sockets, states } = harness({ onClose });
    sockets[0]?.open();
    sockets[0]?.fail(1008, "forbidden");

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(states.at(-1)).toEqual({ status: "forbidden" });

    vi.advanceTimersByTime(10_000);
    expect(sockets).toHaveLength(1);
    socket.close();
  } finally {
    vi.useRealTimers();
  }
});

test("ticket mode 4002 revoked stops retrying and transitions to pairing-required", () => {
  vi.useFakeTimers();
  try {
    const onClose = vi.fn<() => "retry">(() => "retry");
    const { socket, sockets, states } = harness({ authMode: "ticket", onClose });
    sockets[0]?.open();
    sockets[0]?.fail(ACCESS_TOKEN_REFUSED_CLOSE_CODE, WS_CLOSE_REASON_REVOKED);

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(states.at(-1)).toEqual({ status: "pairing-required" });

    vi.advanceTimersByTime(10_000);
    expect(sockets).toHaveLength(1);
    socket.close();
  } finally {
    vi.useRealTimers();
  }
});

test("ticket mode 4002 ticket-invalid retries once immediately, then transitions to pairing-required", async () => {
  vi.useFakeTimers();
  try {
    let ticketIndex = 0;
    const refreshEndpoint = vi.fn<NonNullable<ReconnectingSocketOptions["refreshEndpoint"]>>(
      async () => {
        ticketIndex += 1;
        return {
          url: "ws://127.0.0.1:4100/rpc?protocol=29",
          protocols: ["corral.ticket", `ticket-${ticketIndex}`],
        };
      },
    );
    const { socket, sockets, states } = harness({
      authMode: "ticket",
      refreshEndpoint,
    });
    await vi.waitFor(() => expect(sockets).toHaveLength(1));

    // Real servers complete the WS upgrade (`open`) before closing `4002 "ticket-invalid"`.
    // First ticket-invalid triggers one bounded immediate refresh retry.
    sockets[0]?.open();
    sockets[0]?.fail(ACCESS_TOKEN_REFUSED_CLOSE_CODE, WS_CLOSE_REASON_TICKET_INVALID);
    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    expect(refreshEndpoint).toHaveBeenCalledTimes(2);

    // A second consecutive ticket-invalid stops retrying and transitions to pairing-required.
    sockets[1]?.open();
    sockets[1]?.fail(ACCESS_TOKEN_REFUSED_CLOSE_CODE, WS_CLOSE_REASON_TICKET_INVALID);
    expect(states.at(-1)).toEqual({ status: "pairing-required" });

    vi.advanceTimersByTime(10_000);
    expect(sockets).toHaveLength(2);
    socket.close();
  } finally {
    vi.useRealTimers();
  }
});

test("PairingRequiredError from refreshEndpoint transitions directly to pairing-required without retrying", async () => {
  vi.useFakeTimers();
  try {
    const refreshEndpoint = vi.fn<NonNullable<ReconnectingSocketOptions["refreshEndpoint"]>>(
      async () => {
        throw new PairingRequiredError();
      },
    );
    const { socket, sockets, states } = harness({
      authMode: "ticket",
      refreshEndpoint,
    });
    await vi.waitFor(() => expect(states.at(-1)).toEqual({ status: "pairing-required" }));

    vi.advanceTimersByTime(10_000);
    expect(refreshEndpoint).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(0);
    socket.close();
  } finally {
    vi.useRealTimers();
  }
});

test("refreshEndpoint returning pairing-required transitions directly without retrying", async () => {
  vi.useFakeTimers();
  try {
    const refreshEndpoint = vi.fn<NonNullable<ReconnectingSocketOptions["refreshEndpoint"]>>(
      async () => ({ kind: "pairing-required" }),
    );
    const { socket, sockets, states } = harness({
      authMode: "ticket",
      refreshEndpoint,
    });
    await vi.waitFor(() => expect(states.at(-1)).toEqual({ status: "pairing-required" }));

    vi.advanceTimersByTime(10_000);
    expect(refreshEndpoint).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(0);
    socket.close();
  } finally {
    vi.useRealTimers();
  }
});

test("forceReconnect tears down an open socket and opens a fresh one immediately", () => {
  const onClose = vi.fn<() => "retry">(() => "retry");
  const { socket, sockets, states } = harness({ onClose });
  sockets[0]?.open();
  expect(states.at(-1)).toEqual({ status: "connected" });

  socket.forceReconnect();
  expect(sockets[0]?.readyState).toBe(3);
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(sockets).toHaveLength(2);
  expect(states.at(-1)).toMatchObject({ status: "connecting", attempt: 2 });

  sockets[1]?.open();
  expect(states.at(-1)).toEqual({ status: "connected" });
  socket.close();
});
