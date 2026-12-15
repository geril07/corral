import {
  MODEL_SELECTION_MEMORY,
  type ModelMemory,
  type ModelMemoryWrite,
} from "@corral/protocol/models";
import type { RpcConnection } from "./rpc-connection.ts";
import { Store, type ReadableStore } from "./store.ts";

export interface ModelMemorySnapshot {
  /** True once the server has answered once, or the server does not offer this build feature. */
  loaded: boolean;
  /** The shared last explicit model selection, or null before one exists. */
  memory: ModelMemory | null;
  /** Incremented on every fresh answer, so catalog readers refresh remembered thinking. */
  revision: number;
}

export interface ModelMemoryStore extends ReadableStore<ModelMemorySnapshot> {
  /** The latest watch refusal while connected; a dropped socket keeps the last memory. */
  readonly failure: ReadableStore<unknown>;
  /** Records an explicit model and/or thinking choice; a failure leaves the last memory intact. */
  remember(write: ModelMemoryWrite): Promise<void>;
  retry(): void;
  close(): void;
}

/**
 * The server shares one last-selected model across every project and client, so this store follows
 * a watch rather than keeping anything device-local. A connection loss retains the last known
 * selection; catalog or transport failures never erase what the server has stored.
 */
export function createModelMemoryStore(connection: RpcConnection): ModelMemoryStore {
  const store = new Store<ModelMemorySnapshot>({ loaded: false, memory: null, revision: 0 });
  const failure = new Store<unknown>(undefined);
  // Feature answers belong to one connection generation.
  const features = new WeakMap<object, Promise<boolean>>();
  let watching: object | undefined;
  let lastSignature: string | undefined;

  const state = () => connection.state.getSnapshot();
  const supported = (): Promise<boolean> => {
    const key = state();
    const existing = features.get(key);
    if (existing !== undefined) return existing;
    const pending = connection.api.server
      .info()
      .then((info) => info.features.includes(MODEL_SELECTION_MEMORY))
      .catch((error: unknown) => {
        features.delete(key);
        throw error;
      });
    features.set(key, pending);
    return pending;
  };
  const publish = (memory: ModelMemory | null) => {
    const current = store.getSnapshot();
    store.set({ loaded: true, memory, revision: current.revision + 1 });
  };

  async function follow(token: object) {
    try {
      if (!(await supported())) {
        if (watching !== token) return;
        store.set({ ...store.getSnapshot(), loaded: true });
        return;
      }
      if (watching !== token) return;
      let firstYield = true;
      for await (const items of await connection.api.models.memory()) {
        if (watching !== token) return;
        failure.set(undefined);
        const memory = items[0] ?? null;
        const signature = JSON.stringify(memory);
        const current = store.getSnapshot();
        if (!current.loaded) {
          lastSignature = signature;
          store.set({ loaded: true, memory, revision: current.revision });
        } else if (firstYield && signature === lastSignature) {
          store.set({ ...current, loaded: true });
        } else {
          // Every later server event is a preference write; it bumps the revision even when the
          // last-selected snapshot is unchanged, so catalogs refresh their remembered thinking.
          lastSignature = signature;
          publish(memory);
        }
        firstYield = false;
      }
    } catch (error) {
      if (watching !== token) return;
      watching = undefined;
      if (state().status !== "connected") return;
      console.error("models.memory failed", error);
      failure.set(error);
    }
  }

  const sync = () => {
    const connected = state().status === "connected";
    if (connected && watching === undefined) {
      failure.set(undefined);
      watching = {};
      void follow(watching);
    } else if (!connected) {
      watching = undefined;
      failure.set(undefined);
    }
  };
  const unsubscribe = connection.state.subscribe(sync);
  sync();

  return {
    subscribe: store.subscribe,
    getSnapshot: store.getSnapshot,
    failure: { subscribe: failure.subscribe, getSnapshot: failure.getSnapshot },
    remember: async (write) => {
      if (state().status !== "connected") throw new Error("not connected to the server");
      if (!(await supported())) return;
      const result = await connection.api.models.select(write);
      failure.set(undefined);
      const memory = result[0] ?? null;
      lastSignature = JSON.stringify(memory);
      publish(memory);
    },
    retry: sync,
    close: () => {
      unsubscribe();
      watching = undefined;
    },
  };
}
