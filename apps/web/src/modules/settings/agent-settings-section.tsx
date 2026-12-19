import type { CorralClient } from "@corral/client/corral-client";
import { describeError } from "@corral/client/rpc-errors";
import {
  BUILTIN_AGENT_KINDS,
  taskSettingsFor,
  type AgentAvailability,
  type ConfigPatch,
  type LaunchProfile,
  type ProfileInput,
} from "@corral/protocol/config";
import type { ChatModel } from "@corral/protocol/chat";
import type { ModelContext, ModelPolicy, ModelScope } from "@corral/protocol/models";
import {
  matchesModel,
  modelKey,
  modelVisible,
  orderModels,
  setModelFavorite,
  setModelMode,
  setModelsVisible,
} from "@corral/protocol/models";
import type { AgentKind } from "@corral/protocol/rpc";
import { useMemo, useState, useSyncExternalStore } from "react";
import { Button, FormError, IconButton } from "../../common/ui/index.ts";
import { useCorralClient } from "../connection/index.ts";
import { useConfig } from "../keymap/index.ts";
// launch-choice is a leaf that imports no settings, so this avoids a settings/index cycle.
// oxlint-disable-next-line import/no-restricted-imports -- avoids a settings/index cycle
import { configuredDefaultRow } from "../sessions/launch-choice.ts";
import {
  useModelCatalog,
  useModelPreferences,
  useModelTargetOrder,
  orderByTargetOrder,
} from "./model-catalog.ts";
import { SettingsSection } from "./settings-primitives.tsx";
import type { SettingsSectionId } from "./settings-sections.ts";
import {
  AddProfileDialog,
  AgentModels,
  AgentSettingsView,
  type AgentTarget,
  type MissingFavorite,
  type MissingRule,
  type ModelRow,
  type ProfileDraft,
  type VariableDraft,
} from "./agent-settings-view.tsx";

const AGENT_NAMES = {
  claude: "Claude",
  codex: "Codex",
  pi: "Pi",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  acp: "ACP",
} satisfies Record<AgentKind, string>;

interface ConfigQueue {
  chain: Promise<unknown>;
  revision?: string | undefined;
}
const configQueues = new WeakMap<CorralClient, ConfigQueue>();

function updateConfig(client: CorralClient, patch: ConfigPatch): Promise<void> {
  let queue = configQueues.get(client);
  if (queue === undefined) {
    queue = { chain: Promise.resolve() };
    configQueues.set(client, queue);
  }
  const current = queue;
  const run = current.chain
    .catch(() => undefined)
    .then(async () => {
      const expectedRevision = current.revision ?? client.config.getSnapshot().revision;
      try {
        const next = await client.connection.api.config.update({ expectedRevision, patch });
        current.revision = next.revision;
      } catch (error) {
        current.revision = undefined;
        throw error;
      }
    });
  current.chain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function envInput(variables: readonly VariableDraft[]): ProfileInput["env"] {
  return variables.map((variable) =>
    variable.source === "Server variable"
      ? { targetName: variable.target.trim(), fromEnv: variable.reference.trim() }
      : { targetName: variable.target.trim(), secretRef: variable.reference.trim() },
  );
}

function profileInput(profile: LaunchProfile, patch: Partial<ProfileInput> = {}): ProfileInput {
  return {
    name: profile.name,
    agent: profile.agent,
    model: profile.model,
    provider: profile.provider,
    env: profile.env.map((entry) =>
      "fromEnv" in entry
        ? { targetName: entry.targetName, fromEnv: entry.fromEnv }
        : { targetName: entry.targetName, secretRef: entry.secretRef },
    ),
    command: profile.command ?? null,
    args: profile.args ?? [],
    enabled: profile.enabled !== false,
    ...patch,
  };
}

function profileVariables(profile: LaunchProfile): VariableDraft[] {
  return profile.env.map((entry, index) => ({
    key: `${profile.id}:${index}:${entry.targetName}`,
    target: entry.targetName,
    source: "fromEnv" in entry ? "Server variable" : "Stored secret",
    reference: "fromEnv" in entry ? entry.fromEnv : entry.secretRef,
  }));
}

function availabilityFor(
  availability: readonly AgentAvailability[],
  kind: AgentKind,
): { found?: boolean; chatDriver?: boolean; version?: string } {
  const entry = availability.find(
    (candidate) => candidate.kind === kind && candidate.acpAgentId === undefined,
  );
  return entry === undefined
    ? {}
    : {
        found: entry.found,
        chatDriver: entry.chatDriver,
        ...(entry.version === undefined ? {} : { version: entry.version }),
      };
}

function problemsFor(
  problems: readonly { path: string; message: string }[],
  paths: readonly string[],
) {
  return problems
    .filter((problem) =>
      paths.some((path) => problem.path === path || problem.path.startsWith(`${path}.`)),
    )
    .map((problem) => problem.message);
}

function uniqueProfileId(name: string, kind: AgentKind, existing: ReadonlySet<string>): string {
  let base = name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (base === "" || !/^[a-z0-9]/.test(base)) base = `${kind}-profile`;
  base = base.slice(0, 52).replace(/-+$/g, "") || `${kind}-profile`;
  let id = base;
  let suffix = 2;
  while (existing.has(id)) id = `${base}-${suffix++}`;
  return id;
}

function moveOrder<T>(
  configured: readonly T[],
  displayed: readonly T[],
  value: T,
  direction: -1 | 1,
  key: (item: T) => string,
): T[] {
  const index = displayed.findIndex((item) => key(item) === key(value));
  const neighbor = displayed[index + direction];
  if (index < 0 || neighbor === undefined) return [...configured];
  const next = [...configured];
  const keys = new Set(next.map(key));
  for (const item of displayed) {
    if (!keys.has(key(item))) {
      next.push(item);
      keys.add(key(item));
    }
  }
  const from = next.findIndex((item) => key(item) === key(value));
  const to = next.findIndex((item) => key(item) === key(neighbor));
  if (from < 0 || to < 0) return [...configured];
  [next[from], next[to]] = [next[to]!, next[from]!];
  return next;
}

function uniqueProviders(models: readonly ChatModel[]): (string | null)[] {
  return [...new Set(models.map((model) => model.provider))];
}

export function AgentSettingsSection({
  current,
  context,
}: {
  current: SettingsSectionId;
  context: ModelContext;
}) {
  const client = useCorralClient();
  const configState = useConfig();
  const targetOrder = useModelTargetOrder();
  const [selectedKey, setSelectedKey] = useState<string>();
  const [adding, setAdding] = useState(false);
  const [orderError, setOrderError] = useState<string>();
  const active = current === "providers";

  const targets = useMemo(() => {
    const builtins = BUILTIN_AGENT_KINDS.map((kind): AgentTarget => {
      const setting = configState.config.agents[kind];
      return {
        key: `native:${kind}`,
        kind,
        name: AGENT_NAMES[kind],
        displayName: "",
        command: setting.command.source === "global" ? setting.command.value : "",
        commandSource: setting.command.source === "global" ? "global" : "default",
        enabled: setting.enabled.value,
        isProfile: false,
        availability: availabilityFor(configState.agents, kind),
        problems: problemsFor(configState.problems, [`agents`, `agents.${kind}`]),
      };
    });
    const profiles = configState.profiles.map((profile): AgentTarget => ({
      key: `profile:${profile.id}`,
      kind: profile.agent,
      name: profile.name,
      displayName: profile.name,
      command: profile.command ?? "",
      enabled: profile.enabled !== false,
      isProfile: true,
      variables: profileVariables(profile),
      availability: availabilityFor(configState.agents, profile.agent),
      problems: problemsFor(configState.problems, [`profiles`, `profiles.${profile.id}`]),
    }));
    return orderByTargetOrder([...builtins, ...profiles], targetOrder.order, (target) => ({
      kind: target.kind,
      profileId: target.key.startsWith("profile:") ? target.key.slice("profile:".length) : null,
    }));
  }, [configState, targetOrder.order]);

  const target = targets.find((entry) => entry.key === selectedKey) ?? targets[0]!;
  const profileId = target.key.startsWith("profile:") ? target.key.slice("profile:".length) : null;
  const profile =
    profileId === null ? undefined : configState.profiles.find((p) => p.id === profileId);
  const scope: ModelScope = { kind: target.kind, profileId };
  const expectedProfileRevision = profile?.revision;
  const preferences = useModelPreferences(scope);
  const catalogHook = useModelCatalog(
    {
      scope,
      context,
      ...(expectedProfileRevision === undefined ? {} : { expectedProfileRevision }),
    },
    active && target.enabled,
  );

  const projects = useSyncExternalStore(
    client.projects.subscribe,
    client.projects.getSnapshot,
  ).projects;
  const task = useSyncExternalStore(client.tasks.subscribe, () =>
    context.taskId
      ? client.tasks.getSnapshot().tasks.find((entry) => entry.id === context.taskId)
      : undefined,
  );
  const projectPath =
    projects.find((project) => project.id === (context.projectId ?? task?.projectId))?.path ?? "";
  const configuredDefault =
    catalogHook.catalog === undefined
      ? undefined
      : configuredDefaultRow(
          scope,
          taskSettingsFor(configState.config, projectPath),
          configState.profiles,
          configState.config.agents,
          catalogHook.catalog.models,
        );

  const policy = preferences.policy;
  const catalogModels = useMemo(() => catalogHook.catalog?.models ?? [], [catalogHook.catalog]);
  const rows: ModelRow[] = useMemo(() => {
    const favoriteKeys = new Set(policy.favorites.map(modelKey));
    const defaultKey = configuredDefault === undefined ? undefined : modelKey(configuredDefault);
    return orderModels(policy, catalogModels).map((model) => {
      const key = modelKey(model);
      return {
        id: model.id,
        name: model.name,
        provider: model.provider,
        providerName: model.providerName,
        favorite: favoriteKeys.has(key),
        enabled: modelVisible(policy, model),
        configuredDefault: defaultKey !== undefined && defaultKey === key,
      };
    });
  }, [policy, catalogModels, configuredDefault]);
  const providers = useMemo(
    () => uniqueProviders(orderModels({ ...policy, favorites: [] }, catalogModels)),
    [policy, catalogModels],
  );
  const ready =
    target.enabled &&
    preferences.loaded &&
    catalogHook.catalog !== undefined &&
    catalogHook.catalog.status !== "error" &&
    catalogHook.catalog.status !== "stale" &&
    catalogHook.catalog.status !== "unsupported";
  const catalogFailed =
    target.enabled &&
    (catalogHook.catalog?.status === "error" ||
      catalogHook.catalog?.status === "stale" ||
      catalogHook.catalog?.status === "unsupported");
  const catalogStatus = !target.enabled
    ? undefined
    : catalogHook.disconnected
      ? "Disconnected. Reconnect to load models."
      : catalogHook.catalog?.status === "partial"
        ? (catalogHook.catalog.message ?? undefined)
        : catalogFailed
          ? (catalogHook.catalog?.message ?? "Could not load models.")
          : undefined;
  const { missingRules, missingFavorites } = useMemo(() => {
    if (catalogHook.catalog?.status !== "ready") {
      return { missingRules: [] as MissingRule[], missingFavorites: [] as MissingFavorite[] };
    }
    const modelKeys = new Set(catalogModels.map(modelKey));
    const rules: MissingRule[] = (["allow", "deny"] as const).flatMap((action) =>
      [...new Map(policy[action].map((rule) => [JSON.stringify(rule), rule])).values()]
        .filter(
          (rule) =>
            !catalogModels.some((model) =>
              matchesModel(rule, { provider: model.provider, id: model.id }),
            ),
        )
        .map((rule) => ({ action, rule })),
    );
    const favs: MissingFavorite[] = policy.favorites
      .filter((favorite) => !modelKeys.has(modelKey(favorite)))
      .map((favorite) => ({ provider: favorite.provider, id: favorite.id }));
    return { missingRules: rules, missingFavorites: favs };
  }, [catalogHook.catalog?.status, catalogModels, policy]);

  const mutate = (update: (current: ModelPolicy) => ModelPolicy) => {
    void preferences.mutate(update);
  };
  const moveProvider = (provider: string | null, direction: -1 | 1) => {
    if (provider === null) return;
    mutate((current) => {
      const displayed = uniqueProviders(
        orderModels({ ...current, favorites: [] }, catalogModels),
      ).filter((entry): entry is string => entry !== null);
      return {
        ...current,
        providerOrder: moveOrder(
          current.providerOrder,
          displayed,
          provider,
          direction,
          (entry) => entry,
        ),
      };
    });
  };
  const moveModel = (row: ModelRow, direction: -1 | 1) => {
    mutate((current) => {
      const displayed = orderModels({ ...current, favorites: [] }, catalogModels)
        .filter((model) => model.provider === row.provider)
        .map((model) => ({ provider: model.provider, id: model.id }));
      const value = { provider: row.provider, id: row.id };
      return {
        ...current,
        modelOrder: moveOrder(current.modelOrder, displayed, value, direction, modelKey),
      };
    });
  };
  const moveFavorite = (row: ModelRow, direction: -1 | 1) => {
    mutate((current) => {
      const displayed = orderModels(current, catalogModels)
        .filter((model) => current.favorites.some((entry) => modelKey(entry) === modelKey(model)))
        .map((model) => ({ provider: model.provider, id: model.id }));
      const value = { provider: row.provider, id: row.id };
      return {
        ...current,
        favorites: moveOrder(current.favorites, displayed, value, direction, modelKey),
      };
    });
  };

  const saveTarget = async (edited: AgentTarget, draft: ProfileDraft) => {
    if (edited.isProfile) {
      const currentProfile = edited.key.startsWith("profile:")
        ? configState.profiles.find((entry) => entry.id === edited.key.slice("profile:".length))
        : undefined;
      if (currentProfile === undefined) throw new Error("This profile is no longer available.");
      await updateConfig(client, {
        profiles: {
          [currentProfile.id]: profileInput(currentProfile, {
            name: draft.displayName.trim(),
            command: draft.command.trim() === "" ? null : draft.command.trim(),
            env: envInput(draft.variables ?? []),
          }),
        },
      });
      return;
    }
    await updateConfig(client, {
      agents: {
        [edited.kind]: {
          command: draft.command.trim() === "" ? null : draft.command.trim(),
        },
      },
    });
  };

  const toggleEnabled = async (edited: AgentTarget, enabled: boolean) => {
    if (edited.isProfile) {
      const currentProfile = edited.key.startsWith("profile:")
        ? configState.profiles.find((entry) => entry.id === edited.key.slice("profile:".length))
        : undefined;
      if (currentProfile === undefined) throw new Error("This profile is no longer available.");
      await updateConfig(client, {
        profiles: {
          [currentProfile.id]: profileInput(currentProfile, { enabled }),
        },
      });
      return;
    }
    await updateConfig(client, {
      agents: { [edited.kind]: { enabled } },
    });
  };

  const addProfile = async (kind: AgentKind, draft: ProfileDraft) => {
    const existing = new Set(configState.profiles.map((entry) => entry.id));
    const id = uniqueProfileId(draft.displayName, kind, existing);
    await updateConfig(client, {
      profiles: {
        [id]: {
          name: draft.displayName.trim(),
          agent: kind,
          env: envInput(draft.variables ?? []),
          command: draft.command.trim() === "" ? null : draft.command.trim(),
          enabled: true,
        },
      },
    });
    setSelectedKey(`profile:${id}`);
  };

  const agentsForDialog = targets.filter((entry) => !entry.isProfile);
  return (
    <SettingsSection
      id="providers"
      current={current}
      action={
        <IconButton icon="add" size="icon-xs" label="Add profile" onClick={() => setAdding(true)} />
      }
    >
      {adding && (
        <AddProfileDialog
          agents={agentsForDialog}
          initialKind={target.kind === "acp" ? "claude" : target.kind}
          onClose={() => setAdding(false)}
          onAdd={async (kind, draft) => {
            try {
              await addProfile(kind, draft);
            } catch (error) {
              throw new Error(describeError(error), { cause: error });
            }
          }}
        />
      )}
      {orderError !== undefined && (
        <div className="flex items-center gap-2" role="alert">
          <FormError>{orderError}</FormError>
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              setOrderError(undefined);
              client.modelTargetOrder.refresh();
            }}
          >
            Retry
          </Button>
        </div>
      )}
      <AgentSettingsView
        targets={targets}
        target={target}
        onSelect={setSelectedKey}
        onReorder={(from, to) => {
          const reordered = targets.slice();
          const [moved] = reordered.splice(from, 1);
          if (moved === undefined) return;
          reordered.splice(to, 0, moved);
          const order: ModelScope[] = reordered.map((entry) => ({
            kind: entry.kind,
            profileId: entry.key.startsWith("profile:") ? entry.key.slice("profile:".length) : null,
          }));
          setOrderError(undefined);
          void client.modelTargetOrder.save(order).catch((error: unknown) => {
            setOrderError(describeError(error));
          });
        }}
        onToggleEnabled={async (edited, enabled) => {
          try {
            await toggleEnabled(edited, enabled);
          } catch (error) {
            throw new Error(describeError(error), { cause: error });
          }
        }}
        onSave={async (edited, draft) => {
          try {
            await saveTarget(edited, draft);
          } catch (error) {
            throw new Error(describeError(error), { cause: error });
          }
        }}
      >
        <AgentModels
          targetDisabled={!target.enabled}
          disconnected={catalogHook.disconnected}
          rows={rows}
          providers={providers}
          policy={policy}
          mode={policy.mode}
          ready={ready}
          checking={catalogHook.refreshing}
          catalogLoading={
            active &&
            target.enabled &&
            !catalogHook.disconnected &&
            catalogHook.catalog === undefined
          }
          catalogFailed={catalogFailed}
          catalogStatus={catalogStatus}
          preferencesLoading={
            target.enabled &&
            !catalogHook.disconnected &&
            !preferences.loaded &&
            !preferences.failure
          }
          preferencesFailure={preferences.failure !== undefined}
          preferencesRetry={preferences.retry}
          mutationError={preferences.error}
          missingRules={missingRules}
          missingFavorites={missingFavorites}
          onMode={(mode) => mutate((current) => setModelMode(current, mode, catalogModels))}
          onEnabled={(selectedRows, enabled) =>
            mutate((current) =>
              setModelsVisible(
                current,
                selectedRows.map((row) => ({ provider: row.provider, id: row.id })),
                enabled,
              ),
            )
          }
          onStar={(row) =>
            mutate((current) =>
              setModelFavorite(current, { provider: row.provider, id: row.id }, !row.favorite),
            )
          }
          onMoveFavorite={moveFavorite}
          onMoveModel={moveModel}
          onMoveProvider={moveProvider}
          onUnblockProvider={(provider) =>
            mutate((current) => ({
              ...current,
              deny: current.deny.filter(
                (rule) => !(rule.type === "provider" && rule.provider === provider),
              ),
            }))
          }
          onRemoveRule={(action, rule) =>
            mutate((current) => ({
              ...current,
              [action]: current[action].filter(
                (entry) => JSON.stringify(entry) !== JSON.stringify(rule),
              ),
            }))
          }
          onUnstarMissing={(favorite) =>
            mutate((current) => ({
              ...current,
              favorites: current.favorites.filter(
                (entry) => modelKey(entry) !== modelKey(favorite),
              ),
            }))
          }
          onRefresh={catalogHook.refresh}
        />
      </AgentSettingsView>
    </SettingsSection>
  );
}
