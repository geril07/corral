import type { ChatModel } from "@corral/protocol/chat";
import {
  defaultModelPolicy,
  modelScopeKey,
  type ModelCatalog,
  type ModelCatalogInput,
  type ModelPolicy,
  type ModelPreferences,
  type ModelScope,
} from "@corral/protocol/models";
import { Store } from "@corral/client/store";
import { useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { catalogView } from "./model-catalog-cache.ts";
import { useConnection, useCorralClient } from "../connection/index.ts";

const NOOP_SUBSCRIBE = () => () => {};
const NO_MEMORY_REVISION = () => 0;

const DEFAULT_POLICY = defaultModelPolicy();
const EMPTY_EDITS = new Map<
  string,
  import("@corral/client/model-preferences-store").ModelPreferenceEdit
>();
const EMPTY_STORE = {
  subscribe: () => () => undefined,
  getSnapshot: () => EMPTY_EDITS,
};
export interface KnownModelCatalog {
  scope: ModelScope;
  context: ModelCatalogInput["context"];
  profileRevision?: string | undefined;
  acpAgentId?: string | undefined;
  models: readonly ChatModel[];
}
export function policyForPreferences(
  state: { items: readonly ModelPreferences[] },
  edits: ReadonlyMap<string, import("@corral/client/model-preferences-store").ModelPreferenceEdit>,
  scope: ModelScope,
): ModelPolicy {
  const key = modelScopeKey(scope);
  const edit = edits.get(key);
  if (edit?.policy !== undefined) return edit.policy;
  return state.items.find((item) => modelScopeKey(item.scope) === key)?.policy ?? DEFAULT_POLICY;
}
export function useModelPreferences(scope: ModelScope) {
  const client = useCorralClient();
  const state = useSyncExternalStore(
    client.modelPreferences.subscribe,
    client.modelPreferences.getSnapshot,
  );
  const editsStore = client.modelPreferences.edits ?? EMPTY_STORE;
  const edits = useSyncExternalStore(editsStore.subscribe, editsStore.getSnapshot);
  const failure = useSyncExternalStore(
    client.modelPreferences.failure.subscribe,
    client.modelPreferences.failure.getSnapshot,
  );
  const key = modelScopeKey(scope);
  const saved = state.items.find((item) => modelScopeKey(item.scope) === key);
  const edit = edits.get(key);
  return {
    loaded: state.loaded,
    failure,
    retry: () => client.modelPreferences.retry(),
    snapshot: state,
    scope,
    revision: saved?.revision ?? 0,
    policy: edit?.policy ?? saved?.policy ?? DEFAULT_POLICY,
    pending: edit?.pending ?? false,
    error: edit?.error ?? null,
    mutate: (update: (policy: ModelPolicy) => ModelPolicy) =>
      client.modelPreferences.mutate?.(scope, update) ?? Promise.resolve(),
  };
}

export function useModelPreferencesStore() {
  const client = useCorralClient();
  const state = useSyncExternalStore(
    client.modelPreferences.subscribe,
    client.modelPreferences.getSnapshot,
  );
  const editsStore = client.modelPreferences.edits ?? EMPTY_STORE;
  const edits = useSyncExternalStore(editsStore.subscribe, editsStore.getSnapshot);
  const failure = useSyncExternalStore(
    client.modelPreferences.failure.subscribe,
    client.modelPreferences.failure.getSnapshot,
  );
  return {
    state,
    edits,
    failure,
    retry: () => client.modelPreferences.retry(),
    mutate: (scope: ModelScope, update: (policy: ModelPolicy) => ModelPolicy) =>
      client.modelPreferences.mutate?.(scope, update) ?? Promise.resolve(),
  };
}

const EMPTY_TARGET_ORDER_SNAPSHOT = {
  loaded: true,
  revision: 0,
  order: [] as readonly ModelScope[],
};
const EMPTY_TARGET_ORDER = {
  subscribe: () => () => undefined,
  getSnapshot: () => EMPTY_TARGET_ORDER_SNAPSHOT,
};

export function useModelTargetOrder() {
  const client = useCorralClient();
  const store = client.modelTargetOrder ?? EMPTY_TARGET_ORDER;
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  useEffect(() => {
    client.modelTargetOrder?.refresh();
  }, [client]);
  return snapshot;
}

/** Stable ordering by the shared target order; targets without an entry keep their default order. */
export function orderByTargetOrder<T>(
  items: readonly T[],
  order: readonly ModelScope[],
  scopeOf: (item: T) => ModelScope,
): T[] {
  const positions = new Map(order.map((scope, index) => [modelScopeKey(scope), index]));
  return items
    .map((item, index) => ({ item, index, rank: positions.get(modelScopeKey(scopeOf(item))) }))
    .toSorted((left, right) => {
      const a = left.rank ?? Number.MAX_SAFE_INTEGER;
      const b = right.rank ?? Number.MAX_SAFE_INTEGER;
      return a === b ? left.index - right.index : a - b;
    })
    .map(({ item }) => item);
}

export interface ModelCatalogTarget {
  /** Stable target identity; configured ACP entries include their own id. */
  key: string;
  scope: ModelScope;
  acpAgentId?: string | undefined;
  expectedProfileRevision?: string | undefined;
  active: boolean;
  known?: KnownModelCatalog | undefined;
}

export interface ModelCatalogState {
  catalog: ModelCatalog | undefined;
  loading: boolean;
  refreshing: boolean;
  disconnected: boolean;
  known: boolean;
  refresh: () => void;
}

/**
 * Several target catalogs at once for the Favorites and cross-agent search views. Only targets
 * marked active open a read; a target reported by a running chat reuses that live list.
 */
export function useModelCatalogs(
  targets: readonly ModelCatalogTarget[],
  context: ModelCatalogInput["context"],
): ReadonlyMap<string, ModelCatalogState> {
  const client = useCorralClient();
  const connection = useConnection();
  const memoryRevision = useSyncExternalStore(
    client.modelMemory?.subscribe ?? NOOP_SUBSCRIBE,
    client.modelMemory ? () => client.modelMemory.getSnapshot().revision : NO_MEMORY_REVISION,
  );
  const { taskId, projectId } = context;
  const workspace = useSyncExternalStore(client.tasks.subscribe, () => {
    const task = taskId
      ? client.tasks.getSnapshot().tasks.find((item) => item.id === taskId)
      : undefined;
    return JSON.stringify([task?.workspacePath, task?.workspaceRevision]);
  });
  const projectPath = useSyncExternalStore(client.projects.subscribe, () =>
    projectId
      ? client.projects.getSnapshot().projects.find((item) => item.id === projectId)?.path
      : undefined,
  );
  const configKey = useSyncExternalStore(client.config.subscribe, () => {
    const state = client.config.getSnapshot();
    return JSON.stringify(
      targets.map((target) => {
        const profile = state.profiles.find((item) => item.id === target.scope.profileId);
        return [
          target.key,
          state.config.agents[target.scope.kind],
          profile?.revision,
          profile?.enabled,
        ];
      }),
    );
  });
  const targetsRef = useRef(targets);
  targetsRef.current = targets;
  const targetsKey = JSON.stringify(
    targets.map((target) => [
      target.key,
      target.scope,
      target.acpAgentId ?? null,
      target.expectedProfileRevision ?? null,
      target.active,
      target.known === undefined
        ? null
        : {
            profileRevision: target.known.profileRevision,
            acpAgentId: target.known.acpAgentId ?? null,
            context: target.known.context,
            models: target.known.models.map((model) => [
              model.provider,
              model.id,
              model.name,
              model.providerName ?? null,
              model.reasoningLevels ?? null,
              model.variants ?? null,
              model.stale ?? null,
            ]),
          },
    ]),
  );
  const entries = useMemo(() => {
    return targetsRef.current.map((target) => {
      const known =
        target.known &&
        modelScopeKey(target.known.scope) === modelScopeKey(target.scope) &&
        target.known.context.taskId === taskId &&
        target.known.context.projectId === projectId &&
        target.known.profileRevision === target.expectedProfileRevision &&
        target.known.acpAgentId === target.acpAgentId
          ? target.known
          : undefined;
      const request: ModelCatalogInput = {
        scope: { ...target.scope },
        context: {
          ...(taskId === undefined ? {} : { taskId }),
          ...(projectId === undefined ? {} : { projectId }),
        },
        ...(target.acpAgentId === undefined ? {} : { acpAgentId: target.acpAgentId }),
        ...(target.expectedProfileRevision === undefined
          ? {}
          : { expectedProfileRevision: target.expectedProfileRevision }),
      };
      const state = client.config.getSnapshot();
      const profile = state.profiles.find((item) => item.id === target.scope.profileId);
      const scopeConfigKey = JSON.stringify([
        state.config.agents[target.scope.kind],
        profile?.revision,
        profile?.enabled,
      ]);
      const view = known
        ? undefined
        : catalogView(
            client,
            connection,
            JSON.stringify([request, workspace, projectPath, scopeConfigKey]),
          );
      return { ...target, request, view, known };
    });
    // targetsKey and configKey stand in for the targets' and configs' serialized contents.
  }, [targetsKey, configKey, workspace, projectPath, taskId, projectId, client, connection]);

  const aggregate = useMemo(() => {
    type ViewSnapshot = { catalog: ModelCatalog | undefined; checking: boolean } | undefined;
    const store = new Store<ViewSnapshot[]>(entries.map((entry) => entry.view?.getSnapshot()));
    const sync = () => store.set(entries.map((entry) => entry.view?.getSnapshot()));
    return { store, sync };
  }, [entries]);

  useEffect(() => {
    const unsubscribes = entries.map(
      (entry) => entry.view?.subscribe(aggregate.sync) ?? (() => {}),
    );
    aggregate.sync();
    return () => {
      for (const unsubscribe of unsubscribes) unsubscribe();
    };
  }, [entries, aggregate]);

  useLayoutEffect(() => {
    if (connection.status !== "connected") return undefined;
    const closes: (() => void)[] = [];
    for (const entry of entries) {
      if (entry.active && entry.view && !entry.known) closes.push(entry.view.open(entry.request));
    }
    return () => {
      for (const close of closes) close();
    };
  }, [entries, connection.status]);

  // A preference write changes remembered choices, not model inventory: refresh the live views in
  // place so their mounted catalogs never drop to an empty snapshot between reads.
  const memoryRevisionRef = useRef(memoryRevision);
  useLayoutEffect(() => {
    const previous = memoryRevisionRef.current;
    memoryRevisionRef.current = memoryRevision;
    if (previous === memoryRevision || connection.status !== "connected") return;
    for (const entry of entries) {
      if (entry.active && entry.view && !entry.known) entry.view.revalidate(entry.request);
    }
  }, [entries, connection.status, memoryRevision]);

  const snapshots = useSyncExternalStore(aggregate.store.subscribe, aggregate.store.getSnapshot);

  return useMemo(() => {
    const result = new Map<string, ModelCatalogState>();
    targetsRef.current.forEach((target, index) => {
      const entry = entries[index];
      const known =
        target.known &&
        modelScopeKey(target.known.scope) === modelScopeKey(target.scope) &&
        target.known.context.taskId === taskId &&
        target.known.context.projectId === projectId &&
        target.known.profileRevision === target.expectedProfileRevision &&
        target.known.acpAgentId === target.acpAgentId
          ? target.known
          : undefined;
      const reported: ModelCatalog | undefined = known
        ? {
            models: [...known.models],
            status: "ready",
            fetchedAt: null,
            message: "Reported by the running chat.",
          }
        : snapshots[index]?.catalog;
      result.set(target.key, {
        catalog: reported,
        loading: target.active && !known && !reported,
        refreshing: target.active && !known && !!snapshots[index]?.checking,
        disconnected: connection.status !== "connected",
        known: known !== undefined,
        refresh: () => {
          if (connection.status === "connected" && entry?.view) entry.view.refresh(entry.request);
        },
      });
    });
    return result;
  }, [targetsKey, snapshots, entries, connection.status, taskId, projectId]);
}

/** Every render carries provenance; a late previous-profile result can never flash in this picker. */
export function useModelCatalog(
  input: ModelCatalogInput,
  active: boolean,
  known?: KnownModelCatalog,
) {
  const client = useCorralClient();
  const connection = useConnection();
  // A task can move to another worktree without changing its id. Only the server resolves
  // the launch; these local facts invalidate a displayed result before the next RPC returns.
  const { taskId, projectId } = input.context;
  const { kind, profileId } = input.scope;
  const { expectedProfileRevision, acpAgentId } = input;
  const memoryRevision = useSyncExternalStore(
    client.modelMemory?.subscribe ?? NOOP_SUBSCRIBE,
    client.modelMemory ? () => client.modelMemory.getSnapshot().revision : NO_MEMORY_REVISION,
  );
  const workspace = useSyncExternalStore(client.tasks.subscribe, () => {
    const task = taskId
      ? client.tasks.getSnapshot().tasks.find((item) => item.id === taskId)
      : undefined;
    return JSON.stringify([task?.workspacePath, task?.workspaceRevision]);
  });
  const projectPath = useSyncExternalStore(client.projects.subscribe, () =>
    projectId
      ? client.projects.getSnapshot().projects.find((project) => project.id === projectId)?.path
      : undefined,
  );
  const configKey = useSyncExternalStore(client.config.subscribe, () => {
    const state = client.config.getSnapshot();
    const profile = state.profiles.find((item) => item.id === input.scope.profileId);
    return JSON.stringify([
      state.config.agents[input.scope.kind],
      profile?.revision,
      profile?.enabled,
    ]);
  });
  const request = useMemo(
    () => ({
      scope: { kind, profileId },
      context: { taskId, projectId },
      expectedProfileRevision,
      acpAgentId,
    }),
    [kind, profileId, taskId, projectId, expectedProfileRevision, acpAgentId],
  );
  const key = JSON.stringify([request, workspace, projectPath, configKey]);
  const currentKnown =
    known &&
    modelScopeKey(known.scope) === modelScopeKey(input.scope) &&
    known.context.taskId === input.context.taskId &&
    known.context.projectId === input.context.projectId &&
    known.profileRevision === input.expectedProfileRevision &&
    input.acpAgentId === undefined
      ? known
      : undefined;
  const enabled = active && !currentKnown && connection.status === "connected";
  const view = useMemo(() => catalogView(client, connection, key), [client, connection, key]);
  const snapshot = useSyncExternalStore(view.subscribe, view.getSnapshot);
  useLayoutEffect(() => (enabled ? view.open(request) : undefined), [enabled, view, request]);
  const memoryRevisionRef = useRef(memoryRevision);
  useLayoutEffect(() => {
    const previous = memoryRevisionRef.current;
    memoryRevisionRef.current = memoryRevision;
    if (previous === memoryRevision || !enabled) return;
    view.revalidate(request);
  }, [enabled, memoryRevision, request, view]);
  const reported: ModelCatalog | undefined = currentKnown
    ? {
        models: [...currentKnown.models],
        status: "ready",
        fetchedAt: null,
        message: "Reported by the running chat.",
      }
    : snapshot.catalog;
  return {
    catalog: reported,
    loading: active && !reported,
    disconnected: connection.status !== "connected",
    refreshing: enabled && snapshot.checking,
    refresh: () => view.refresh(request),
  };
}
