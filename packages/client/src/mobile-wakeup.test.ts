import { expect, test, vi } from "vite-plus/test";
import type { ConnectionState } from "./connection-state.ts";
import { installMobileWakeup, type MobileWakeupDocument } from "./mobile-wakeup.ts";
import { Store } from "./store.ts";

class FakeDocument extends EventTarget implements MobileWakeupDocument {
  visibilityState = "visible";
}

function createHarness(initialState: ConnectionState, probeTimeoutMs = 5_000) {
  const target = new EventTarget();
  const document = new FakeDocument();
  const state = new Store<ConnectionState>(initialState);
  let resolveInfo: (() => void) | undefined;
  let rejectInfo: ((error: Error) => void) | undefined;
  const info = vi.fn<() => Promise<void>>(
    () =>
      new Promise<void>((resolve, reject) => {
        resolveInfo = resolve;
        rejectInfo = reject;
      }),
  );
  const recover = vi.fn<() => void>();
  const forceReconnect = vi.fn<() => void>();
  const dispose = installMobileWakeup({
    target,
    document,
    client: {
      connection: { state, api: { server: { info } } },
      recover,
      forceReconnect,
    },
    probeTimeoutMs,
  });
  return {
    target,
    document,
    state,
    info,
    recover,
    forceReconnect,
    resolveInfo: () => resolveInfo?.(),
    rejectInfo: (error: Error) => rejectInfo?.(error),
    dispose,
  };
}

test("visibilitychange to visible recovers a disconnected client, hidden is ignored", () => {
  const h = createHarness({ status: "disconnected", attempt: 2, startedAt: 0 });
  h.document.visibilityState = "hidden";
  h.document.dispatchEvent(new Event("visibilitychange"));
  expect(h.recover).not.toHaveBeenCalled();

  h.document.visibilityState = "visible";
  h.document.dispatchEvent(new Event("visibilitychange"));
  expect(h.recover).toHaveBeenCalledTimes(1);
  h.dispose();
});

test("online and persisted pageshow recover a disconnected client; non-persisted pageshow is ignored", () => {
  const h = createHarness({ status: "disconnected", attempt: 1, startedAt: 0 });
  h.target.dispatchEvent(new Event("online"));
  expect(h.recover).toHaveBeenCalledTimes(1);

  const nonPersisted = Object.assign(new Event("pageshow"), { persisted: false });
  h.target.dispatchEvent(nonPersisted);
  expect(h.recover).toHaveBeenCalledTimes(1);

  const persisted = Object.assign(new Event("pageshow"), { persisted: true });
  h.target.dispatchEvent(persisted);
  expect(h.recover).toHaveBeenCalledTimes(2);
  h.dispose();
});

test("connected wakeup runs a deduplicated liveness probe and forceReconnects on timeout", () => {
  vi.useFakeTimers();
  try {
    const h = createHarness({ status: "connected" }, 5_000);
    h.target.dispatchEvent(new Event("online"));
    h.document.dispatchEvent(new Event("visibilitychange"));
    // Deduplicated while a probe is already in flight.
    expect(h.info).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(4_999);
    expect(h.forceReconnect).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(h.forceReconnect).toHaveBeenCalledTimes(1);
    h.dispose();
  } finally {
    vi.useRealTimers();
  }
});

test("connected wakeup does not forceReconnect when the liveness probe succeeds", async () => {
  vi.useFakeTimers();
  try {
    const h = createHarness({ status: "connected" }, 5_000);
    h.target.dispatchEvent(new Event("online"));
    expect(h.info).toHaveBeenCalledTimes(1);

    h.resolveInfo();
    await Promise.resolve();
    vi.advanceTimersByTime(10_000);
    expect(h.forceReconnect).not.toHaveBeenCalled();
    h.dispose();
  } finally {
    vi.useRealTimers();
  }
});

test("wakeup is a no-op in terminal connection states", () => {
  const terminalStates: ConnectionState[] = [
    { status: "pairing-required" },
    { status: "protocol-mismatch", serverProtocolVersion: 1 },
    { status: "access-token-refused", attempt: 1, startedAt: 0 },
    { status: "forbidden" },
    { status: "invalid-access-token", detail: "bad" },
  ];
  for (const terminal of terminalStates) {
    const h = createHarness(terminal);
    h.target.dispatchEvent(new Event("online"));
    h.document.dispatchEvent(new Event("visibilitychange"));
    expect(h.recover).not.toHaveBeenCalled();
    expect(h.forceReconnect).not.toHaveBeenCalled();
    expect(h.info).not.toHaveBeenCalled();
    h.dispose();
  }
});

test("dispose removes all listeners and cancels any pending probe timer", () => {
  vi.useFakeTimers();
  try {
    const h = createHarness({ status: "connected" }, 5_000);
    h.target.dispatchEvent(new Event("online"));
    expect(h.info).toHaveBeenCalledTimes(1);

    h.dispose();
    vi.advanceTimersByTime(10_000);
    expect(h.forceReconnect).not.toHaveBeenCalled();

    h.state.set({ status: "disconnected", attempt: 1, startedAt: 0 });
    h.target.dispatchEvent(new Event("online"));
    h.document.dispatchEvent(new Event("visibilitychange"));
    expect(h.recover).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
