import type { ConnectionState } from "@corral/client/connection-state";
import type { CorralClient } from "@corral/client/corral-client";
import type {
  AgentCommandItem,
  AgentSkillItem,
  ChatDriverCapabilities,
} from "@corral/protocol/chat";
import type { AgentKind } from "@corral/protocol/config";
import { COMPOSER_COMMANDS, type CommandsCatalogInput } from "@corral/protocol/models";
import { useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { useServerFeatures } from "../../common/hooks/use-server-features.ts";
import { commandsCatalogView } from "./command-catalog-cache.ts";

const NO_CONNECTION: ConnectionState = { status: "connecting", attempt: 0, startedAt: 0 };
const NOOP_SUBSCRIBE = () => () => undefined;
const EMPTY_COMMANDS: readonly AgentCommandItem[] = [];
const EMPTY_SKILLS: readonly AgentSkillItem[] = [];
const EMPTY_SNAPSHOT = { catalog: undefined, checking: false };
const EMPTY_VIEW = {
  subscribe: NOOP_SUBSCRIBE,
  getSnapshot: () => EMPTY_SNAPSHOT,
  open: () => undefined,
  refresh: () => undefined,
};

/** Safe read of a single driver's declared capabilities; tolerates absent or partial test clients. */
export function useDriverCapabilities(
  client: CorralClient | undefined,
  kind: AgentKind | undefined,
): ChatDriverCapabilities | undefined {
  const drivers = useSyncExternalStore(
    client?.chatCapabilities?.subscribe ?? NOOP_SUBSCRIBE,
    () => client?.chatCapabilities?.getSnapshot().drivers,
    () => undefined,
  );
  if (kind === undefined || drivers === undefined) return undefined;
  return drivers.find((driver) => driver.kind === kind);
}

/**
 * Cold `chat.commandsCatalog` read gated on `composer.commands.v1`. Skips generic `acp`
 * (cold returns `unsupported`) and degrades silently to empty lists on older servers.
 */
export function useCommandsCatalog(
  client: CorralClient | undefined,
  input: CommandsCatalogInput,
  active: boolean,
  reloadKey?: number,
) {
  const connection = useSyncExternalStore(
    client?.connection.state.subscribe ?? NOOP_SUBSCRIBE,
    () => client?.connection.state.getSnapshot() ?? NO_CONNECTION,
    () => client?.connection.state.getSnapshot() ?? NO_CONNECTION,
  );
  const features = useServerFeatures(client);
  const supported = features?.includes(COMPOSER_COMMANDS) === true;

  const { taskId, projectId } = input.context;
  const { kind, profileId } = input.scope;
  const { expectedProfileRevision, acpAgentId } = input;

  const workspace = useSyncExternalStore(
    client?.tasks?.subscribe ?? NOOP_SUBSCRIBE,
    () => {
      if (!taskId || client?.tasks === undefined) return "";
      const task = client.tasks.getSnapshot().tasks.find((item) => item.id === taskId);
      return JSON.stringify([task?.workspacePath, task?.workspaceRevision]);
    },
    () => "",
  );
  const projectPath = useSyncExternalStore(
    client?.projects?.subscribe ?? NOOP_SUBSCRIBE,
    () => {
      if (!projectId || client?.projects === undefined) return "";
      return client.projects.getSnapshot().projects.find((project) => project.id === projectId)
        ?.path;
    },
    () => "",
  );
  const configKey = useSyncExternalStore(
    client?.config?.subscribe ?? NOOP_SUBSCRIBE,
    () => {
      if (client?.config === undefined) return "";
      const state = client.config.getSnapshot();
      const profile = state.profiles.find((item) => item.id === profileId);
      return JSON.stringify([state.config.agents[kind], profile?.revision, profile?.enabled]);
    },
    () => "",
  );

  const request = useMemo<CommandsCatalogInput>(
    () => ({
      scope: { kind, profileId },
      context: {
        ...(taskId === undefined ? {} : { taskId }),
        ...(projectId === undefined ? {} : { projectId }),
      },
      ...(expectedProfileRevision === undefined ? {} : { expectedProfileRevision }),
      ...(acpAgentId === undefined ? {} : { acpAgentId }),
    }),
    [kind, profileId, taskId, projectId, expectedProfileRevision, acpAgentId],
  );
  const key = JSON.stringify([request, workspace, projectPath, configKey]);
  const enabled =
    active &&
    supported &&
    kind !== "acp" &&
    client !== undefined &&
    connection.status === "connected" &&
    typeof client.connection.api.chat?.commandsCatalog === "function";

  const view = useMemo(
    () => (client === undefined ? EMPTY_VIEW : commandsCatalogView(client, connection, key)),
    [client, connection, key],
  );
  const snapshot = useSyncExternalStore(view.subscribe, view.getSnapshot);
  useLayoutEffect(() => (enabled ? view.open(request) : undefined), [enabled, view, request]);

  const lastReloadKeyRef = useRef(reloadKey);
  useEffect(() => {
    if (reloadKey === lastReloadKeyRef.current) return;
    lastReloadKeyRef.current = reloadKey;
    if (enabled) view.refresh(request);
  }, [enabled, reloadKey, request, view]);

  const catalog = enabled ? snapshot.catalog : undefined;
  return {
    catalog,
    commands: catalog?.commands ?? EMPTY_COMMANDS,
    skills: catalog?.skills ?? EMPTY_SKILLS,
    loading: enabled && catalog === undefined,
    refreshing: enabled && snapshot.checking,
    refresh: () => view.refresh(request),
  };
}
