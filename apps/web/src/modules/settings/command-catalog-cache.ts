import type { ConnectionState } from "@corral/client/connection-state";
import type { CorralClient } from "@corral/client/corral-client";
import { Store } from "@corral/client/store";
import type { CommandsCatalog, CommandsCatalogInput } from "@corral/protocol/models";

type Snapshot = { catalog: CommandsCatalog | undefined; checking: boolean };
type Entry = {
  snapshot: Snapshot;
  views: Set<Store<Snapshot>>;
  pending: boolean;
};
type ConnectionCache = {
  connection: ConnectionState;
  entries: Map<string, Entry>;
};

const caches = new WeakMap<CorralClient, ConnectionCache>();
const MAX_ENTRIES = 32;

function publish(entry: Entry, catalog: CommandsCatalog, checking: boolean) {
  entry.snapshot = {
    catalog: catalog.status === "error" ? undefined : catalog,
    checking,
  };
  for (const view of entry.views) view.set({ catalog, checking });
}

async function read(
  client: CorralClient,
  cache: ConnectionCache,
  entry: Entry,
  input: CommandsCatalogInput,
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
    const request = (refresh: boolean) =>
      api.chat.commandsCatalog({
        ...input,
        refresh,
        interim: true,
      });
    let first = await request(manual);
    if (connected() && !manual && entry.snapshot.checking && !first.checking) {
      first = await request(true);
    }
    if (!connected()) return;
    if (!first.checking) {
      publish(entry, first, false);
      return;
    }
    publish(entry, previous?.status === "stale" ? previous : first, true);
    const final = await api.chat.commandsCatalog(input);
    if (connected()) publish(entry, final, false);
  } catch {
    if (!connected()) return;
    const saved = entry.snapshot.catalog;
    publish(
      entry,
      saved !== undefined && (saved.commands.length > 0 || saved.skills.length > 0)
        ? { ...saved, status: "stale" }
        : { commands: [], skills: [], status: "error", fetchedAt: null, message: null },
      false,
    );
  } finally {
    entry.pending = false;
  }
}

/** Shared per-connection cache for cold `chat.commandsCatalog` reads, mirroring `model-catalog-cache.ts`. */
export function commandsCatalogView(
  client: CorralClient,
  connection: ConnectionState,
  key: string,
) {
  const existing = caches.get(client);
  const cache: ConnectionCache =
    existing?.connection === connection ? existing : { connection, entries: new Map() };
  caches.set(client, cache);
  const entry: Entry = cache.entries.get(key) ?? {
    snapshot: { catalog: undefined, checking: false },
    views: new Set(),
    pending: false,
  };
  if (!cache.entries.has(key)) {
    cache.entries.set(key, entry);
    if (cache.entries.size > MAX_ENTRIES) cache.entries.delete(cache.entries.keys().next().value!);
  }
  const view = new Store(entry.snapshot);
  return {
    subscribe: view.subscribe,
    getSnapshot: view.getSnapshot,
    open(input: CommandsCatalogInput) {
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
    refresh(input: CommandsCatalogInput) {
      if (entry.views.has(view)) void read(client, cache, entry, input, true);
    },
  };
}
