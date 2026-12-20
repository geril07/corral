import type { ChatModel, ChatModelRef } from "@corral/protocol/chat";
import {
  modelKey,
  modelVisible,
  orderModels,
  type ModelCatalog,
  type ModelPolicy,
} from "@corral/protocol/models";
import type { PickerModel } from "../../common/ui/index.ts";
import type { ModelCatalogState } from "../settings/index.ts";
import {
  CONFIGURED_DEFAULT,
  modelDisplayName,
  syntheticCurrentRowDetail,
} from "./launch-choice.ts";
import { isFavorite, type PickerTarget } from "./picker-favorites.ts";

export { syntheticCurrentRowDetail };

/** True when a catalog has confirmed, usable model inventory. */
export function catalogUsable(state: ModelCatalogState | undefined): boolean {
  const status = state?.catalog?.status;
  return status === "ready" || status === "partial";
}

/** True when a catalog has settled without error or staleness (including unsupported/known). */
export function catalogReady(state: ModelCatalogState | undefined): boolean {
  const catalog = state?.catalog;
  return catalog !== undefined && catalog.status !== "error" && catalog.status !== "stale";
}

/** True when cached rows from this catalog must be disabled because the catalog is stale or errored. */
export function catalogRowsDisabled(state: ModelCatalogState | undefined): boolean {
  const status = state?.catalog?.status;
  return status === "stale" || status === "error";
}

export interface TargetMenuState {
  readonly all: readonly ChatModel[];
  readonly models: readonly ChatModel[];
  readonly favorite: (model: ChatModelRef) => boolean;
  readonly catalog: ModelCatalog | undefined;
  readonly catalogReady: boolean;
  readonly catalogUsable: boolean;
  readonly catalogRowsDisabled: boolean;
  readonly pickerLoading: boolean;
  readonly partial: boolean;
  readonly refreshInventory: (() => void) | undefined;
  readonly refreshHint: string | undefined;
  readonly pickerStatus: string | undefined;
  readonly pickerRetry: (() => void) | undefined;
  readonly refreshing: boolean;
  readonly disconnected: boolean;
}

/**
 * Shared catalog-to-menu adapter for both `AgentLaunchPicker` and `ChatChoiceDialog`.
 * Keeps `catalogReady`, `catalogUsable`, stale/error disabling, loading, and retry copy identical.
 */
export function menuStateFor(
  catalogState: ModelCatalogState | undefined,
  policy: ModelPolicy,
  loaded: boolean,
  failure: unknown,
  disconnected: boolean,
  retryPreferences: () => void,
): TargetMenuState {
  const catalog = catalogState?.catalog;
  const all = catalog?.models ?? [];
  const favorite = (model: ChatModelRef) => isFavorite(policy, model);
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
    catalogReady: catalogReady(catalogState),
    catalogUsable: catalogUsable(catalogState),
    catalogRowsDisabled: catalogRowsDisabled(catalogState),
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

/** Shared status, loading, retry and refresh state for the combined Favorites and Search views. */
export function combinedCatalogViewState(options: {
  states: readonly (ModelCatalogState | undefined)[];
  prefsLoaded: boolean;
  prefsFailure: unknown;
  retryPreferences: () => void;
  displayedCount: number;
  extraStatus?: string | undefined;
}) {
  const { states, prefsLoaded, prefsFailure, retryPreferences, displayedCount, extraStatus } =
    options;
  const refreshableStates = states.filter(
    (state): state is ModelCatalogState =>
      state !== undefined &&
      !state.known &&
      !state.disconnected &&
      state.catalog !== undefined &&
      (state.catalog.status === "ready" ||
        state.catalog.status === "partial" ||
        state.catalog.status === "stale" ||
        state.catalog.status === "error" ||
        state.catalog.status === "unsupported"),
  );
  const pending =
    prefsLoaded &&
    states.some((state) => state !== undefined && state.loading && !state.disconnected);
  const failedState = states.find(
    (state) =>
      state?.catalog !== undefined &&
      (state.catalog.status === "error" ||
        state.catalog.status === "stale" ||
        state.catalog.status === "unsupported"),
  );
  const status =
    prefsFailure !== undefined
      ? "Could not load model preferences."
      : (failedState?.catalog?.message ?? extraStatus);
  const retry =
    prefsFailure !== undefined
      ? retryPreferences
      : failedState !== undefined
        ? () => failedState.refresh()
        : undefined;
  const refresh =
    refreshableStates.length > 0
      ? () => {
          for (const state of refreshableStates) state.refresh();
        }
      : undefined;
  return {
    loading: (prefsFailure === undefined && !prefsLoaded) || (displayedCount === 0 && pending),
    status,
    retry,
    checking: states.some((state) => state?.refreshing === true),
    onRefresh: refresh,
  };
}

/** Shared catalog-model row builder used by both launch and chat pickers. */
export function buildPickerModelRow(options: {
  key: string;
  target: PickerTarget;
  model: ChatModel;
  disabled: boolean;
  favorites: ReadonlySet<string>;
  current: boolean;
  isDefault: boolean;
  levels: string[] | undefined;
  variants: boolean;
  levelLabel: (value: string) => string;
}): PickerModel {
  const { key, target, model, disabled, favorites, current, isDefault, levels, variants } = options;
  return {
    key,
    source: target.instance,
    name: modelDisplayName(model),
    provider: model.provider ?? undefined,
    providerName: model.providerName,
    searchText: model.id,
    disabled,
    favorite: favorites.has(modelKey(model)),
    current,
    default: isDefault,
    levels,
    levelTitle: variants ? "Variant" : "Thinking",
    levelLabel: options.levelLabel,
  };
}

/** Shared native-defaults fallback row when a target's catalog is empty or stale/errored. */
export function nativeDefaultsRow(options: {
  key: string;
  source?: PickerTarget["instance"] | undefined;
  disabled: boolean;
}): PickerModel {
  return {
    key: options.key,
    ...(options.source === undefined ? {} : { source: options.source }),
    name: CONFIGURED_DEFAULT,
    detail: "Native defaults",
    disabled: options.disabled,
  };
}
