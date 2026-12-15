import type { ModelScope, ModelTargetOrder } from "@corral/protocol/models";
import type { RpcConnection } from "./rpc-connection.ts";
import { Store, type ReadableStore } from "./store.ts";

export interface TargetOrderSnapshot {
  loaded: boolean;
  revision: number;
  order: readonly ModelScope[];
}

export interface ModelTargetOrderStore extends ReadableStore<TargetOrderSnapshot> {
  refresh(): void;
  save(order: readonly ModelScope[]): Promise<void>;
  close(): void;
}

export function createModelTargetOrderStore(
  connection: RpcConnection,
  initial: ModelTargetOrder = { revision: 0, order: [] },
): ModelTargetOrderStore {
  const state = new Store<TargetOrderSnapshot>({
    loaded: false,
    revision: initial.revision,
    order: initial.order,
  });
  let watchingStatus = "";
  let refreshing: Promise<void> | undefined;

  const apply = (value: ModelTargetOrder): TargetOrderSnapshot => ({
    loaded: true,
    revision: value.revision,
    order: value.order,
  });

  const refresh = () => {
    if (connection.state.getSnapshot().status !== "connected") return;
    if (refreshing !== undefined) return;
    refreshing = connection.api.models
      .targetOrder()
      .then((value) => state.set(apply(value)))
      .catch(() => undefined)
      .finally(() => {
        refreshing = undefined;
      });
  };

  const sync = () => {
    const status = connection.state.getSnapshot().status;
    if (status === "connected" && watchingStatus !== "connected") refresh();
    watchingStatus = status;
  };
  const unsubscribe = connection.state.subscribe(sync);
  sync();

  return {
    subscribe: state.subscribe,
    getSnapshot: state.getSnapshot,
    refresh,
    async save(order) {
      if (!state.getSnapshot().loaded) {
        refresh();
        await refreshing;
      }
      const previous = state.getSnapshot();
      state.set({ ...previous, order });
      try {
        const saved = await connection.api.models.saveTargetOrder({
          revision: previous.revision,
          order: [...order],
        });
        state.set(apply(saved));
      } catch (error) {
        state.set(previous);
        refresh();
        throw error;
      }
    },
    close: () => {
      unsubscribe();
    },
  };
}
