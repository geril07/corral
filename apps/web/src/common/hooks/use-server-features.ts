import type { CorralClient } from "@corral/client/corral-client";
import type { ConnectionState } from "@corral/client/connection-state";
import { useEffect, useSyncExternalStore, useState } from "react";

const NO_CONNECTION: ConnectionState = { status: "connecting", attempt: 0, startedAt: 0 };
const NOOP_SUBSCRIBE = () => () => undefined;

interface FeatureEntry {
  readonly connection: ConnectionState;
  readonly api: CorralClient["connection"]["api"];
  readonly promise: Promise<readonly string[]>;
}

const featureCache = new WeakMap<CorralClient, FeatureEntry>();

/**
 * The optional features the connected server advertises. One read is shared by every mounted
 * composer on the same client and reconnect, so a capability check never multiplies requests.
 */
export function useServerFeatures(client: CorralClient | undefined): readonly string[] | undefined {
  const connection = useSyncExternalStore(
    client?.connection.state.subscribe ?? NOOP_SUBSCRIBE,
    () => client?.connection.state.getSnapshot() ?? NO_CONNECTION,
    () => client?.connection.state.getSnapshot() ?? NO_CONNECTION,
  );
  const api = client?.connection.api;
  const [resolved, setResolved] = useState<{
    readonly connection: ConnectionState;
    readonly api: CorralClient["connection"]["api"];
    readonly features: readonly string[];
  }>();
  useEffect(() => {
    if (client === undefined || api === undefined || connection.status !== "connected") {
      return undefined;
    }
    let cancelled = false;
    let entry = featureCache.get(client);
    if (entry === undefined || entry.connection !== connection || entry.api !== api) {
      const promise = api.server.info().then(
        (info) => info.features,
        (error: unknown) => {
          if (featureCache.get(client)?.promise === promise) featureCache.delete(client);
          throw error;
        },
      );
      entry = { connection, api, promise };
      featureCache.set(client, entry);
    }
    entry.promise.then(
      (features) => {
        if (!cancelled) setResolved({ connection, api, features });
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [client, api, connection]);
  return resolved !== undefined && resolved.connection === connection && resolved.api === api
    ? resolved.features
    : undefined;
}
