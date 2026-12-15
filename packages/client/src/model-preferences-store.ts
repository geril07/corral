import {
  defaultModelPolicy,
  modelScopeKey,
  type ModelPolicy,
  type ModelPreferences,
  type ModelScope,
} from "@corral/protocol/models";
import { describeError } from "./rpc-errors.ts";
import type { RpcConnection } from "./rpc-connection.ts";
import { Store, type ReadableStore } from "./store.ts";
import { createWatchStore, type WatchStore } from "./watch-store.ts";

export interface PreferencesSnapshot {
  loaded: boolean;
  items: readonly ModelPreferences[];
}

export interface ModelPreferenceEdit {
  /** Optimistic policy while an action is pending or its acknowledgement is catching up. */
  readonly policy: ModelPolicy | undefined;
  readonly pending: boolean;
  readonly error: {
    readonly message: string;
    retry: () => void;
  } | null;
}

export interface ModelPreferencesStore extends WatchStore<PreferencesSnapshot> {
  /** Per-scope optimistic overlay and the last failed action's recoverable error. */
  readonly edits: ReadableStore<ReadonlyMap<string, ModelPreferenceEdit>>;
  mutate(scope: ModelScope, update: (policy: ModelPolicy) => ModelPolicy): Promise<void>;
}

interface Runtime {
  scope: ModelScope;
  /** Revision the next queued save is based on. */
  revision: number;
  pending: number;
  lastUpdate?: ((policy: ModelPolicy) => ModelPolicy) | undefined;
  /** Revisions an acknowledgement replaced; watch snapshots of these are stale. */
  superseded: Set<number>;
  /** The saved revision the watch has not shown yet. */
  awaiting?: number | undefined;
  epoch: number;
  chain: Promise<void>;
  errorIntent?: ((policy: ModelPolicy) => ModelPolicy) | undefined;
}

function samePolicy(left: ModelPolicy, right: ModelPolicy): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function createModelPreferencesStore(connection: RpcConnection): ModelPreferencesStore {
  const watch = createWatchStore<ModelPreferences, PreferencesSnapshot>(connection, {
    name: "models.watch",
    label: "model preferences",
    initial: { loaded: false, items: [] },
    watch: (rpc) => rpc.api.models.watch(),
    toSnapshot: (items) => ({ loaded: true, items }),
  });
  const edits = new Store<ReadonlyMap<string, ModelPreferenceEdit>>(new Map());
  const runtimes = new Map<string, Runtime>();

  const setEdit = (key: string, edit: ModelPreferenceEdit | undefined) => {
    const current = edits.getSnapshot();
    const existing = current.get(key);
    if (
      edit === undefined
        ? existing === undefined
        : existing !== undefined &&
          existing.pending === edit.pending &&
          existing.policy === edit.policy &&
          existing.error?.message === edit.error?.message
    )
      return;
    const next = new Map(current);
    if (edit === undefined) next.delete(key);
    else next.set(key, edit);
    edits.set(next);
  };

  const confirmedOf = (scope: ModelScope): ModelPreferences | undefined => {
    const key = modelScopeKey(scope);
    return watch.getSnapshot().items.find((item) => modelScopeKey(item.scope) === key);
  };

  const runtimeOf = (scope: ModelScope): Runtime => {
    const key = modelScopeKey(scope);
    let runtime = runtimes.get(key);
    if (runtime === undefined) {
      runtime = {
        scope,
        revision: confirmedOf(scope)?.revision ?? 0,
        pending: 0,
        superseded: new Set(),
        epoch: 0,
        chain: Promise.resolve(),
      };
      runtimes.set(key, runtime);
    }
    return runtime;
  };

  const settleFromConfirmed = (scope: ModelScope, runtime: Runtime) => {
    const key = modelScopeKey(scope);
    const confirmed = confirmedOf(scope);
    const revision = confirmed?.revision ?? 0;
    const edit = edits.getSnapshot().get(key);
    if (runtime.pending > 0) return;
    if (runtime.awaiting !== undefined) {
      if (revision === runtime.awaiting || !runtime.superseded.has(revision)) {
        runtime.awaiting = undefined;
        runtime.superseded.clear();
        runtime.revision = revision;
        if (edit !== undefined && edit.error === null) setEdit(key, undefined);
      }
      return;
    }
    runtime.revision = revision;
    if (edit?.error != null && runtime.errorIntent !== undefined) {
      const policy = confirmed?.policy ?? defaultModelPolicy();
      if (samePolicy(runtime.errorIntent(policy), policy)) {
        runtime.errorIntent = undefined;
        setEdit(key, undefined);
      }
    }
  };

  watch.subscribe(() => {
    for (const runtime of runtimes.values()) settleFromConfirmed(runtime.scope, runtime);
  });

  async function mutate(scope: ModelScope, update: (policy: ModelPolicy) => ModelPolicy) {
    const snapshot = watch.getSnapshot();
    if (!snapshot.loaded) return;
    const key = modelScopeKey(scope);
    const runtime = runtimeOf(scope);
    const confirmed = confirmedOf(scope);
    const confirmedPolicy = confirmed?.policy ?? defaultModelPolicy();
    const edit = edits.getSnapshot().get(key);
    if (runtime.pending === 0 && runtime.awaiting === undefined) {
      runtime.revision = confirmed?.revision ?? 0;
    }
    const displayed = edit?.policy ?? confirmedPolicy;
    const next = update(displayed);
    if (samePolicy(next, displayed)) {
      if (runtime.pending === 0 && edit?.error != null && runtime.errorIntent !== undefined) {
        if (samePolicy(runtime.errorIntent(confirmedPolicy), confirmedPolicy)) {
          runtime.errorIntent = undefined;
          setEdit(key, undefined);
        }
      }
      return;
    }
    runtime.lastUpdate = update;
    runtime.errorIntent = undefined;
    runtime.pending += 1;
    setEdit(key, { policy: next, pending: true, error: null });
    const token = runtime.epoch;

    const task = async () => {
      if (token !== runtime.epoch) return;
      const revision = runtime.revision;
      try {
        if (connection.state.getSnapshot().status !== "connected")
          throw new Error("The server is not connected.");
        const saved = await connection.api.models.save({ scope, revision, policy: next });
        if (token !== runtime.epoch) return;
        runtime.superseded.add(revision);
        runtime.revision = saved.revision;
        runtime.pending -= 1;
        if (runtime.pending === 0) {
          runtime.awaiting = saved.revision;
          const current = edits.getSnapshot().get(key);
          if (current?.error == null) {
            setEdit(key, { policy: saved.policy, pending: false, error: null });
          }
          settleFromConfirmed(scope, runtime);
        }
      } catch (error) {
        if (token !== runtime.epoch) return;
        runtime.epoch += 1;
        runtime.pending = 0;
        runtime.awaiting = undefined;
        runtime.superseded.clear();
        runtime.revision = confirmedOf(scope)?.revision ?? 0;
        const intent = runtime.lastUpdate ?? update;
        const latestPolicy = confirmedOf(scope)?.policy ?? defaultModelPolicy();
        if (samePolicy(intent(latestPolicy), latestPolicy)) {
          runtime.errorIntent = undefined;
          setEdit(key, undefined);
        } else {
          runtime.errorIntent = intent;
          setEdit(key, {
            policy: undefined,
            pending: false,
            error: {
              message: describeError(error),
              retry: () => {
                void mutate(scope, intent);
              },
            },
          });
        }
      }
    };
    runtime.chain = runtime.chain.then(task, task);
    await runtime.chain;
  }

  return {
    subscribe: watch.subscribe,
    getSnapshot: watch.getSnapshot,
    failure: watch.failure,
    retry: () => watch.retry(),
    close: () => watch.close(),
    edits: { subscribe: edits.subscribe, getSnapshot: edits.getSnapshot },
    mutate,
  };
}
