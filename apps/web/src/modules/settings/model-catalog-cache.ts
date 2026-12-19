import type { CorralClient } from "@corral/client/corral-client";
import type { ConnectionState } from "@corral/client/connection-state";
import { Store } from "@corral/client/store";
import {
  CATALOG_PROGRESS,
  type ModelCatalog,
  type ModelCatalogInput,
} from "@corral/protocol/models";

type Snapshot = { catalog: ModelCatalog | undefined; checking: boolean };
type Entry = {
  snapshot: Snapshot;
  views: Set<Store<Snapshot>>;
  pending: boolean;
  recheck: boolean;
};
type ConnectionCache = {
  connection: ConnectionState;
  entries: Map<string, Entry>;
  progress?: Promise<boolean>;
};

const caches = new WeakMap<CorralClient, ConnectionCache>();
const MAX_ENTRIES = 32;

function publish(entry: Entry, catalog: ModelCatalog, checking: boolean) {
  // Memory is a live read, not inventory. A later mount must not inherit another draft's preview.
  const { models, status, message, fetchedAt, rememberedThinking } = catalog;
  entry.snapshot = {
    catalog:
      status === "error"
        ? undefined
        : {
            models,
            status,
            message,
            fetchedAt,
            ...(rememberedThinking === undefined ? {} : { rememberedThinking }),
          },
    checking,
  };
  for (const view of entry.views) view.set({ catalog, checking });
}

async function read(
  client: CorralClient,
  cache: ConnectionCache,
  entry: Entry,
  input: ModelCatalogInput,
  manual: boolean,
) {
  const connected = () => client.connection.state.getSnapshot() === cache.connection;
  if (!connected()) return;
  const previous = entry.snapshot.catalog;
  if (manual && !entry.snapshot.checking) {
    entry.snapshot = { catalog: previous, checking: true };
    for (const view of entry.views) view.set({ ...view.getSnapshot(), checking: true });
  }
  if (entry.pending) return;
  entry.pending = true;
  try {
    const api = client.connection.api;
    cache.progress ??= api.server
      .info()
      .then((info) => info.features.includes(CATALOG_PROGRESS))
      .catch((error) => {
        delete cache.progress;
        throw error;
      });
    const supported = await cache.progress;
    if (!connected()) return;
    const request = (refresh: boolean) =>
      api.models.catalog({
        ...input,
        refresh,
        ...(supported ? { interim: true } : {}),
      });
    let first = await request(manual);
    // A warm list is interactive before its ordinary read returns. A click during that
    // interval joins an existing check, but still bypasses a plain TTL hit once.
    if (connected() && !manual && entry.snapshot.checking && !first.checking)
      first = await request(true);
    if (!connected()) return;
    if (!first.checking) {
      publish(entry, first, false);
      return;
    }
    // A transport failure can leave a local fallback even when the server has usable rows.
    publish(entry, previous?.status === "stale" ? previous : first, true);
    const final = await api.models.catalog(input);
    if (connected()) publish(entry, final, false);
  } catch {
    if (!connected()) return;
    const saved = entry.snapshot.catalog;
    publish(
      entry,
      saved?.models.length
        ? {
            ...saved,
            status: "stale",
            message: "Could not load models. Showing the previous catalog.",
          }
        : { models: [], status: "error", fetchedAt: null, message: "Could not load models." },
      false,
    );
  } finally {
    entry.pending = false;
    if (entry.recheck) {
      entry.recheck = false;
      void read(client, cache, entry, input, false);
    }
  }
}

/** ReconnectingSocket emits a new connected snapshot for each socket, even across unmounts. */
export function catalogView(client: CorralClient, connection: ConnectionState, key: string) {
  const existing = caches.get(client);
  let cache: ConnectionCache;
  if (existing?.connection === connection) {
    cache = existing;
  } else {
    // Preserve last known catalogs across socket reconnects so the UI revalidates in place
    // instead of flashing "Loading models…" on every server restart.
    const carried = new Map<string, Entry>();
    if (existing !== undefined) {
      for (const [entryKey, prev] of existing.entries) {
        if (prev.snapshot.catalog !== undefined) {
          carried.set(entryKey, {
            snapshot: { catalog: prev.snapshot.catalog, checking: false },
            views: new Set(),
            pending: false,
            recheck: false,
          });
        }
      }
    }
    cache = { connection, entries: carried };
  }
  caches.set(client, cache);
  const entry: Entry = cache.entries.get(key) ?? {
    snapshot: { catalog: undefined, checking: false },
    views: new Set(),
    pending: false,
    recheck: false,
  };
  if (!cache.entries.has(key)) {
    cache.entries.set(key, entry);
    if (cache.entries.size > MAX_ENTRIES) cache.entries.delete(cache.entries.keys().next().value!);
  }
  const view = new Store(entry.snapshot);
  return {
    subscribe: view.subscribe,
    getSnapshot: view.getSnapshot,
    open(input: ModelCatalogInput) {
      if (cache.entries.get(key) === entry) {
        cache.entries.delete(key);
        cache.entries.set(key, entry);
      }
      entry.views.add(view);
      view.set(entry.snapshot);
      void read(client, cache, entry, input, false);
      return () => {
        entry.views.delete(view);
      };
    },
    refresh(input: ModelCatalogInput) {
      if (entry.views.has(view)) void read(client, cache, entry, input, true);
    },
    /** Re-reads remembered choices without dropping the mounted catalog snapshot. */
    revalidate(input: ModelCatalogInput) {
      if (!entry.views.has(view)) return;
      if (entry.pending) {
        entry.recheck = true;
        return;
      }
      void read(client, cache, entry, input, false);
    },
  };
}
