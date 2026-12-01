import type { ChatDriverCapabilities } from "@corral/protocol/chat";
import { expect, test, vi } from "vite-plus/test";
import {
  chatDriverFor,
  createChatCapabilitiesStore,
  type ChatCapabilitiesSource,
  type ChatCapabilitiesStore,
} from "./chat-capabilities-store.ts";
import type { ConnectionState } from "./connection-state.ts";
import { Store } from "./store.ts";

/** One driver's record, as `chat.capabilities` reports it (protocol 10). */
function driver(kind: "pi" | "claude"): ChatDriverCapabilities {
  return {
    kind,
    steer: kind === "pi",
    followUp: kind === "pi",
    approvals: true,
    modelSwitch: kind === "pi",
    reasoningLevels: kind === "pi",
    terminalView: "handoff-only",
  };
}

const PI = driver("pi");
const CLAUDE = driver("claude");

/** A source whose socket state the test drives and whose one call it counts. */
function fakeSource(capabilities: () => Promise<{ drivers: ChatDriverCapabilities[] }>): {
  source: ChatCapabilitiesSource;
  state: Store<ConnectionState>;
  calls: () => number;
} {
  const state = new Store<ConnectionState>({
    status: "connecting",
    attempt: 1,
    startedAt: Date.now(),
  });
  let calls = 0;
  return {
    source: {
      state,
      capabilities: () => {
        calls += 1;
        return capabilities();
      },
    },
    state,
    calls: () => calls,
  };
}

test("the drivers are asked for once per connection and kept while the socket is down", async () => {
  const { source, state, calls } = fakeSource(async () => ({ drivers: [PI] }));
  const store: ChatCapabilitiesStore = createChatCapabilitiesStore(source);
  // Connecting, not connected yet: nothing is asked and nothing is claimed.
  expect(store.getSnapshot()).toEqual({ loaded: false, failed: false, drivers: [] });

  // Two connected notifications for one connection ask once.
  state.set({ status: "connected" });
  state.set({ status: "connected" });
  await vi.waitFor(() =>
    expect(store.getSnapshot()).toEqual({ loaded: true, failed: false, drivers: [PI] }),
  );
  expect(calls()).toBe(1);

  // A reconnect asks the new server: within one protocol version the list changes with a driver.
  state.set({ status: "disconnected", attempt: 1, startedAt: Date.now() });
  // The answer already received is kept, so a reconnecting client keeps the offer it showed.
  expect(store.getSnapshot()).toEqual({ loaded: true, failed: false, drivers: [PI] });
  state.set({ status: "connected" });
  await vi.waitFor(() => expect(calls()).toBe(2));
  store.close();
});

test("a failed question is asked again at the next connection, and a late answer is ignored", async () => {
  let fail = true;
  let settle: ((answer: { drivers: ChatDriverCapabilities[] }) => void) | undefined;
  const { source, state, calls } = fakeSource(() => {
    if (fail) return Promise.reject(new Error("the server is not there"));
    return new Promise((resolve) => (settle = resolve));
  });
  const store = createChatCapabilitiesStore(source);

  state.set({ status: "connected" });
  await vi.waitFor(() => expect(calls()).toBe(1));
  await vi.waitFor(() =>
    expect(store.getSnapshot()).toEqual({ loaded: false, failed: true, drivers: [] }),
  );

  // The socket drops while the second question is in flight; its answer belongs to a dead socket.
  fail = false;
  state.set({ status: "disconnected", attempt: 1, startedAt: Date.now() });
  state.set({ status: "connected" });
  await vi.waitFor(() => expect(calls()).toBe(2));
  state.set({ status: "disconnected", attempt: 1, startedAt: Date.now() });
  settle?.({ drivers: [CLAUDE] });
  await new Promise((resolve) => setTimeout(resolve, 10));
  // The abandoned attempt is not an answer; its stale reply changes neither drivers nor state.
  expect(store.getSnapshot()).toEqual({ loaded: false, failed: false, drivers: [] });

  // The connection that is current asks again and is what the store reports.
  state.set({ status: "connected" });
  await vi.waitFor(() => expect(calls()).toBe(3));
  settle?.({ drivers: [PI] });
  await vi.waitFor(() =>
    expect(store.getSnapshot()).toEqual({ loaded: true, failed: false, drivers: [PI] }),
  );
  store.close();
});

test("Retry asks on the same connection, coalesces while asking, and keeps a known answer", async () => {
  let fail = true;
  const answer = () => {
    if (fail) return Promise.reject(new Error("refused"));
    return Promise.resolve({ drivers: [PI] });
  };
  const { source, state, calls } = fakeSource(answer);
  const store = createChatCapabilitiesStore(source);

  state.set({ status: "connected" });
  await vi.waitFor(() =>
    expect(store.getSnapshot()).toEqual({ loaded: false, failed: true, drivers: [] }),
  );

  // Two activations before the call settles are one question; the first clears the reported
  // failure so the surface shows loading again instead of a stale Retry.
  store.retry();
  store.retry();
  expect(store.getSnapshot()).toEqual({ loaded: false, failed: false, drivers: [] });
  await vi.waitFor(() => expect(calls()).toBe(2));
  await vi.waitFor(() =>
    expect(store.getSnapshot()).toEqual({ loaded: false, failed: true, drivers: [] }),
  );

  // A retry that succeeds replaces the failure, and a further retry does nothing once known.
  fail = false;
  store.retry();
  await vi.waitFor(() =>
    expect(store.getSnapshot()).toEqual({ loaded: true, failed: false, drivers: [PI] }),
  );
  store.retry();
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(calls()).toBe(3);

  // A later failed refresh keeps the confirmed drivers; a surface keeps what it already knew.
  fail = true;
  state.set({ status: "disconnected", attempt: 1, startedAt: Date.now() });
  state.set({ status: "connected" });
  await vi.waitFor(() => expect(calls()).toBe(4));
  await vi.waitFor(() =>
    expect(store.getSnapshot()).toEqual({ loaded: true, failed: true, drivers: [PI] }),
  );
  store.close();
  store.retry();
  expect(calls()).toBe(4);
});

test("Retry does nothing while disconnected, and a closed store ignores a late answer", async () => {
  let settle: ((answer: { drivers: ChatDriverCapabilities[] }) => void) | undefined;
  const { source, state, calls } = fakeSource(() => new Promise((resolve) => (settle = resolve)));
  const store = createChatCapabilitiesStore(source);

  state.set({ status: "connected" });
  await vi.waitFor(() => expect(calls()).toBe(1));
  state.set({ status: "disconnected", attempt: 1, startedAt: Date.now() });
  store.retry();
  expect(calls()).toBe(1);
  expect(store.getSnapshot()).toEqual({ loaded: false, failed: false, drivers: [] });

  store.close();
  settle?.({ drivers: [PI] });
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(store.getSnapshot()).toEqual({ loaded: false, failed: false, drivers: [] });
});

test("a driver is found by its agent kind, and an agent without one is not claimed", () => {
  expect(chatDriverFor([PI, CLAUDE], "claude")).toEqual(CLAUDE);
  expect(chatDriverFor([PI], "claude")).toBeUndefined();
});
