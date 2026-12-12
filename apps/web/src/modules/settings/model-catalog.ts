import type { ChatModel } from "@corral/protocol/chat";
import {
  defaultModelPolicy,
  modelScopeKey,
  type ModelCatalog,
  type ModelCatalogInput,
  type ModelScope,
} from "@corral/protocol/models";
import { useRef, useSyncExternalStore } from "react";
import { useRpcQuery } from "../../common/hooks/use-rpc-query.ts";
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
  const key = JSON.stringify(input);
  const refresh = useRef(false);
  const currentKnown =
    known &&
    modelScopeKey(known.scope) === modelScopeKey(input.scope) &&
    known.context.taskId === input.context.taskId &&
    known.context.projectId === input.context.projectId &&
    known.profileRevision === input.expectedProfileRevision
      ? known
      : undefined;
  const query = useRpcQuery(
    (signal) =>
      client.connection.api.models.catalog({ ...input, refresh: refresh.current }, { signal }),
    key,
    { enabled: active && !currentKnown },
  );
  const previous = query.data;
  const fallback: ModelCatalog = previous?.models.length
    ? {
        ...previous,
        status: "stale",
        message: "Could not load models. Showing the previous catalog.",
      }
    : { models: [], status: "error", fetchedAt: null, message: "Could not load models." };
  const reported: ModelCatalog | undefined = currentKnown
    ? {
        models: [...currentKnown.models],
        status: "ready",
        fetchedAt: null,
        message: "Reported by the running chat.",
      }
    : query.status === "error"
      ? fallback
      : previous;
  return {
    catalog: reported,
    loading: active && !reported,
    disconnected: connection.status !== "connected",
    refreshing: query.reloading,
    refresh: () => {
      refresh.current = true;
      query.reload();
    },
  };
}
