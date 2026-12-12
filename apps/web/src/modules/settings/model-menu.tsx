import type { ModelCatalogInput } from "@corral/protocol/models";
import { modelKey, modelVisible, orderModels } from "@corral/protocol/models";
import { useModelCatalog, useModelPreferences, type KnownModelCatalog } from "./model-catalog.ts";

/** One visibility projection for creation, add-agent and live chat. Current selection is not written. */
export function useModelMenu(input: ModelCatalogInput, known?: KnownModelCatalog) {
  const preferences = useModelPreferences(input.scope);
  const inventory = useModelCatalog(input, true, known);
  const all = inventory.catalog?.models ?? [];
  const favorite = (model: { provider: string | null; id: string }) =>
    preferences.policy.favorites.some((f) => modelKey(f) === modelKey(model));
  const models = preferences.loaded
    ? orderModels(
        preferences.policy,
        all.filter((model) => modelVisible(preferences.policy, model)),
      )
    : [];
  const unavailable = preferences.failure
    ? "Could not load model preferences."
    : inventory.disconnected
      ? "Disconnected. Reconnect to load models."
      : undefined;
  const catalogStatus = inventory.catalog?.status;
  const partial = catalogStatus === "partial";
  const hasInventory = all.length > 0;
  const refreshable =
    !known && !unavailable && hasInventory && (catalogStatus === "ready" || partial);
  const catalogRetry =
    !inventory.disconnected &&
    (catalogStatus === "error" || catalogStatus === "stale" || (partial && !hasInventory))
      ? inventory.refresh
      : undefined;
  return {
    ...inventory,
    all,
    models,
    preferences,
    favorite,
    pickerLoading: !unavailable && (!preferences.loaded || inventory.loading),
    partial: !unavailable && partial && !hasInventory,
    refreshInventory: refreshable ? inventory.refresh : undefined,
    refreshHint: partial ? (inventory.catalog?.message ?? undefined) : undefined,
    pickerStatus:
      unavailable ??
      (inventory.catalog?.status === "error" ||
      inventory.catalog?.status === "unsupported" ||
      inventory.catalog?.status === "stale" ||
      (partial && !hasInventory)
        ? (inventory.catalog?.message ?? undefined)
        : undefined),
    pickerRetry: preferences.failure ? preferences.retry : catalogRetry,
  };
}
