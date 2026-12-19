import type { ChatStore } from "@corral/client/chat-store";
import { describeError } from "@corral/client/rpc-errors";
import type {
  ChatModel,
  ChatModelRef,
  ChatRememberedChoice,
  ChatSwitchTarget,
  ChatVariantChoice,
} from "@corral/protocol/chat";
import { CHAT_MODEL_UNCONFIRMED } from "@corral/protocol/chat";
import {
  modelKey,
  modelVisible,
  orderModels,
  setModelFavorite,
  type ModelContext,
  type ModelPolicy,
} from "@corral/protocol/models";
import type { AcpAgentDefinition, AgentSettings, LaunchProfile } from "@corral/protocol/config";
import type { AgentKind, LaunchSnapshot } from "@corral/protocol/rpc";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import { useCorralClient } from "../connection/index.ts";
import { ModelPicker, type ModelPickerHandle, type PickerModel } from "../../common/ui/index.ts";
import {
  orderByTargetOrder,
  policyForPreferences,
  useModelCatalogs,
  useModelPreferencesStore,
  useModelTargetOrder,
  type ModelCatalogState,
  type ModelCatalogTarget,
} from "../settings/index.ts";
import {
  CHAT_SUPPORT_CHECK_FAILED,
  CHAT_SUPPORT_CHECK_PENDING,
  CONFIGURED_DEFAULT,
  FAVORITES_KEY,
  favoriteKeySet,
  hasVisibleFavorite,
  isFavorite,
  launchKey,
  launchName,
  launchOptions,
  launchPickerInstances,
  launchScope,
  modelDisplayName,
  pickerModelKey,
  pickerTargets,
  railInstances,
  type LaunchSelection,
  type PickerTarget,
} from "../sessions/index.ts";
import {
  DEFAULT_LEVEL_KEY,
  levelPickerKeys,
  thinkingLevelLabel,
  variantChoiceKey,
  variantChoiceLabel,
  variantChoiceOf,
  variantPickerKeys,
} from "../../common/chat-variants.ts";
import { chatModelKey } from "./chat-choices.ts";

/** A staged provider/profile switch waiting for the user's next message in the composer. */
export interface StagedProviderSwitch {
  readonly key: string;
  readonly label: string;
  readonly target: ChatSwitchTarget;
}

/** The center-column choice for an instance whose catalog cannot enumerate a model. */
const NATIVE_CHOICE_KEY = "\u0000native";

/** A staged target restored from server state, with configured names when the caller has them. */
export function stagedSwitchOf(
  target: ChatSwitchTarget,
  options: {
    profiles?: readonly LaunchProfile[] | undefined;
    acpAgents?: Readonly<Record<string, { label: string }>> | undefined;
    models?: readonly { provider: string | null; id: string; name: string }[] | undefined;
  } = {},
): StagedProviderSwitch {
  const key =
    target.profileId !== null
      ? `profile:${target.profileId}:${target.profileRevision ?? ""}`
      : target.acpAgentId != null
        ? `acp:${target.acpAgentId}`
        : `native:${target.kind}`;
  const profile =
    target.profileId === null
      ? undefined
      : options.profiles?.find((candidate) => candidate.id === target.profileId);
  const acpLabel =
    target.acpAgentId == null ? undefined : options.acpAgents?.[target.acpAgentId]?.label;
  const modelName =
    target.model === null
      ? undefined
      : (() => {
          const match = options.models?.find(
            (candidate) =>
              candidate.provider === target.model?.provider && candidate.id === target.model?.id,
          );
          return match === undefined ? undefined : modelDisplayName(match);
        })();
  return {
    key,
    label:
      profile?.name ??
      acpLabel ??
      modelName ??
      target.model?.id ??
      target.acpAgentId ??
      target.kind,
    target,
  };
}

export interface ChatChoiceDialogProps {
  store: ChatStore;
  kind: "model" | "reasoning";
  agent: AgentKind;
  launch: LaunchSnapshot | null | undefined;
  profiles: readonly LaunchProfile[];
  agents: AgentSettings;
  /** The configured local ACP agents this chat may switch to, by id. */
  acpAgents?: Readonly<Record<string, AcpAgentDefinition>> | undefined;
  /** The workspace this chat's catalog is discovered in. */
  context?: ModelContext | undefined;
  /** Agent kinds that have a structured chat driver in this server build. */
  chatDriverKinds?: readonly AgentKind[] | undefined;
  /** Staged provider switch currently pending in the composer, if any. */
  stagedSwitch?: StagedProviderSwitch | null | undefined;
  /** Stages (or clears, with `null`) a provider switch for the next message. */
  onStageSwitch?: ((staged: StagedProviderSwitch | null) => Promise<void> | void) | undefined;
  /** Whether the running driver supports changing reasoning. */
  levelsSupported: boolean;
  /** Whether the control is OpenCode's named variant instead of a thinking level. */
  variantsSupported?: boolean | undefined;
  modelSwitchSupported?: boolean | undefined;
  /** No driver record yet, so support is unknown rather than absent. */
  chatCapabilitiesUnknown?: boolean | undefined;
  /** The latest capabilities question failed; Retry asks again without changing the chat. */
  chatCapabilitiesFailed?: boolean | undefined;
  onRetryChatCapabilities?: (() => void) | undefined;
  anchor: RefObject<HTMLElement | null>;
  onSetModel: (
    model: ChatModelRef,
    level?: string,
    variant?: ChatVariantChoice,
    expectedMemory?: ChatRememberedChoice,
  ) => Promise<void>;
  onSetReasoning: (level: string) => Promise<void>;
  onRefreshModels?: (() => Promise<void>) | undefined;
  onClose: () => void;
}

const EMPTY_ACP: Readonly<Record<string, AcpAgentDefinition>> = {};
const EMPTY_CONTEXT: ModelContext = {};

function menuForTarget(
  catalogState: ModelCatalogState | undefined,
  policy: ModelPolicy,
  loaded: boolean,
  failure: unknown,
  disconnected: boolean,
  retryPreferences: () => void,
) {
  const catalog = catalogState?.catalog;
  const all = catalog?.models ?? [];
  const favorite = (model: { provider: string | null; id: string }) => isFavorite(policy, model);
  const models = loaded
    ? orderModels(
        policy,
        all.filter((model) => modelVisible(policy, model)),
      )
    : [];
  const unavailable = failure
    ? "Could not load model preferences."
    : disconnected
      ? "Disconnected. Reconnect to load models."
      : undefined;
  const status = catalog?.status;
  const partial = status === "partial";
  const hasInventory = all.length > 0;
  const refreshable = !unavailable && hasInventory && (status === "ready" || status === "partial");
  const catalogRetry =
    !disconnected && (status === "error" || status === "stale" || (partial && !hasInventory))
      ? () => catalogState?.refresh()
      : undefined;
  return {
    all,
    models,
    favorite,
    catalog,
    catalogReady: catalog !== undefined && status !== "error" && status !== "stale",
    catalogUsable: status === "ready" || status === "partial",
    pickerLoading: !unavailable && (!loaded || Boolean(catalogState?.loading)),
    partial: !unavailable && partial && !hasInventory,
    refreshInventory: refreshable ? () => catalogState?.refresh() : undefined,
    refreshHint: partial ? (catalog?.message ?? undefined) : undefined,
    pickerStatus:
      unavailable ??
      (status === "error" ||
      status === "unsupported" ||
      status === "stale" ||
      (partial && !hasInventory)
        ? (catalog?.message ?? undefined)
        : undefined),
    pickerRetry: failure ? retryPreferences : catalogRetry,
    refreshing: catalogState?.refreshing ?? false,
    disconnected,
  };
}

/**
 * Changes the model and reasoning level of the running chat, or stages a switch to another
 * structured-chat provider/profile for the next message. Rail clicks only browse catalogs;
 * activating a row commits or stages the choice.
 */
export function ChatChoiceDialog({
  store,
  kind,
  agent,
  launch,
  profiles,
  agents,
  acpAgents = EMPTY_ACP,
  context = EMPTY_CONTEXT,
  chatDriverKinds,
  stagedSwitch = null,
  onStageSwitch,
  levelsSupported,
  variantsSupported = false,
  modelSwitchSupported = true,
  chatCapabilitiesUnknown = false,
  chatCapabilitiesFailed = false,
  onRetryChatCapabilities,
  anchor,
  onSetModel,
  onSetReasoning,
  onRefreshModels,
  onClose,
}: ChatChoiceDialogProps) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const state = snapshot.state;
  const serverStaged =
    state.stagedSwitch == null
      ? null
      : stagedSwitchOf(state.stagedSwitch, { profiles, acpAgents, models: state.models });
  // The prop is the local optimistic copy and outranks a durable target from an earlier stage
  // call; the workspace clears it when its own stage call settles, so the server value wins then.
  const effectiveStaged = stagedSwitch ?? serverStaged ?? null;
  const current = useMemo<LaunchSelection>(
    () => ({
      kind: agent,
      model: launch?.model ?? "",
      profile: launch?.profile
        ? { ...launch.profile, model: launch.model, provider: launch.provider }
        : null,
      acpAgent:
        launch?.acpAgentId == null
          ? null
          : {
              id: launch.acpAgentId,
              label: acpAgents[launch.acpAgentId]?.label ?? launch.acpAgentId,
            },
    }),
    [agent, launch, acpAgents],
  );
  const currentKey = launchKey(current);
  const client = useCorralClient();
  const connection = useSyncExternalStore(
    client.connection.state.subscribe,
    client.connection.state.getSnapshot,
  );
  const preferenceStore = useModelPreferencesStore();
  const targetOrder = useModelTargetOrder();
  const [failure, setFailure] = useState<{ message: string; disconnected: boolean }>();
  const [failureAt, setFailureAt] = useState<"model" | "level">("model");
  // The option the user just activated, so pending and refusal feedback stays at that row.
  const [pendingOption, setPendingOption] = useState<string>();
  const [busy, setBusy] = useState(false);
  const driverSet = useMemo(
    () => (chatDriverKinds === undefined ? undefined : new Set(chatDriverKinds)),
    [chatDriverKinds],
  );
  const options = useMemo(() => {
    const filtered = launchOptions(profiles, agents, acpAgents).filter(
      (option) => driverSet === undefined || option.kind === agent || driverSet.has(option.kind),
    );
    // A profile this build no longer lists still names the running chat's own agent.
    if (!filtered.some((option) => launchKey(option) === currentKey)) filtered.unshift(current);
    return orderByTargetOrder(filtered, targetOrder.order, (option) => launchScope(option));
  }, [profiles, agents, acpAgents, driverSet, agent, currentKey, current, targetOrder.order]);
  const pickerInstances = useMemo(() => launchPickerInstances(options), [options]);
  const targets = useMemo(
    () => pickerTargets(options, pickerInstances),
    [options, pickerInstances],
  );
  const railItems = useMemo(() => railInstances(targets), [targets]);
  const preferenceTargets = useMemo(
    () => targets.filter((target) => target.option.kind !== "acp"),
    [targets],
  );
  const currentTarget = targets.find((target) => target.key === currentKey) ?? targets[0]!;
  const committedKey = effectiveStaged?.key ?? currentKey;
  const committedTarget = targets.find((target) => target.key === committedKey) ?? currentTarget;
  const [browsedKey, setBrowsedKey] = useState(() => {
    // When a provider switch is already staged, open directly on the staged target so the user
    // sees what the next turn will actually use.
    if (effectiveStaged !== null) return committedKey;
    const snapshotPrefs = client.modelPreferences.getSnapshot();
    const edits = client.modelPreferences.edits?.getSnapshot() ?? new Map();
    if (!snapshotPrefs.loaded) return currentKey;
    const anyFavorite = targets.some(
      (target) =>
        target.option.kind !== "acp" &&
        hasVisibleFavorite(policyForPreferences(snapshotPrefs, edits, target.scope)),
    );
    return anyFavorite ? FAVORITES_KEY : currentKey;
  });
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState<string | null>(null);
  const interacted = useRef(false);
  const initialResolved = useRef(false);
  const initialFavoritesChecked = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [preview, setPreview] = useState<{
    key: string;
    scopeKey: string;
    memory: ChatRememberedChoice;
  } | null>(null);
  const previewSequence = useRef(0);
  const picker = useRef<ModelPickerHandle>(null);
  const closePicker = () => {
    if (picker.current) picker.current.close();
    else onClose();
  };

  const favoritesTab = browsedKey === FAVORITES_KEY;
  const searching = query.trim() !== "";
  const combined = favoritesTab || searching;
  const focusedCommitted = combined || browsedKey === committedKey;
  const tabTarget = targets.find((target) => target.key === browsedKey) ?? committedTarget;
  const browsingRunning = tabTarget.key === currentKey;
  const committedRunning = committedTarget.key === currentKey;
  const prefsLoaded = preferenceStore.state.loaded;
  const prefsFailure = preferenceStore.failure;
  const policies = useMemo(() => {
    const map = new Map<string, ModelPolicy>();
    for (const target of targets) {
      map.set(
        target.scopeKey,
        policyForPreferences(preferenceStore.state, preferenceStore.edits, target.scope),
      );
    }
    return map;
  }, [targets, preferenceStore.state, preferenceStore.edits]);
  const policyFor = (target: PickerTarget): ModelPolicy =>
    policies.get(target.scopeKey) ??
    policyForPreferences(preferenceStore.state, preferenceStore.edits, target.scope);
  const favoriteTargetKeys = useMemo(() => {
    if (!preferenceStore.state.loaded) return [];
    return preferenceTargets
      .filter((target) =>
        hasVisibleFavorite(
          policyForPreferences(preferenceStore.state, preferenceStore.edits, target.scope),
        ),
      )
      .map((target) => target.scopeKey);
  }, [preferenceTargets, preferenceStore.state, preferenceStore.edits]);
  const activeScopeKeys = useMemo(() => {
    const active = new Set<string>();
    active.add(currentTarget.scopeKey);
    active.add(committedTarget.scopeKey);
    if (!combined) active.add(tabTarget.scopeKey);
    if (favoritesTab) for (const scopeKey of favoriteTargetKeys) active.add(scopeKey);
    if (searching) for (const target of preferenceTargets) active.add(target.scopeKey);
    return active;
  }, [
    currentTarget,
    committedTarget,
    tabTarget,
    combined,
    favoritesTab,
    favoriteTargetKeys,
    searching,
    preferenceTargets,
  ]);
  const catalogTargets: ModelCatalogTarget[] = useMemo(() => {
    const seen = new Set<string>();
    const list: ModelCatalogTarget[] = [];
    for (const target of targets) {
      if (seen.has(target.catalogKey)) continue;
      seen.add(target.catalogKey);
      list.push({
        key: target.catalogKey,
        scope: target.scope,
        ...(target.option.acpAgent ? { acpAgentId: target.option.acpAgent.id } : {}),
        expectedProfileRevision: target.option.profile?.revision,
        active: activeScopeKeys.has(target.scopeKey),
        ...(target.key === currentKey && (state.models.length > 0 || state.modelsStatus !== "ready")
          ? {
              known: {
                scope: target.scope,
                context,
                profileRevision: current.profile?.revision,
                ...(target.option.acpAgent ? { acpAgentId: target.option.acpAgent.id } : {}),
                models: state.models,
              },
            }
          : {}),
      });
    }
    return list;
  }, [
    targets,
    activeScopeKeys,
    currentKey,
    context,
    current.profile?.revision,
    state.models,
    state.modelsStatus,
  ]);
  const catalogs = useModelCatalogs(catalogTargets, context);
  const disconnected = useMemo(
    () => catalogTargets.some((target) => catalogs.get(target.key)?.disconnected),
    [catalogTargets, catalogs],
  );
  // Precompute each target's filtered/ordered menu once per catalog or preference change so typing
  // in the search field never re-runs orderModels or modelVisible.
  const menus = useMemo(() => {
    const map = new Map<string, ReturnType<typeof menuForTarget>>();
    for (const target of targets) {
      const targetPolicy =
        policies.get(target.scopeKey) ??
        policyForPreferences(preferenceStore.state, preferenceStore.edits, target.scope);
      map.set(
        target.key,
        menuForTarget(
          catalogs.get(target.catalogKey),
          targetPolicy,
          prefsLoaded,
          prefsFailure,
          disconnected,
          preferenceStore.retry,
        ),
      );
    }
    return map;
  }, [
    targets,
    policies,
    preferenceStore.state,
    preferenceStore.edits,
    catalogs,
    prefsLoaded,
    prefsFailure,
    disconnected,
    preferenceStore.retry,
  ]);
  const menuFor = useCallback(
    (target: PickerTarget | undefined) => {
      const actual = target ?? currentTarget;
      return menus.get(actual.key)!;
    },
    [menus, currentTarget],
  );
  const supportsVariantsForTarget = useCallback(
    (target: PickerTarget) =>
      target.key === currentKey ? variantsSupported : target.option.kind === "opencode",
    [currentKey, variantsSupported],
  );
  const supportsLevelsForTarget = useCallback(
    (target: PickerTarget) =>
      target.key === currentKey ? levelsSupported : target.option.kind !== "codex",
    [currentKey, levelsSupported],
  );
  const choiceOfFor = useCallback(
    (
      target: PickerTarget,
      model:
        | { reasoningLevels?: string[] | undefined; variants?: string[] | undefined }
        | undefined,
    ) => {
      if (supportsVariantsForTarget(target)) return variantPickerKeys(model?.variants);
      if (!supportsLevelsForTarget(target)) return [];
      // Only staged (non-running) targets can clear reasoning to Default; running driver RPC accepts reported levels only.
      return target.key === currentKey
        ? (model?.reasoningLevels ?? [])
        : levelPickerKeys(model?.reasoningLevels);
    },
    [supportsVariantsForTarget, supportsLevelsForTarget, currentKey],
  );
  const blockedForTarget = useCallback(
    (target: PickerTarget) =>
      connection.status !== "connected" ||
      (driverSet !== undefined && !driverSet.has(target.option.kind)),
    [connection.status, driverSet],
  );

  const menu = menuFor(tabTarget);
  const committedMenu = menuFor(committedTarget);
  const browserHasDriver = driverSet === undefined || driverSet.has(tabTarget.option.kind);
  const committedVariants = supportsVariantsForTarget(committedTarget);
  const committedLevelsSupported = supportsLevelsForTarget(committedTarget);
  const catalogReady = committedMenu.catalogReady;
  const writeBlocked = blockedForTarget(committedTarget);
  const tabMenu = menu;

  const selection = state.selection ?? null;
  const stagedModel = effectiveStaged?.target.model ?? null;
  const stagedLevel = effectiveStaged?.target.level ?? null;
  const stagedVariant = effectiveStaged?.target.variant;
  const committedModel = effectiveStaged !== null ? stagedModel : (selection?.model ?? state.model);
  const reported = committedModel ? chatModelKey(committedModel) : undefined;
  const sameModel =
    selection?.model != null &&
    state.model !== null &&
    chatModelKey(selection.model) === chatModelKey(state.model);
  const committedEntry =
    reported === undefined
      ? undefined
      : committedMenu.all.find((model) => chatModelKey(model) === reported && model.stale !== true);
  const unconfirmedModel =
    committedRunning &&
    effectiveStaged === null &&
    selection !== null &&
    committedEntry === undefined &&
    !sameModel;
  const currentEntry =
    committedEntry ??
    (committedRunning &&
    reported !== undefined &&
    state.model !== null &&
    reported === chatModelKey(state.model)
      ? state.model
      : undefined);
  const failureMessage =
    failure === undefined
      ? undefined
      : failure.disconnected && connection.status === "connected"
        ? undefined
        : failure.message;

  type ChatRecord = {
    target: PickerTarget;
    model: ChatModel;
    disabled: boolean;
    key: string;
  };
  const buildRowsFor = useCallback(
    (
      target: PickerTarget,
      modelList: readonly ChatModel[],
      outRecords: Map<string, ChatRecord>,
    ): PickerModel[] => {
      const targetPolicy =
        policies.get(target.scopeKey) ??
        policyForPreferences(preferenceStore.state, preferenceStore.edits, target.scope);
      const favorites = favoriteKeySet(targetPolicy);
      const targetMenu = menus.get(target.key)!;
      const running = target.key === currentKey;
      const blocked = blockedForTarget(target);
      const stale =
        targetMenu.catalog?.status === "stale" || targetMenu.catalog?.status === "error";
      const currentDisabled =
        blocked ||
        !modelSwitchSupported ||
        state.modelsStatus === "error" ||
        state.modelsStatus === "loading";
      const disabledBase = running ? currentDisabled : blocked || stale;
      const variants = supportsVariantsForTarget(target);
      return modelList.map((model) => {
        const key = pickerModelKey(target.scopeKey, model);
        const disabled = disabledBase || model.stale === true;
        outRecords.set(key, { target, model, disabled, key });
        return {
          key,
          source: target.instance,
          name: modelDisplayName(model),
          provider: model.provider ?? undefined,
          providerName: model.providerName,
          searchText: model.id,
          detail: model.stale === true ? "Not in the latest live list" : undefined,
          current:
            focusedCommitted &&
            target.key === committedTarget.key &&
            reported !== undefined &&
            chatModelKey(model) === reported,
          disabled,
          favorite: favorites.has(modelKey(model)),
          levels: choiceOfFor(target, model),
          levelTitle: variants ? "Variant" : "Thinking",
          levelLabel: variants ? variantChoiceLabel : thinkingLevelLabel,
          default: false,
        };
      });
    },
    [
      policies,
      preferenceStore.state,
      preferenceStore.edits,
      menus,
      currentKey,
      blockedForTarget,
      modelSwitchSupported,
      state.modelsStatus,
      supportsVariantsForTarget,
      focusedCommitted,
      committedTarget.key,
      reported,
      choiceOfFor,
    ],
  );
  // Build search and favorites lists only for the active view, memoized without `query`.
  const searchBuilt = useMemo(() => {
    const outRecords = new Map<string, ChatRecord>();
    if (!searching) return { models: [] as PickerModel[], records: outRecords };
    const built: PickerModel[] = [];
    for (const target of preferenceTargets) {
      const targetMenu = menus.get(target.key);
      if (targetMenu === undefined || targetMenu.models.length === 0) continue;
      for (const row of buildRowsFor(target, targetMenu.models, outRecords)) built.push(row);
    }
    return { models: built, records: outRecords };
  }, [searching, preferenceTargets, menus, buildRowsFor]);
  const favoriteBuilt = useMemo(() => {
    const outRecords = new Map<string, ChatRecord>();
    if (!favoritesTab) return { models: [] as PickerModel[], records: outRecords };
    const built: PickerModel[] = [];
    for (const target of preferenceTargets) {
      const targetPolicy = policies.get(target.scopeKey);
      const targetMenu = menus.get(target.key);
      if (targetPolicy === undefined || targetMenu === undefined || targetMenu.models.length === 0)
        continue;
      if (targetPolicy.favorites.length === 0) continue;
      const favorites = new Set<string>();
      for (const favorite of targetPolicy.favorites) {
        if (modelVisible(targetPolicy, favorite)) favorites.add(modelKey(favorite));
      }
      if (favorites.size === 0) continue;
      const favModels = targetMenu.models.filter((model) => favorites.has(modelKey(model)));
      if (favModels.length === 0) continue;
      for (const row of buildRowsFor(target, favModels, outRecords)) built.push(row);
    }
    return { models: built, records: outRecords };
  }, [favoritesTab, preferenceTargets, policies, menus, buildRowsFor]);
  const targetBuilt = useMemo(() => {
    const outRecords = new Map<string, ChatRecord>();
    if (combined) return { models: [] as PickerModel[], records: outRecords };
    const built = buildRowsFor(tabTarget, tabMenu.models, outRecords);
    // A committed target whose chosen model is hidden or unconfirmed still shows that choice in
    // its own target tab; combined lists show only reported rows.
    if (
      browsedKey === committedKey &&
      committedModel !== null &&
      reported !== undefined &&
      focusedCommitted &&
      !tabMenu.models.some((model) => chatModelKey(model) === reported)
    ) {
      const key = pickerModelKey(committedTarget.scopeKey, committedModel);
      const variants = supportsVariantsForTarget(committedTarget);
      const entry = committedEntry;
      built.unshift({
        key,
        source: committedTarget.instance,
        name: modelDisplayName(entry ?? committedModel),
        provider: committedModel.provider ?? undefined,
        searchText: committedModel.id,
        detail: unconfirmedModel || entry === undefined ? "Not confirmed" : "Hidden by filter",
        current: true,
        disabled: true,
        favorite: isFavorite(
          policies.get(committedTarget.scopeKey) ??
            policyForPreferences(
              preferenceStore.state,
              preferenceStore.edits,
              committedTarget.scope,
            ),
          committedModel,
        ),
        levels: choiceOfFor(committedTarget, entry),
        levelTitle: variants ? "Variant" : "Thinking",
        levelLabel: variants ? variantChoiceLabel : thinkingLevelLabel,
      });
    }
    // An instance whose catalog returned nothing (or is stale) still accepts a native launch; it is
    // a center-column choice, never something a rail click stages.
    if (
      !browsingRunning &&
      browserHasDriver &&
      (tabMenu.models.length === 0 || tabMenu.catalog?.status === "stale") &&
      !tabMenu.pickerLoading
    ) {
      built.push({
        key: NATIVE_CHOICE_KEY,
        source: tabTarget.instance,
        name: CONFIGURED_DEFAULT,
        detail: "Native defaults",
        disabled: blockedForTarget(tabTarget),
      });
    }
    return { models: built, records: outRecords };
  }, [
    combined,
    buildRowsFor,
    tabTarget,
    tabMenu.models,
    tabMenu.catalog?.status,
    tabMenu.pickerLoading,
    browsedKey,
    committedKey,
    committedModel,
    reported,
    focusedCommitted,
    committedTarget,
    supportsVariantsForTarget,
    committedEntry,
    unconfirmedModel,
    policies,
    preferenceStore.state,
    preferenceStore.edits,
    choiceOfFor,
    browsingRunning,
    browserHasDriver,
    blockedForTarget,
  ]);
  const records = searching
    ? searchBuilt.records
    : favoritesTab
      ? favoriteBuilt.records
      : targetBuilt.records;
  const searchModels = searchBuilt.models;
  const favoriteModels = favoriteBuilt.models;
  const targetModels = targetBuilt.models;

  const displayedModels = combined ? (searching ? searchModels : favoriteModels) : targetModels;
  const favoriteTargetsForChecks = preferenceTargets.filter((target) =>
    favoriteTargetKeys.includes(target.scopeKey),
  );
  const combinedRelevantTargets = searching
    ? preferenceTargets
    : favoritesTab
      ? favoriteTargetsForChecks
      : [];
  const combinedStates = combinedRelevantTargets.map((target) => catalogs.get(target.catalogKey));
  const combinedRefreshableStates = combinedStates.filter(
    (targetState): targetState is ModelCatalogState =>
      targetState !== undefined &&
      !targetState.known &&
      !targetState.disconnected &&
      targetState.catalog !== undefined &&
      (targetState.catalog.status === "ready" ||
        targetState.catalog.status === "partial" ||
        targetState.catalog.status === "stale" ||
        targetState.catalog.status === "error" ||
        targetState.catalog.status === "unsupported"),
  );
  const combinedPending =
    prefsLoaded &&
    combinedStates.some(
      (targetState) =>
        targetState !== undefined && targetState.loading && !targetState.disconnected,
    );
  const combinedFailedState = combinedStates.find(
    (targetState) =>
      targetState?.catalog !== undefined &&
      (targetState.catalog.status === "error" ||
        targetState.catalog.status === "stale" ||
        targetState.catalog.status === "unsupported"),
  );
  const runningStatus =
    connection.status !== "connected"
      ? "Disconnected. Reconnect to load models."
      : state.modelsStatus === "error"
        ? "Could not load the model list."
        : state.modelsStatus === "loading"
          ? "Loading models…"
          : unconfirmedModel
            ? CHAT_MODEL_UNCONFIRMED
            : undefined;
  const combinedStatus =
    prefsFailure !== undefined
      ? "Could not load model preferences."
      : (combinedFailedState?.catalog?.message ??
        (favoritesTab || searching ? runningStatus : undefined));
  const combinedRetry =
    prefsFailure !== undefined
      ? preferenceStore.retry
      : combinedFailedState !== undefined
        ? () => combinedFailedState.refresh()
        : undefined;
  const pickerLoading = combined
    ? (prefsFailure === undefined && !prefsLoaded) ||
      (displayedModels.length === 0 && combinedPending)
    : false;
  const checking = combined
    ? combinedStates.some((targetState) => targetState?.refreshing === true)
    : menu.refreshing;
  const refreshCombined = () => {
    for (const targetState of combinedRefreshableStates) targetState.refresh();
  };
  const onRefresh = combined
    ? combinedRefreshableStates.length > 0
      ? refreshCombined
      : undefined
    : browsingRunning
      ? onRefreshModels !== undefined
        ? () => void refreshRunning()
        : menu.refreshInventory
      : menu.refreshInventory;
  const refreshHint = combined ? undefined : menu.refreshHint;
  const partial = combined ? false : menu.partial;
  const capabilitiesStatus = chatCapabilitiesUnknown
    ? chatCapabilitiesFailed
      ? CHAT_SUPPORT_CHECK_FAILED
      : CHAT_SUPPORT_CHECK_PENDING
    : undefined;
  const capabilitiesStatusShown =
    state.modelsStatus !== "error" && state.modelsStatus !== "loading";
  const modelStatus = combined
    ? combinedStatus
    : browsingRunning
      ? (runningStatus ?? capabilitiesStatus)
      : menu.pickerStatus;
  const loading = combined ? pickerLoading : !browsingRunning && menu.pickerLoading;

  const levels = !focusedCommitted
    ? []
    : committedVariants
      ? unconfirmedModel || (effectiveStaged === null && selection !== null && !sameModel)
        ? choiceOfFor(committedTarget, committedEntry)
        : choiceOfFor(committedTarget, currentEntry)
      : effectiveStaged !== null || !committedRunning
        ? choiceOfFor(committedTarget, currentEntry)
        : (currentEntry?.reasoningLevels ??
          (reported !== undefined && state.model !== null && reported === chatModelKey(state.model)
            ? state.reasoningLevels
            : []));
  const previewsSupportedFor = (target: PickerTarget) => {
    const menu = menuFor(target);
    return (
      menu.catalogReady && (supportsLevelsForTarget(target) || supportsVariantsForTarget(target))
    );
  };
  const reportHighlight = (key: string | null) => {
    setHighlight(key);
    const sequence = ++previewSequence.current;
    if (key === null) {
      setPreview(null);
      return;
    }
    const record = records.get(key);
    if (record === undefined) {
      setPreview(null);
      return;
    }
    if (
      focusedCommitted &&
      record.target.key === committedTarget.key &&
      reported !== undefined &&
      chatModelKey(record.model) === reported
    ) {
      setPreview(null);
      return;
    }
    if (!previewsSupportedFor(record.target)) {
      setPreview(null);
      return;
    }
    const offered = choiceOfFor(record.target, record.model);
    if (!supportsVariantsForTarget(record.target) && offered.length === 0) {
      setPreview(null);
      return;
    }
    const scope = record.target.scope;
    const model = { provider: record.model.provider, id: record.model.id };
    const acpAgentId = record.target.option.acpAgent?.id;
    void client.connection.api.models
      .thinking({ scope, ...(acpAgentId === undefined ? {} : { acpAgentId }), model })
      .then(
        (memory) => {
          if (!mounted.current || previewSequence.current !== sequence) return;
          setPreview({ key, scopeKey: record.target.scopeKey, memory });
        },
        () => {
          if (mounted.current && previewSequence.current === sequence) setPreview(null);
        },
      );
  };
  const previewLevel: { key: string; level: string } | null = (() => {
    if (preview === null || typeof preview.memory !== "object" || preview.memory === null)
      return null;
    const record = records.get(preview.key);
    if (record === undefined || record.target.scopeKey !== preview.scopeKey) return null;
    if (!previewsSupportedFor(record.target)) return null;
    const offered = choiceOfFor(record.target, record.model);
    const level = supportsVariantsForTarget(record.target)
      ? preview.memory.variant === null
        ? undefined
        : variantChoiceKey(preview.memory.variant)
      : (preview.memory.level ?? undefined);
    return level !== undefined && offered.includes(level) ? { key: preview.key, level } : null;
  })();
  const selectionIssue = state.selectionIssue ?? null;
  const selectedLevel = (() => {
    if (!focusedCommitted || selectionIssue !== null) return undefined;
    if (effectiveStaged !== null) {
      if (committedVariants)
        return stagedVariant === undefined ? undefined : variantChoiceKey(stagedVariant);
      return stagedLevel ?? (levels.length > 0 ? DEFAULT_LEVEL_KEY : undefined);
    }
    if (committedVariants) {
      if (selection?.variant !== undefined) return variantChoiceKey(selection.variant);
      return unconfirmedModel || (selection !== null && !sameModel)
        ? undefined
        : variantChoiceKey(state.variant);
    }
    return selection === null
      ? state.reasoning
      : (selection.level ??
          (reported !== undefined && state.model !== null && reported === chatModelKey(state.model)
            ? state.reasoning
            : null));
  })();
  const apply = async (action: () => Promise<void>, at: "model" | "level" = "model") => {
    if (busy) return;
    setBusy(true);
    setFailure(undefined);
    setFailureAt(at);
    try {
      await action();
    } catch (error) {
      const message = describeError(error);
      setFailure({ message, disconnected: message.includes("not connected to the server") });
    } finally {
      setBusy(false);
    }
  };
  const stagedSwitchFor = (
    target: PickerTarget,
    model: ChatModelRef | null,
    level: string | null,
    variant: ChatVariantChoice | undefined,
  ): StagedProviderSwitch => ({
    key: target.key,
    label: launchName(target.option),
    target: {
      kind: target.option.kind,
      profileId: target.option.profile?.id ?? null,
      profileRevision: target.option.profile?.revision ?? null,
      ...(target.option.acpAgent === null || target.option.acpAgent === undefined
        ? {}
        : { acpAgentId: target.option.acpAgent.id }),
      model,
      level,
      ...(variant === undefined ? {} : { variant }),
    },
  });
  const connected = () => {
    if (connection.status === "connected") return;
    throw new Error("not connected to the server");
  };
  const commitStaged = (
    target: PickerTarget,
    model: ChatModelRef | null,
    level: string | null,
    variant?: ChatVariantChoice,
    at: "model" | "level" = "model",
  ) =>
    apply(async () => {
      connected();
      await onStageSwitch?.(stagedSwitchFor(target, model, level, variant));
      if (mounted.current) closePicker();
    }, at);
  const commitRunning = (
    model: ChatModelRef,
    level?: string,
    variant?: ChatVariantChoice,
    expectedMemory?: ChatRememberedChoice,
    at: "model" | "level" = "model",
  ) =>
    apply(async () => {
      connected();
      await onSetModel(model, level, variant, expectedMemory);
      // The write is confirmed before the staged switch is retired: a refusal leaves the target
      // exactly as it was so the next message cannot silently go to the running agent.
      if (effectiveStaged !== null) await onStageSwitch?.(null);
      if (mounted.current) closePicker();
    }, at);
  const chosenMemory = (
    target: PickerTarget,
    model: { provider: string | null; id: string },
    key: string,
  ): ChatRememberedChoice | undefined => {
    if (preview !== null && preview.scopeKey === target.scopeKey && preview.key === key)
      return preview.memory;
    const entry = menuFor(target).catalog?.rememberedThinking?.find(
      (candidate) => modelKey(candidate.model) === modelKey(model),
    );
    return entry === undefined
      ? undefined
      : { level: entry.level ?? null, variant: entry.variant ?? null };
  };
  const chosenLevel = (
    target: PickerTarget,
    model: { provider: string | null; id: string; reasoningLevels?: string[] | undefined },
    key: string,
  ): string | undefined => {
    const level = chosenMemory(target, model, key)?.level ?? undefined;
    return level !== undefined && (model.reasoningLevels ?? []).includes(level) ? level : undefined;
  };
  const chosenVariant = (
    target: PickerTarget,
    model: { provider: string | null; id: string; variants?: string[] | undefined },
    key: string,
  ): ChatVariantChoice | undefined => {
    const memory = chosenMemory(target, model, key);
    if (memory === undefined || memory.variant === null) return undefined;
    const offered = variantPickerKeys(model.variants);
    return offered.includes(variantChoiceKey(memory.variant)!) ? memory.variant : undefined;
  };
  const chooseModel = (key: string) => {
    if (busy) return;
    if (key === NATIVE_CHOICE_KEY) {
      if (!browsingRunning) void commitStaged(tabTarget, null, null);
      else closePicker();
      return;
    }
    const record = records.get(key);
    if (record === undefined) return;
    const { target, model } = record;
    if (model.stale === true || record.disabled) return;
    const isRunningTarget = target.key === currentKey;
    const sameCommitted =
      target.key === committedTarget.key &&
      reported !== undefined &&
      chatModelKey(model) === reported;
    if (sameCommitted) {
      const memory = client.modelMemory;
      const acpAgent = target.option.acpAgent;
      if (memory !== undefined && (target.option.kind !== "acp" || acpAgent != null)) {
        void memory
          .remember({
            target: {
              kind: target.option.kind,
              profileId: target.option.profile?.id ?? null,
              profileRevision: target.option.profile?.revision ?? null,
              ...(target.option.kind === "acp" && acpAgent ? { acpAgentId: acpAgent.id } : {}),
              model: { provider: model.provider, id: model.id },
            },
          })
          .catch(() => undefined);
      }
      closePicker();
      return;
    }
    const ref = { provider: model.provider, id: model.id };
    if (isRunningTarget) {
      const expectedMemory =
        preview !== null && preview.key === key && previewsSupportedFor(target)
          ? preview.memory
          : undefined;
      void commitRunning(ref, undefined, undefined, expectedMemory);
      return;
    }
    const targetVariants = supportsVariantsForTarget(target);
    void commitStaged(
      target,
      ref,
      targetVariants ? null : (chosenLevel(target, model, key) ?? null),
      targetVariants ? chosenVariant(target, model, key) : undefined,
    );
  };
  const chooseLevel = (level: string) => {
    if (!focusedCommitted) return;
    if (level === selectedLevel) {
      closePicker();
      return;
    }
    const model = effectiveStaged !== null ? stagedModel : (currentEntry ?? null);
    if (model === null) return;
    const ref = { provider: model.provider, id: model.id };
    const variant = committedVariants ? variantChoiceOf(level) : undefined;
    setPendingOption(level);
    if (effectiveStaged !== null || !committedRunning) {
      void commitStaged(
        committedTarget,
        ref,
        committedVariants || level === DEFAULT_LEVEL_KEY ? null : level,
        variant,
        "level",
      ).finally(() => setPendingOption(undefined));
      return;
    }
    void apply(async () => {
      connected();
      if (committedVariants) await onSetModel(ref, undefined, variant);
      else await onSetReasoning(level);
      if (mounted.current) closePicker();
    }, "level").finally(() => setPendingOption(undefined));
  };
  const chooseModelLevel = (key: string, level: string) => {
    const record = records.get(key);
    if (record === undefined) return;
    const { target, model } = record;
    if (model.stale === true || record.disabled) return;
    const isRunningTarget = target.key === currentKey;
    if (isRunningTarget && !modelSwitchSupported) return;
    const targetVariants = supportsVariantsForTarget(target);
    const targetLevels = supportsLevelsForTarget(target);
    if (!targetVariants && !targetLevels) return;
    if (
      focusedCommitted &&
      target.key === committedTarget.key &&
      reported !== undefined &&
      chatModelKey(model) === reported &&
      level === selectedLevel
    ) {
      closePicker();
      return;
    }
    const ref = { provider: model.provider, id: model.id };
    const variant = targetVariants ? variantChoiceOf(level) : undefined;
    setPendingOption(level);
    if (isRunningTarget) {
      void commitRunning(
        ref,
        targetVariants ? undefined : level,
        variant,
        undefined,
        "level",
      ).finally(() => setPendingOption(undefined));
      return;
    }
    void commitStaged(
      target,
      ref,
      targetVariants || level === DEFAULT_LEVEL_KEY ? null : level,
      variant,
      "level",
    ).finally(() => setPendingOption(undefined));
  };
  const onFavorite = (key: string) => {
    interacted.current = true;
    const record = records.get(key);
    if (record === undefined) return;
    const currentPolicy = policyForPreferences(
      preferenceStore.state,
      preferenceStore.edits,
      record.target.scope,
    );
    void preferenceStore.mutate(record.target.scope, (policy) =>
      setModelFavorite(policy, record.model, !isFavorite(currentPolicy, record.model)),
    );
  };

  const browse = (next: string) => {
    interacted.current = true;
    if (next === browsedKey) return;
    previewSequence.current += 1;
    setPreview(null);
    setFailure(undefined);
    setHighlight(null);
    setBrowsedKey(next);
  };
  const search = useCallback((next: string) => {
    if (next.trim() !== "") interacted.current = true;
    setQuery(next);
  }, []);

  const anyVisibleFavorite = prefsLoaded && favoriteTargetKeys.length > 0;
  useEffect(() => {
    if (effectiveStaged !== null || interacted.current || initialResolved.current || !prefsLoaded)
      return;
    initialResolved.current = true;
    setBrowsedKey(anyVisibleFavorite ? FAVORITES_KEY : currentKey);
  }, [effectiveStaged, prefsLoaded, anyVisibleFavorite, currentKey]);
  useEffect(() => {
    if (
      effectiveStaged !== null ||
      interacted.current ||
      browsedKey !== FAVORITES_KEY ||
      !prefsLoaded ||
      initialFavoritesChecked.current
    )
      return;
    const targetsWithFavorites = favoriteTargetsForChecks;
    if (targetsWithFavorites.length === 0) return;
    const states = targetsWithFavorites.map((target) => catalogs.get(target.catalogKey));
    if (states.some((targetState) => targetState === undefined)) return;
    if (
      states.some(
        (targetState) =>
          (targetState!.loading || targetState!.refreshing) && !targetState!.disconnected,
      )
    )
      return;
    initialFavoritesChecked.current = true;
    const usable = targetsWithFavorites.some((target) => {
      const targetState = catalogs.get(target.catalogKey);
      if (!targetState || targetState.catalog === undefined) return false;
      if (targetState.catalog.status !== "ready" && targetState.catalog.status !== "partial")
        return false;
      const targetPolicy = policyFor(target);
      return (targetState.catalog.models ?? []).some(
        (model) => modelVisible(targetPolicy, model) && isFavorite(targetPolicy, model),
      );
    });
    if (!usable) setBrowsedKey(currentKey);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- the referenced values are the initial check's inputs; policyFor is derived from preferenceStore.
  }, [
    browsedKey,
    prefsLoaded,
    catalogs,
    favoriteTargetsForChecks,
    currentKey,
    preferenceStore.state,
    preferenceStore.edits,
  ]);

  const refreshRunning = () =>
    apply(async () => {
      try {
        await onRefreshModels?.();
      } catch {
        // The catalog status owns the error, so a later successful refresh clears it.
      }
    });
  const statusTarget = highlightedRecordTarget(highlight, records) ?? committedTarget;
  const statusMenu = menuFor(statusTarget);
  const reasoningStatus =
    capabilitiesStatus ??
    (selectionIssue !== null
      ? selectionIssue.variant !== undefined
        ? `The selected variant is ${
            selectionIssue.reason === "unavailable" ? "no longer available" : "unconfirmed"
          }. Choose another variant.`
        : selectionIssue.reason === "unavailable"
          ? "The selected thinking level is no longer available. Choose another level."
          : "The selected thinking level could not be confirmed. Choose another level."
      : committedVariants
        ? undefined
        : !committedLevelsSupported
          ? "This agent does not support changing reasoning."
          : state.reasoningStatus === "error" &&
              committedRunning &&
              !(state.modelsStatus === "ready" && currentEntry?.reasoningLevels !== undefined)
            ? "Could not load reasoning levels."
            : statusMenu.catalogReady
              ? undefined
              : supportsVariantsForTarget(statusTarget)
                ? "Variants have not been confirmed."
                : "Reasoning levels have not been confirmed.");
  const levelsPending =
    committedRunning &&
    focusedCommitted &&
    !committedVariants &&
    state.reasoningStatus === "loading" &&
    !(state.modelsStatus === "ready" && currentEntry?.reasoningLevels !== undefined);
  const onRetryStatus = combined
    ? (combinedRetry ??
      (runningStatus === CHAT_MODEL_UNCONFIRMED ||
      state.modelsStatus === "error" ||
      state.modelsStatus === "loading"
        ? () => void refreshRunning()
        : capabilitiesStatus !== undefined && capabilitiesStatusShown
          ? onRetryChatCapabilities
          : undefined))
    : browsingRunning
      ? state.modelsStatus === "error" || unconfirmedModel || state.modelsStatus === "loading"
        ? () => void refreshRunning()
        : chatCapabilitiesUnknown && chatCapabilitiesFailed && capabilitiesStatusShown
          ? onRetryChatCapabilities
          : undefined
      : menu.pickerRetry;

  return (
    <ModelPicker
      ref={picker}
      title={
        kind === "model" ? "Chat model" : variantsSupported ? "Model variant" : "Reasoning level"
      }
      anchor={anchor}
      restoreFocus="composer"
      focus={kind === "model" ? "search" : "thinking"}
      instances={railItems}
      instance={browsedKey}
      onInstance={browse}
      models={combined && pickerLoading ? [] : displayedModels}
      searchModels={searchModels}
      onSearch={search}
      onModel={chooseModel}
      onFavorite={onFavorite}
      checking={checking}
      onRefresh={onRefresh}
      refreshHint={refreshHint}
      partial={partial}
      loading={loading}
      modelStatus={modelStatus}
      onRetryModels={
        combined
          ? undefined
          : browsingRunning
            ? (state.modelsStatus === "error" || unconfirmedModel) && onRefreshModels !== undefined
              ? () => void refreshRunning()
              : undefined
            : menu.pickerRetry
      }
      levels={levels}
      level={selectedLevel}
      levelTitle={committedVariants ? "Variant" : "Thinking"}
      levelLabel={committedVariants ? variantChoiceLabel : thinkingLevelLabel}
      previewLevel={previewLevel}
      onHighlightModel={reportHighlight}
      onLevel={
        focusedCommitted &&
        browserHasDriver &&
        !writeBlocked &&
        catalogReady &&
        (committedVariants
          ? !committedRunning || modelSwitchSupported
          : committedLevelsSupported) &&
        levels.length > 0
          ? chooseLevel
          : undefined
      }
      onModelLevel={connection.status === "connected" ? chooseModelLevel : undefined}
      levelsPending={levelsPending}
      onRetryStatus={onRetryStatus}
      reasoningStatus={reasoningStatus}
      error={failureAt === "model" ? failureMessage : undefined}
      levelError={failureAt === "level" ? failureMessage : undefined}
      pendingLevel={pendingOption}
      busy={busy || state.modelSelectionPending === true}
      onClose={onClose}
    />
  );
}

function highlightedRecordTarget<T extends { target: PickerTarget }>(
  highlight: string | null,
  records: Map<string, T>,
): PickerTarget | undefined {
  return (highlight === null ? undefined : records.get(highlight)?.target) ?? undefined;
}
