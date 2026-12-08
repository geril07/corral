import type { ConnectionState } from "./connection-state.ts";
import type { ReadableStore } from "./store.ts";

const DEFAULT_PROBE_TIMEOUT_MS = 5_000;

export interface MobileWakeupDocument extends EventTarget {
  readonly visibilityState: string;
}

export interface MobileWakeupClient {
  readonly connection: {
    readonly state: ReadableStore<ConnectionState>;
    readonly api: {
      readonly server: {
        info(): Promise<unknown>;
      };
    };
  };
  recover(): void;
  forceReconnect(): void;
}

export interface MobileWakeupOptions {
  /** Window-like EventTarget receiving `online` and `pageshow` events. */
  readonly target: EventTarget;
  /** Document-like EventTarget receiving `visibilitychange` events. */
  readonly document: MobileWakeupDocument;
  readonly client: MobileWakeupClient;
  /** Timeout for the liveness probe when waking up with an apparently `connected` socket. */
  readonly probeTimeoutMs?: number | undefined;
}

/**
 * Recovers mobile/backgrounded browser sessions on wakeup (`visibilitychange`, `online`,
 * `pageshow` from bfcache). Immediately retries disconnected sockets and probes apparently
 * connected sockets with a short timeout so silently half-open TCP connections are torn down.
 */
export function installMobileWakeup(options: MobileWakeupOptions): () => void {
  const probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  let disposed = false;
  let probing = false;
  let probeTimer: ReturnType<typeof setTimeout> | undefined;

  const clearProbeTimer = (): void => {
    if (probeTimer !== undefined) {
      clearTimeout(probeTimer);
      probeTimer = undefined;
    }
  };

  const runLivenessProbe = (): void => {
    if (disposed || probing) return;
    probing = true;
    let settled = false;

    const finish = (alive: boolean): void => {
      if (settled) return;
      settled = true;
      probing = false;
      clearProbeTimer();
      if (alive || disposed) return;
      if (options.client.connection.state.getSnapshot().status === "connected") {
        options.client.forceReconnect();
      }
    };

    probeTimer = setTimeout(() => finish(false), probeTimeoutMs);
    void options.client.connection.api.server.info().then(
      () => finish(true),
      () => finish(false),
    );
  };

  const onWakeup = (): void => {
    if (disposed) return;
    const status = options.client.connection.state.getSnapshot().status;
    if (status === "disconnected") {
      options.client.recover();
      return;
    }
    if (status === "connected") {
      runLivenessProbe();
    }
  };

  const onVisibilityChange = (): void => {
    if (options.document.visibilityState === "visible") onWakeup();
  };

  const onOnline = (): void => {
    onWakeup();
  };

  const onPageShow = (event: Event): void => {
    if ("persisted" in event && (event as { persisted?: unknown }).persisted === true) {
      onWakeup();
    }
  };

  options.document.addEventListener("visibilitychange", onVisibilityChange);
  options.target.addEventListener("online", onOnline);
  options.target.addEventListener("pageshow", onPageShow);

  return () => {
    disposed = true;
    probing = false;
    clearProbeTimer();
    options.document.removeEventListener("visibilitychange", onVisibilityChange);
    options.target.removeEventListener("online", onOnline);
    options.target.removeEventListener("pageshow", onPageShow);
  };
}
