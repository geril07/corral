import type { AcpAgentDefinition, AgentSettings, LaunchProfile } from "@corral/protocol/config";
import {
  CHAT_MODEL_UNCONFIRMED,
  type ChatRememberedChoice,
  type ChatVariantChoice,
} from "@corral/protocol/chat";
import { modelKey, modelVisible, orderModels, setModelFavorite } from "@corral/protocol/models";
import type { ModelContext } from "@corral/protocol/models";
import { useEffect, useMemo, useRef, useState, type Ref, type RefObject } from "react";
import {
  thinkingLevelLabel,
  variantChoiceKey,
  variantChoiceLabel,
  variantChoiceOf,
  variantPickerKeys,
} from "../../common/chat-variants.ts";
import {
  Button,
  ModelPicker,
  type ModelPickerHandle,
  type PickerInstance,
  type PickerModel,
  profileInitials,
} from "../../common/ui/index.ts";
import {
  orderByTargetOrder,
  policyForPreferences,
  useModelCatalogs,
  useModelPreferencesStore,
  useModelTargetOrder,
  type ModelCatalogState,
} from "../settings/index.ts";
import { useCorralClient } from "../connection/index.ts";
import {
  launchKey,
  launchScope,
  catalogLaunchModel,
  launchCatalogRow,
  launchName,
  launchOptions,
  launchCurrentModelRow,
  launchProblem,
  CHAT_SUPPORT_CHECK_FAILED,
  CHAT_SUPPORT_CHECK_PENDING,
  CONFIGURED_DEFAULT,
  CURRENT_ROW_KEY,
  type ChatSupport,
  type LaunchSelection,
} from "./launch-choice.ts";
import {
  FAVORITES_KEY,
  hasVisibleFavorite,
  isFavorite,
  pickerModelKey,
  pickerTargets,
  railInstances,
  sameModelRef,
  visibleTargetModels,
  type PickerTarget,
} from "./picker-favorites.ts";

export function ChatSupportNotice({
  support,
  failed,
  onRetry,
}: {
  support: ChatSupport;
  failed?: boolean | undefined;
  onRetry?: (() => void) | undefined;
}) {
  if (support === "supported" || support === "unsupported") return null;
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-2">
      <span className="text-xs text-muted-foreground" role="status">
        {failed === true ? CHAT_SUPPORT_CHECK_FAILED : CHAT_SUPPORT_CHECK_PENDING}
      </span>
      {failed === true && onRetry !== undefined && (
        <Button size="sm" variant="outline" onClick={onRetry}>
          Retry
        </Button>
      )}
    </span>
  );
}

export function launchPickerInstances(options: readonly LaunchSelection[]): PickerInstance[] {
  return options.map((option) => ({
    key: launchKey(option),
    kind: option.kind,
    name: launchName(option),
    ...(option.profile
      ? {
          badge: profileInitials(option.profile.name),
        }
      : {}),
  }));
}

/** A center-column choice for an agent whose models cannot be enumerated. */
const NATIVE_ROW_KEY = "\u0000native";

function displayName(model: { name: string; id: string }): string {
  const name = model.name.trim();
  return name === "" ? model.id : name;
}

function supportsThinkingFor(kind: LaunchSelection["kind"]): boolean {
  return kind === "pi" || kind === "claude" || kind === "antigravity" || kind === "acp";
}

function supportsVariantsFor(kind: LaunchSelection["kind"]): boolean {
  return kind === "opencode";
}

function chatCarriesModelFor(kind: LaunchSelection["kind"], thinkingEnabled: boolean): boolean {
  return thinkingEnabled && (kind === "opencode" || kind === "antigravity" || kind === "acp");
}

function choiceValuesFor(
  kind: LaunchSelection["kind"],
  model: { reasoningLevels?: string[] | undefined; variants?: string[] | undefined } | undefined,
): string[] {
  if (supportsVariantsFor(kind)) return variantPickerKeys(model?.variants);
  if (supportsThinkingFor(kind)) return model?.reasoningLevels ?? [];
  return [];
}

function catalogUsable(state: ModelCatalogState | undefined): boolean {
  const status = state?.catalog?.status;
  return status === "ready" || status === "partial";
}

function menuStateFor(
  catalogState: ModelCatalogState | undefined,
  policy: import("@corral/protocol/models").ModelPolicy,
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
    catalogUsable: catalogUsable(catalogState),
    disconnected,
  };
}

export function AgentLaunchPicker({
  title,
  context,
  anchor,
  restoreFocus,
  profiles,
  agents,
  acpAgents,
  selection,
  defaultSelection,
  onChange,
  onCommit,
  onClose,
  error,
  busy,
  blocked,
  footer,
  thinkingEnabled = false,
  focus = "search",
  excludedKinds,
  onRememberedThinkingUnavailable,
  ref,
}: {
  title: string;
  context?: ModelContext | undefined;
  anchor?: RefObject<HTMLElement | null> | undefined;
  restoreFocus?: "anchor" | "dialog" | "composer" | undefined;
  profiles: readonly LaunchProfile[];
  agents: AgentSettings;
  /** The configured local ACP agents this picker offers beside the built-in ones. */
  acpAgents?: Readonly<Record<string, AcpAgentDefinition>> | undefined;
  selection: LaunchSelection;
  /** The launch the effective task settings name; a different model here is an override. */
  defaultSelection?: LaunchSelection | undefined;
  onChange: (selection: LaunchSelection, reason: "instance" | "model" | "level") => void;
  onCommit: (selection: LaunchSelection) => void;
  onClose: () => void;
  error?: string | undefined;
  busy?: boolean | undefined;
  blocked?: boolean | undefined;
  /** The new-launch view choice; a picker footer never carries status or management actions. */
  footer?: React.ReactNode;
  thinkingEnabled?: boolean;
  focus?: "search" | "thinking";
  /** Agent kinds this build has no structured chat driver for; their PTY flow is separate. */
  excludedKinds?: readonly string[] | undefined;
  /**
   * Reports a remembered level or variant the catalog does not offer when its model is
   * explicitly selected in a new task. Retry's change-target flow omits this callback.
   */
  onRememberedThinkingUnavailable?:
    | ((info: {
        model: { provider: string | null; id: string };
        name: string;
        choice: ChatRememberedChoice;
      }) => void)
    | undefined;
  /** Closes the picker through its exit animation once a commit has landed. */
  ref?: Ref<ModelPickerHandle> | undefined;
}) {
  const client = useCorralClient();
  const preferenceStore = useModelPreferencesStore();
  const targetOrder = useModelTargetOrder();
  const key = launchKey(selection);
  const options = useMemo(
    () =>
      orderByTargetOrder(
        launchOptions(profiles, agents, acpAgents).filter(
          (option) => launchKey(option) === key || excludedKinds?.includes(option.kind) !== true,
        ),
        targetOrder.order,
        (option) => launchScope(option),
      ),
    [profiles, agents, acpAgents, key, excludedKinds, targetOrder.order],
  );
  const instances = useMemo(() => launchPickerInstances(options), [options]);
  const targets = useMemo(() => pickerTargets(options, instances), [options, instances]);
  const preferenceTargets = useMemo(
    () => targets.filter((target) => target.option.kind !== "acp"),
    [targets],
  );
  const currentTarget = targets.find((target) => target.key === key) ?? targets[0];
  const [browsedKey, setBrowsedKey] = useState(() => {
    const snapshot = client.modelPreferences.getSnapshot();
    const edits = client.modelPreferences.edits?.getSnapshot() ?? new Map();
    if (!snapshot.loaded) return key;
    const hasFavorite = targets.some(
      (target) =>
        target.option.kind !== "acp" &&
        hasVisibleFavorite(policyForPreferences(snapshot, edits, target.scope)),
    );
    return hasFavorite ? FAVORITES_KEY : key;
  });
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState<string | null>(null);
  const interacted = useRef(false);
  const initialResolved = useRef(false);
  const initialFavoritesChecked = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const browsedTarget = targets.find((target) => target.key === browsedKey);
  const favoritesTab = browsedKey === FAVORITES_KEY;
  const browsing = browsedTarget !== undefined && browsedTarget.key !== key;
  const searching = query.trim() !== "";
  const browseSelection =
    browsedTarget === undefined || !browsing
      ? selection
      : {
          ...browsedTarget.option,
          model: "",
          expectedModel: undefined,
          thinking: undefined,
        };
  const activeTarget = browsedTarget ?? currentTarget;
  const activeScope = launchScope(browseSelection);
  const activePolicy = policyForPreferences(
    preferenceStore.state,
    preferenceStore.edits,
    activeScope,
  );
  const policies = useMemo(() => {
    const map = new Map<string, import("@corral/protocol/models").ModelPolicy>();
    for (const target of targets) {
      map.set(
        target.scopeKey,
        policyForPreferences(preferenceStore.state, preferenceStore.edits, target.scope),
      );
    }
    return map;
  }, [targets, preferenceStore.state, preferenceStore.edits]);
  const policyFor = (target: PickerTarget) => policies.get(target.scopeKey)!;
  const favoriteTargetKeys = useMemo(() => {
    if (!preferenceStore.state.loaded) return [];
    return preferenceTargets
      .filter((target) =>
        hasVisibleFavorite(
          policyForPreferences(preferenceStore.state, preferenceStore.edits, target.scope),
        ),
      )
      .map((target) => target.scopeKey);
    // policies changes whenever preferences or edits change
  }, [preferenceTargets, preferenceStore.state, preferenceStore.edits]);
  const catalogTargets = useMemo(() => {
    const isActive = (target: PickerTarget) =>
      currentTarget?.catalogKey === target.catalogKey ||
      activeTarget?.catalogKey === target.catalogKey ||
      (favoritesTab && favoriteTargetKeys.includes(target.scopeKey)) ||
      (searching && preferenceTargets.some((each) => each.catalogKey === target.catalogKey));
    const seen = new Set<string>();
    const list: import("../settings/index.ts").ModelCatalogTarget[] = [];
    for (const target of targets) {
      if (seen.has(target.catalogKey)) continue;
      seen.add(target.catalogKey);
      list.push({
        key: target.catalogKey,
        scope: target.scope,
        ...(target.option.acpAgent ? { acpAgentId: target.option.acpAgent.id } : {}),
        expectedProfileRevision: target.option.profile?.revision,
        active: isActive(target),
      });
    }
    return list;
  }, [
    targets,
    currentTarget,
    activeTarget,
    favoritesTab,
    favoriteTargetKeys,
    searching,
    preferenceTargets,
  ]);
  const catalogs = useModelCatalogs(catalogTargets, context ?? {});
  const prefsLoaded = preferenceStore.state.loaded;
  const prefsFailure = preferenceStore.failure;
  const disconnected =
    catalogTargets.length > 0 && [...catalogs.values()].some((state) => state.disconnected);
  // Current selection's own catalog drives the current marker and remembered level, even while
  // browsing another target.
  const currentCatalog =
    currentTarget === undefined ? undefined : catalogs.get(currentTarget.catalogKey);
  const currentPolicy =
    currentTarget === undefined
      ? activePolicy
      : (policies.get(currentTarget.scopeKey) ?? activePolicy);
  const currentMenu = menuStateFor(
    currentCatalog,
    currentPolicy,
    prefsLoaded,
    prefsFailure,
    disconnected,
    preferenceStore.retry,
  );
  const currentAll = currentMenu.all;
  const currentChatCarries =
    currentTarget !== undefined && chatCarriesModelFor(currentTarget.option.kind, thinkingEnabled);
  const expectedRef = selection.expectedModel;
  const currentRow = currentChatCarries
    ? expectedRef === undefined
      ? undefined
      : currentAll.find((model) => sameModelRef(model, expectedRef))
    : launchCatalogRow(selection, currentAll);
  const remembersFor = (
    target: PickerTarget,
    model: { provider: string | null; id: string } | undefined,
  ) => {
    if (!thinkingEnabled || model === undefined) return undefined;
    const catalogState = catalogs.get(target.catalogKey);
    if (!catalogUsable(catalogState)) return undefined;
    return catalogState?.catalog?.rememberedThinking?.find(
      (entry) => modelKey(entry.model) === modelKey(model),
    );
  };

  const blockedFor = (target: PickerTarget) =>
    (blocked === true && target.key === key) ||
    launchProblem(
      { ...target.option, model: "", expectedModel: undefined, thinking: undefined },
      profiles,
      agents,
      acpAgents ?? {},
    ) !== undefined;

  const rowsFor = (
    target: PickerTarget,
    modelList: readonly import("@corral/protocol/chat").ChatModel[],
    records: Map<
      string,
      {
        target: PickerTarget;
        model: import("@corral/protocol/chat").ChatModel;
        disabled: boolean;
        key: string;
      }
    >,
  ): PickerModel[] => {
    const targetPolicy = policyFor(target);
    const catalogState = catalogs.get(target.catalogKey);
    const allModels = catalogState?.catalog?.models ?? [];
    const usable = catalogUsable(catalogState);
    const disabledTarget = blockedFor(target);
    const stale = catalogState?.catalog?.status === "stale";
    const visible = prefsLoaded
      ? orderModels(
          targetPolicy,
          allModels.filter((model) => modelVisible(targetPolicy, model)),
        )
      : [];
    const configuredRow =
      defaultSelection !== undefined && launchKey(defaultSelection) === target.key
        ? launchCatalogRow(defaultSelection, allModels)
        : undefined;
    const profileRow =
      target.option.profile?.model != null && usable
        ? launchCatalogRow(target.option, visible)
        : undefined;
    return modelList.map((model) => {
      const keyValue = pickerModelKey(target.catalogKey, model);
      const modelSelectable = chatCarriesModelFor(target.option.kind, thinkingEnabled)
        ? true
        : catalogLaunchModel(target.option, model) !== undefined;
      const disabled = disabledTarget || !modelSelectable || stale;
      records.set(keyValue, { target, model, disabled, key: keyValue });
      const kind = target.option.kind;
      const variants = supportsVariantsFor(kind);
      return {
        key: keyValue,
        source: target.instance,
        name: displayName(model),
        provider: model.provider ?? undefined,
        providerName: model.providerName,
        searchText: model.id,
        disabled,
        favorite: isFavorite(targetPolicy, model),
        current: target.key === key && currentRow !== undefined && sameModelRef(currentRow, model),
        default:
          (configuredRow !== undefined && sameModelRef(configuredRow, model)) ||
          (profileRow !== undefined && sameModelRef(profileRow, model)),
        levels: thinkingEnabled ? choiceValuesFor(kind, model) : undefined,
        levelTitle: variants ? "Variant" : "Thinking",
        levelLabel: variants ? variantChoiceLabel : thinkingLevelLabel,
      };
    });
  };

  const records = new Map<
    string,
    {
      target: PickerTarget;
      model: import("@corral/protocol/chat").ChatModel;
      disabled: boolean;
      key: string;
    }
  >();
  const visibleForTarget = (target: PickerTarget) => {
    if (!prefsLoaded) return [];
    const policy = policyFor(target);
    const state = catalogs.get(target.catalogKey);
    const models = state?.catalog?.models ?? [];
    return orderModels(policy, visibleTargetModels(policy, models));
  };
  const favoriteModelsByTarget = (target: PickerTarget) => {
    if (!prefsLoaded) return [];
    const policy = policyFor(target);
    const state = catalogs.get(target.catalogKey);
    const models = state?.catalog?.models ?? [];
    const favorites = new Set(
      policy.favorites
        .filter((favorite) => modelVisible(policy, favorite))
        .map((favorite) => modelKey(favorite)),
    );
    return orderModels(
      policy,
      models.filter((model) => modelVisible(policy, model) && favorites.has(modelKey(model))),
    );
  };
  const searchModels = preferenceTargets.flatMap((target) =>
    rowsFor(target, visibleForTarget(target), records),
  );
  const favoriteModels = preferenceTargets.flatMap((target) =>
    rowsFor(target, favoriteModelsByTarget(target), records),
  );

  // The target tab keeps its current/unconfirmed row, configured-default fallback and native launch.
  const tabTarget = browsedTarget ?? currentTarget;
  const tabPolicy = tabTarget === undefined ? activePolicy : policyFor(tabTarget);
  const tabCatalog = tabTarget === undefined ? undefined : catalogs.get(tabTarget.catalogKey);
  const tabMenu = menuStateFor(
    tabCatalog,
    tabPolicy,
    prefsLoaded,
    prefsFailure,
    disconnected,
    preferenceStore.retry,
  );
  const expectedKnown =
    expectedRef !== undefined && currentAll.some((model) => sameModelRef(model, expectedRef));
  const unconfirmedCurrent =
    !currentMenu.pickerLoading && currentChatCarries && expectedRef !== undefined && !expectedKnown;
  const currentSynthetic = currentChatCarries
    ? !browsing &&
      expectedRef !== undefined &&
      !currentMenu.models.some((model) => sameModelRef(model, expectedRef))
      ? {
          key: CURRENT_ROW_KEY,
          name: expectedRef.id,
          current: true,
          disabled: blocked,
          detail: expectedKnown ? "Current · hidden by filter" : "Current · not confirmed",
          favorite: isFavorite(currentPolicy, expectedRef),
        }
      : undefined
    : !browsing
      ? launchCurrentModelRow(selection, currentMenu.all, currentMenu.models.map(modelKey), blocked)
      : undefined;
  const browseCatalogUsable = catalogUsable(tabCatalog);
  const browseConfiguredRow =
    browsing && browseCatalogUsable && tabTarget !== undefined
      ? launchCatalogRow(browseSelection, tabMenu.models)
      : undefined;
  const browseDefault =
    browsing && browseSelection.profile?.model != null && browseConfiguredRow === undefined
      ? {
          key: CURRENT_ROW_KEY,
          name: browseSelection.profile.model,
          detail: CONFIGURED_DEFAULT,
          default: true,
          disabled: false,
        }
      : undefined;
  const nativeChoice =
    browsing &&
    !blocked &&
    browseSelection.profile?.model == null &&
    (tabMenu.models.length === 0 || tabMenu.catalog?.status === "stale") &&
    tabMenu.catalog !== undefined;
  const targetModels: PickerModel[] =
    tabTarget === undefined
      ? []
      : [
          ...(currentSynthetic === undefined ? [] : [currentSynthetic]),
          ...(browseDefault === undefined ? [] : [browseDefault]),
          ...rowsFor(tabTarget, tabMenu.models, records),
          ...(nativeChoice
            ? [
                {
                  key: NATIVE_ROW_KEY,
                  name: CONFIGURED_DEFAULT,
                  detail: "Native defaults",
                  disabled: false,
                },
              ]
            : []),
        ];

  const combined = searching || favoritesTab;
  const favoriteTargetsForChecks = preferenceTargets.filter((target) =>
    favoriteTargetKeys.includes(target.scopeKey),
  );
  const displayedModels = combined ? (searching ? searchModels : favoriteModels) : targetModels;
  const combinedRelevantTargets = searching
    ? preferenceTargets
    : favoritesTab
      ? favoriteTargetsForChecks
      : [];
  const combinedStates = combinedRelevantTargets.map((target) => catalogs.get(target.catalogKey));
  const combinedPending = !prefsLoaded
    ? false
    : combinedStates.some((state) => state !== undefined && state.loading && !state.disconnected);
  const combinedFailedState = combinedStates.find(
    (state) =>
      state?.catalog !== undefined &&
      (state.catalog.status === "error" ||
        state.catalog.status === "stale" ||
        state.catalog.status === "unsupported"),
  );
  const combinedRefresh = () => {
    for (const state of combinedStates) {
      if (
        state?.catalog !== undefined &&
        (state.catalog.status === "ready" ||
          state.catalog.status === "partial" ||
          state.catalog.status === "stale" ||
          state.catalog.status === "error" ||
          state.catalog.status === "unsupported")
      )
        state.refresh();
    }
  };
  const combinedStatus =
    prefsFailure !== undefined
      ? "Could not load model preferences."
      : (combinedFailedState?.catalog?.message ?? undefined);
  const combinedRetry =
    prefsFailure !== undefined
      ? preferenceStore.retry
      : combinedFailedState !== undefined
        ? () => combinedFailedState.refresh()
        : undefined;
  const pickerLoading = combined
    ? (prefsFailure === undefined && !prefsLoaded) ||
      (displayedModels.length === 0 && combinedPending)
    : tabMenu.pickerLoading;
  const pickerStatus = combined ? combinedStatus : tabMenu.pickerStatus;
  const pickerRetry = combined ? combinedRetry : tabMenu.pickerRetry;
  const checking = combined
    ? combinedStates.some((state) => state?.refreshing === true)
    : tabMenu.refreshing;
  const onRefresh = combined ? combinedRefresh : tabMenu.refreshInventory;

  const currentKind = currentTarget?.option.kind;
  const currentSupportsThinking = currentKind !== undefined && supportsThinkingFor(currentKind);
  const currentSupportsVariants = currentKind !== undefined && supportsVariantsFor(currentKind);
  const currentMemory =
    currentTarget === undefined ? undefined : remembersFor(currentTarget, currentRow);
  const currentVariantMemory =
    currentMemory?.variant === undefined ? undefined : variantChoiceKey(currentMemory.variant);
  const showCurrentLevels = !browsing || searching || favoritesTab;
  const levels =
    showCurrentLevels &&
    thinkingEnabled &&
    (currentSupportsThinking || currentSupportsVariants) &&
    currentMenu.catalogUsable
      ? currentRow === undefined && currentChatCarries
        ? []
        : choiceValuesFor(currentKind, currentRow)
      : undefined;
  const level =
    showCurrentLevels && selection.thinking?.variant !== undefined
      ? variantChoiceKey(selection.thinking.variant)
      : showCurrentLevels
        ? (selection.thinking?.level ??
          (currentSupportsVariants ? currentVariantMemory : currentMemory?.level))
        : undefined;

  const highlightedRecord = highlight === null ? undefined : records.get(highlight);
  const highlighted = highlightedRecord?.model;
  const highlightedTarget = highlightedRecord?.target;
  const highlightMemory =
    highlightedTarget === undefined ? undefined : remembersFor(highlightedTarget, highlighted);
  const launchPreview = (() => {
    if (
      !thinkingEnabled ||
      highlighted === undefined ||
      highlightedTarget === undefined ||
      !highlightedRecord ||
      highlightedRecord.disabled ||
      highlightMemory === undefined ||
      (highlightedTarget.key === key &&
        currentRow !== undefined &&
        sameModelRef(highlighted, currentRow))
    )
      return null;
    const offered = choiceValuesFor(highlightedTarget.option.kind, highlighted);
    const levelValue = supportsVariantsFor(highlightedTarget.option.kind)
      ? variantChoiceKey(highlightMemory.variant)
      : (highlightMemory.level ?? undefined);
    return levelValue !== undefined && offered.includes(levelValue) && highlight !== null
      ? { key: highlight, level: levelValue }
      : null;
  })();

  const targetFor = (
    target: PickerTarget,
    model: { provider: string | null; id: string },
    levelValue: string | undefined,
  ): LaunchSelection => {
    const supportsVariants = supportsVariantsFor(target.option.kind);
    const supportsThinking = supportsThinkingFor(target.option.kind);
    const ref = { provider: model.provider, id: model.id };
    const rememberedVariant =
      supportsVariants && levelValue !== undefined
        ? { model: ref, variant: variantChoiceOf(levelValue) }
        : undefined;
    const rememberedLevel =
      supportsThinking && levelValue !== undefined ? { model: ref, level: levelValue } : undefined;
    const base =
      target.key === key
        ? selection
        : {
            ...target.option,
            model: "",
            expectedModel: undefined,
            thinking: undefined,
          };
    return {
      ...base,
      model: catalogLaunchModel(target.option, model) ?? "",
      expectedModel: { provider: model.provider, id: model.id },
      thinking: rememberedVariant ?? rememberedLevel,
    };
  };

  const commit = (target: LaunchSelection, reason: "model" | "level" = "model") => {
    onChange(target, reason);
    onCommit(target);
  };
  const unavailableRemembered = (
    target: PickerTarget,
    reported: {
      provider: string | null;
      id: string;
      name?: string;
      reasoningLevels?: string[] | undefined;
      variants?: string[] | undefined;
    },
    memory:
      | {
          model: { provider: string | null; id: string };
          level?: string | undefined;
          variant?: ChatVariantChoice | undefined;
        }
      | undefined,
  ): boolean => {
    if (memory === undefined) return false;
    const choice: ChatRememberedChoice = {
      level: memory.level ?? null,
      variant: memory.variant ?? null,
    };
    const variants = supportsVariantsFor(target.option.kind);
    const selected = variants
      ? choice.variant === null
        ? undefined
        : variantChoiceKey(choice.variant)
      : (choice.level ?? undefined);
    if (choice.level === null && choice.variant === null) return false;
    if (selected !== undefined && choiceValuesFor(target.option.kind, reported).includes(selected))
      return false;
    if (onRememberedThinkingUnavailable === undefined) return false;
    onRememberedThinkingUnavailable({
      model: { provider: reported.provider, id: reported.id },
      name: reported.name?.trim() || reported.id,
      choice,
    });
    return true;
  };

  const chooseRecord = (
    record: {
      target: PickerTarget;
      model: import("@corral/protocol/chat").ChatModel;
      disabled: boolean;
      key: string;
    },
    levelOverride?: string,
  ) => {
    if (record.disabled) return;
    const { target, model } = record;
    const option = target.option;
    if (levelOverride !== undefined) {
      commit(targetFor(target, model, levelOverride));
      return;
    }
    const chatCarries = chatCarriesModelFor(option.kind, thinkingEnabled);
    const supportsVariants = supportsVariantsFor(option.kind);
    const supportsThinking = supportsThinkingFor(option.kind);
    const base =
      target.key === key
        ? selection
        : { ...option, model: "", expectedModel: undefined, thinking: undefined };
    const ref = { provider: model.provider, id: model.id };
    if (chatCarries) {
      if (option.kind === "opencode" && model.provider === null) return;
      const offered = supportsVariants
        ? variantPickerKeys(model.variants)
        : supportsThinking
          ? (model.reasoningLevels ?? [])
          : [];
      const memory = remembersFor(target, model);
      const unavailable = unavailableRemembered(target, model, memory);
      const previewedVariant =
        launchPreview?.key === record.key && supportsVariants && launchPreview.level !== undefined
          ? variantChoiceOf(launchPreview.level)
          : undefined;
      const variant =
        previewedVariant ??
        (!unavailable &&
        memory?.variant !== undefined &&
        offered.includes(variantChoiceKey(memory.variant)!)
          ? memory.variant
          : undefined);
      if (variant !== undefined) {
        commit({
          ...base,
          model: "",
          expectedModel: ref,
          thinking: { model: ref, variant, remembered: true },
        });
        return;
      }
      const levelValue = supportsThinking
        ? unavailable
          ? undefined
          : launchPreview?.key === record.key
            ? launchPreview.level
            : (memory?.level ?? undefined)
        : undefined;
      commit({
        ...base,
        model: "",
        expectedModel: ref,
        thinking:
          levelValue === undefined
            ? undefined
            : { model: ref, level: levelValue, remembered: true },
      });
      return;
    }
    const memory = remembersFor(target, model);
    const unavailable = unavailableRemembered(target, model, memory);
    const value = catalogLaunchModel(option, model);
    if (value === undefined) return;
    const levelValue = unavailable
      ? null
      : launchPreview?.key === record.key
        ? launchPreview.level
        : (memory?.level ?? null);
    commit({
      ...base,
      model: value,
      expectedModel:
        thinkingEnabled && (option.kind === "pi" || option.kind === "claude") ? ref : undefined,
      thinking:
        levelValue !== undefined &&
        levelValue !== null &&
        (model.reasoningLevels ?? []).includes(levelValue)
          ? { model: ref, level: levelValue, remembered: true }
          : undefined,
    });
  };

  const browse = (next: string) => {
    interacted.current = true;
    setHighlight(null);
    if (next === browsedKey) return;
    setBrowsedKey(next);
  };

  const search = (next: string) => {
    if (next.trim() !== "") interacted.current = true;
    setQuery(next);
  };

  // Initial open resolves to Favorites once preferences arrive, unless no eligible favorite exists.
  const anyVisibleFavorite = prefsLoaded && favoriteTargetKeys.length > 0;
  useEffect(() => {
    if (interacted.current || initialResolved.current || !prefsLoaded) return;
    initialResolved.current = true;
    setBrowsedKey(anyVisibleFavorite ? FAVORITES_KEY : key);
  }, [prefsLoaded, anyVisibleFavorite, key]);

  // If the initial Favorites check finishes without a usable favorite, fall back to the current
  // target before the user interacts. Later refreshes never switch tabs.
  useEffect(() => {
    if (
      interacted.current ||
      browsedKey !== FAVORITES_KEY ||
      !prefsLoaded ||
      initialFavoritesChecked.current
    )
      return;
    const targetsWithFavorites = favoriteTargetsForChecks;
    if (targetsWithFavorites.length === 0) return;
    const states = targetsWithFavorites.map((target) => catalogs.get(target.catalogKey));
    if (states.some((state) => state === undefined)) return;
    if (states.some((state) => (state!.loading || state!.refreshing) && !state!.disconnected))
      return;
    initialFavoritesChecked.current = true;
    const usable = targetsWithFavorites.some((target) => {
      const state = catalogs.get(target.catalogKey);
      if (!catalogUsable(state)) return false;
      const policy = policyFor(target);
      return (state?.catalog?.models ?? []).some(
        (model) => modelVisible(policy, model) && isFavorite(policy, model),
      );
    });
    if (!usable) setBrowsedKey(key);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- the referenced values are the initial check's inputs; policyFor is derived from preferenceStore.
  }, [
    browsedKey,
    prefsLoaded,
    catalogs,
    favoriteTargetsForChecks,
    key,
    preferenceStore.state,
    preferenceStore.edits,
  ]);

  const selectedThinkingKey =
    browsing || selection.thinking === undefined
      ? undefined
      : currentSupportsVariants
        ? selection.thinking.variant === undefined
          ? undefined
          : variantChoiceKey(selection.thinking.variant)
        : selection.thinking.level;
  const selectedThinkingUnavailable =
    thinkingEnabled &&
    currentMenu.catalogUsable &&
    currentKind !== undefined &&
    currentRow !== undefined &&
    selectedThinkingKey !== undefined &&
    (currentSupportsVariants || currentRow.reasoningLevels !== undefined) &&
    !choiceValuesFor(currentKind, currentRow).includes(selectedThinkingKey);
  const statusTarget = highlightedTarget ?? currentTarget;
  const reasoningStatus = !thinkingEnabled
    ? "Thinking or a variant cannot be selected before launch for this agent."
    : statusTarget !== undefined && !catalogUsable(catalogs.get(statusTarget.catalogKey))
      ? supportsVariantsFor(statusTarget.option.kind)
        ? "Variants have not been confirmed."
        : "Reasoning levels have not been confirmed."
      : selectedThinkingUnavailable
        ? currentSupportsVariants
          ? "The selected variant is no longer available. Choose another variant."
          : "The selected thinking level is no longer available. Choose another level."
        : undefined;

  return (
    <ModelPicker
      ref={ref}
      focus={focus}
      title={title}
      anchor={anchor}
      restoreFocus={restoreFocus}
      instances={railInstances(targets)}
      instance={browsedKey}
      onInstance={browse}
      models={pickerLoading && combined ? [] : displayedModels}
      searchModels={searchModels}
      onSearch={search}
      onModel={(model) => {
        if (model === NATIVE_ROW_KEY) {
          commit({
            ...browseSelection,
            model: "",
            expectedModel: undefined,
            thinking: undefined,
          });
          return;
        }
        if (model === CURRENT_ROW_KEY) {
          commit(
            browsing
              ? { ...browseSelection, expectedModel: undefined, thinking: undefined }
              : selection,
          );
          return;
        }
        const record = records.get(model);
        if (record !== undefined) chooseRecord(record);
      }}
      onFavorite={(model) => {
        if (model === CURRENT_ROW_KEY) {
          const ref = currentRow
            ? { provider: currentRow.provider, id: currentRow.id }
            : (expectedRef ?? undefined);
          if (ref === undefined || currentTarget === undefined) return;
          const current = policyForPreferences(
            preferenceStore.state,
            preferenceStore.edits,
            currentTarget.scope,
          );
          void preferenceStore.mutate(currentTarget.scope, (policy) =>
            setModelFavorite(policy, ref, !isFavorite(current, ref)),
          );
          return;
        }
        const record = records.get(model);
        if (record === undefined) return;
        const current = policyForPreferences(
          preferenceStore.state,
          preferenceStore.edits,
          record.target.scope,
        );
        void preferenceStore.mutate(record.target.scope, (policy) =>
          setModelFavorite(policy, record.model, !isFavorite(current, record.model)),
        );
      }}
      previewLevel={launchPreview}
      onHighlightModel={setHighlight}
      levels={levels}
      levelTitle={currentSupportsVariants ? "Variant" : "Thinking"}
      levelLabel={currentSupportsVariants ? variantChoiceLabel : thinkingLevelLabel}
      level={level}
      onLevel={
        thinkingEnabled &&
        (currentSupportsThinking || currentSupportsVariants) &&
        currentMenu.catalogUsable &&
        currentRow !== undefined &&
        currentKind !== undefined &&
        choiceValuesFor(currentKind, currentRow).length > 0
          ? (levelValue) => {
              const model = { provider: currentRow.provider, id: currentRow.id };
              commit(
                {
                  ...selection,
                  thinking: currentSupportsVariants
                    ? { model, variant: variantChoiceOf(levelValue) }
                    : { model, level: levelValue },
                },
                "level",
              );
            }
          : undefined
      }
      onModelLevel={
        thinkingEnabled
          ? (modelKeyValue, levelValue) => {
              const record = records.get(modelKeyValue);
              if (record === undefined || record.disabled) return;
              commit(targetFor(record.target, record.model, levelValue));
            }
          : undefined
      }
      error={error}
      busy={busy}
      checking={checking}
      onRefresh={onRefresh}
      refreshHint={combined ? undefined : tabMenu.refreshHint}
      partial={combined ? false : tabMenu.partial}
      loading={pickerLoading}
      modelStatus={pickerStatus ?? (unconfirmedCurrent ? CHAT_MODEL_UNCONFIRMED : undefined)}
      onRetryStatus={
        pickerRetry ??
        (unconfirmedCurrent && pickerStatus === undefined ? () => tabCatalog?.refresh() : undefined)
      }
      reasoningStatus={reasoningStatus}
      footer={footer}
      onQuickChoice={(index) => {
        const native = options.filter((option) => option.profile === null)[index];
        if (native) browse(launchKey(native));
      }}
      onClose={onClose}
    />
  );
}
