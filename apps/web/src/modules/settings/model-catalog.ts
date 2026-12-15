import type { ChatModel } from "@corral/protocol/chat";
import {
  defaultModelPolicy,
  modelScopeKey,
  type ModelCatalog,
  type ModelCatalogInput,
  type ModelScope,
} from "@corral/protocol/models";
import { useLayoutEffect, useMemo, useSyncExternalStore } from "react";

const NOOP_SUBSCRIBE = () => () => {};
const NO_MEMORY_REVISION = () => 0;
import { catalogView } from "./model-catalog-cache.ts";
import { useConnection, useCorralClient } from "../connection/index.ts";

const DEFAULT_POLICY = defaultModelPolicy();
export interface KnownModelCatalog {
  scope: ModelScope;
  context: ModelCatalogInput["context"];
  profileRevision?: string | undefined;
  models: readonly ChatModel[];
}
export function useModelPreferences(scope: ModelScope) {
  const client = useCorralClient();
  const state = useSyncExternalStore(
    client.modelPreferences.subscribe,
    client.modelPreferences.getSnapshot,
  );
  const failure = useSyncExternalStore(
    client.modelPreferences.failure.subscribe,
    client.modelPreferences.failure.getSnapshot,
  );
  const saved = state.items.find((item) => modelScopeKey(item.scope) === modelScopeKey(scope));
  return {
    loaded: state.loaded,
    failure,
    retry: () => client.modelPreferences.retry(),
    snapshot: state,
    scope,
    revision: saved?.revision ?? 0,
    policy: saved?.policy ?? DEFAULT_POLICY,
  };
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
  const key = JSON.stringify([request, workspace, projectPath, configKey, memoryRevision]);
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
