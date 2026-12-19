import type { ChatModel, ChatModelRef } from "@corral/protocol/chat";
import {
  modelKey,
  modelScopeKey,
  modelVisible,
  type ModelPolicy,
  type ModelScope,
} from "@corral/protocol/models";
import type { PickerInstance, RailItem } from "../../common/ui/index.ts";
import { launchKey, launchName, launchScope, type LaunchSelection } from "./launch-choice.ts";

export const FAVORITES_KEY = "favorites";

export interface PickerTarget {
  key: string;
  scope: ModelScope;
  scopeKey: string;
  /** Catalog identity; configured ACP entries share a scope but not a catalog. */
  catalogKey: string;
  option: LaunchSelection;
  instance: Pick<PickerInstance, "name" | "kind" | "badge">;
}

export function pickerTargets(
  options: readonly LaunchSelection[],
  instances: readonly PickerInstance[],
): PickerTarget[] {
  return options.map((option, index) => {
    const instance = instances[index] ?? {
      key: launchKey(option),
      kind: option.kind,
      name: launchName(option),
    };
    const scope = launchScope(option);
    const scopeKey = modelScopeKey(scope);
    return {
      key: launchKey(option),
      scope,
      scopeKey,
      catalogKey: option.acpAgent ? `${scopeKey}#acp:${option.acpAgent.id}` : scopeKey,
      option,
      instance: {
        name: instance.name,
        kind: instance.kind,
        ...(instance.badge === undefined ? {} : { badge: instance.badge }),
      },
    };
  });
}

export function railInstances(targets: readonly PickerTarget[]): RailItem[] {
  return [
    { key: FAVORITES_KEY, kind: "favorites", name: "Favorites" },
    ...targets.map((target) => ({
      key: target.key,
      kind: target.instance.kind,
      name: target.instance.name,
      ...(target.instance.badge === undefined ? {} : { badge: target.instance.badge }),
    })),
  ];
}

export function pickerModelKey(scopeKey: string, model: ChatModelRef): string {
  return JSON.stringify([scopeKey, model.provider, model.id]);
}

export function favoriteKeySet(policy: ModelPolicy): ReadonlySet<string> {
  if (policy.favorites.length === 0) return EMPTY_FAVORITES;
  const set = new Set<string>();
  for (const favorite of policy.favorites) set.add(modelKey(favorite));
  return set;
}

const EMPTY_FAVORITES: ReadonlySet<string> = new Set();

export function isFavorite(policy: ModelPolicy, model: ChatModelRef): boolean {
  if (policy.favorites.length === 0) return false;
  const key = modelKey(model);
  return policy.favorites.some((favorite) => modelKey(favorite) === key);
}

export function favoriteRows(policy: ModelPolicy, models: readonly ChatModel[]): ChatModel[] {
  if (policy.favorites.length === 0 || models.length === 0) return [];
  const favorites = new Map<string, number>();
  for (let index = 0; index < policy.favorites.length; index++) {
    favorites.set(modelKey(policy.favorites[index]!), index);
  }
  const matched: { model: ChatModel; rank: number }[] = [];
  for (const model of models) {
    if (!modelVisible(policy, model)) continue;
    const rank = favorites.get(modelKey(model));
    if (rank !== undefined) matched.push({ model, rank });
  }
  matched.sort((a, b) => a.rank - b.rank);
  return matched.map((entry) => entry.model);
}

export function hasVisibleFavorite(policy: ModelPolicy): boolean {
  return policy.favorites.some((favorite) => modelVisible(policy, favorite));
}

export function visibleTargetModels(
  policy: ModelPolicy,
  models: readonly ChatModel[],
): ChatModel[] {
  return models.filter((model) => modelVisible(policy, model));
}

export function sameModelRef(
  left: { provider: string | null; id: string },
  right: { provider: string | null; id: string },
): boolean {
  return left.provider === right.provider && left.id === right.id;
}
