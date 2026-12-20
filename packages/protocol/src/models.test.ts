import { expect, test } from "vite-plus/test";
import {
  defaultModelPolicy,
  modelKey,
  modelScopeKey,
  modelVisible,
  orderModels,
  setModelFavorite,
  setModelMode,
  setModelVisible,
  setModelsVisible,
  setProviderVisible,
  toggleModelFavorite,
} from "./models.ts";

const one = { provider: "one", id: "a" };
const sibling = { provider: "one", id: "future" };
const other = { provider: "two", id: "a" };

test("provider allow rules include future models; exact model rules do not", () => {
  const empty = { ...defaultModelPolicy(), mode: "allow" as const };
  expect(modelVisible(empty, one)).toBe(false);
  const exact = setModelVisible(empty, one, true);
  expect(modelVisible(exact, one)).toBe(true);
  expect(modelVisible(exact, sibling)).toBe(false);
  expect(modelVisible(exact, other)).toBe(false);
  const provider = setProviderVisible(empty, "one", true);
  expect(modelVisible(provider, sibling)).toBe(true);
  expect(modelVisible(provider, other)).toBe(false);
});

test("provider and model exclusions win; favorites never bypass visibility", () => {
  let policy = setProviderVisible(defaultModelPolicy(), "one", false);
  policy = setModelVisible(policy, one, true);
  policy = toggleModelFavorite(policy, one);
  expect(policy.favorites).toEqual([one]);
  expect(modelVisible(policy, one)).toBe(false);
  expect(modelVisible(policy, sibling)).toBe(false);
  expect(modelVisible(policy, other)).toBe(true);
  policy = setProviderVisible(policy, "one", true);
  policy = setModelVisible(policy, one, false);
  expect(modelVisible(policy, one)).toBe(false);
  expect(modelVisible(policy, sibling)).toBe(true);
});

test("changing the visibility mode preserves every reported row's on/off state", () => {
  const policy = setModelVisible(defaultModelPolicy(), one, false);
  const allow = setModelMode(policy, "allow", [one, sibling, other]);
  expect(modelVisible(allow, one)).toBe(false);
  expect(modelVisible(allow, sibling)).toBe(true);
  expect(modelVisible(allow, other)).toBe(true);
  const withFuture = { provider: "one", id: "future-after-switch" };
  expect(modelVisible(allow, withFuture)).toBe(false);
  const back = setModelMode(allow, "all", [one, sibling, other]);
  expect(modelVisible(back, one)).toBe(false);
  expect(modelVisible(back, sibling)).toBe(true);
  expect(modelVisible(back, other)).toBe(true);
  expect(modelVisible(back, withFuture)).toBe(true);
  const blocked = setProviderVisible(allow, "two", false);
  expect(modelVisible(blocked, other)).toBe(false);
  expect(blocked.deny).toContainEqual({ type: "provider", provider: "two" });
});

test("setting individual visibility never creates a whole-provider rule", () => {
  const empty = { ...defaultModelPolicy(), mode: "allow" as const };
  const shown = setModelsVisible(empty, [one, sibling], true);
  expect(partitionRules(shown.allow)).toEqual({
    provider: [],
    model: [one, sibling],
  });
  expect(shown.deny).toEqual([]);
});

function partitionRules(rules: readonly import("./models.ts").ModelRule[]) {
  return {
    provider: rules.flatMap((rule) => (rule.type === "provider" ? [rule.provider] : [])),
    model: rules.flatMap((rule) =>
      rule.type === "model" ? [{ provider: rule.provider, id: rule.id }] : [],
    ),
  };
}

test("setting a favorite is idempotent so conflicts can retry the intended state", () => {
  const favorited = setModelFavorite(defaultModelPolicy(), one, true);
  expect(setModelFavorite(favorited, one, true)).toBe(favorited);
  expect(setModelFavorite(favorited, one, false).favorites).toEqual([]);
});

test("starring a hidden or allowlist-excluded model automatically enables it", () => {
  const denied = setModelVisible(defaultModelPolicy(), one, false);
  expect(modelVisible(denied, one)).toBe(false);
  const starredDenied = setModelFavorite(denied, one, true);
  expect(modelVisible(starredDenied, one)).toBe(true);
  expect(starredDenied.favorites).toEqual([one]);

  const allowEmpty = { ...defaultModelPolicy(), mode: "allow" as const };
  expect(modelVisible(allowEmpty, one)).toBe(false);
  const starredAllowed = setModelFavorite(allowEmpty, one, true);
  expect(modelVisible(starredAllowed, one)).toBe(true);
  expect(starredAllowed.favorites).toEqual([one]);
});

test("bulk show clears provider/model exclusions, not other providers or favorites", () => {
  let policy = setModelVisible(defaultModelPolicy(), other, false);
  policy = setModelVisible(policy, one, false);
  policy = setProviderVisible(policy, "one", false);
  const shown = setProviderVisible(policy, "one", true);
  expect(modelVisible(shown, one)).toBe(true);
  expect(modelVisible(shown, other)).toBe(false);
});

test("identities do not collide on delimiters, null providers, or same-id profiles of another tool", () => {
  expect(modelKey({ provider: "a/b", id: "c" })).not.toBe(modelKey({ provider: "a", id: "b/c" }));
  expect(modelKey({ provider: null, id: "a" })).not.toBe(modelKey({ provider: "null", id: "a" }));
  expect(modelScopeKey({ kind: "pi", profileId: "work" })).not.toBe(
    modelScopeKey({ kind: "opencode", profileId: "work" }),
  );
  expect(modelScopeKey({ kind: "pi", profileId: null })).not.toBe(
    modelScopeKey({ kind: "pi", profileId: "null" }),
  );
  for (const ref of [
    { provider: null, id: "plain-model:1/2@3+4_5.6" },
    { provider: "openrouter", id: "deepseek/deepseek-v4-pro" },
    { provider: 'weird"quote', id: "back\\slash" },
    { provider: "ctrl\nchar", id: "tab\there" },
    { provider: "unicode-λ", id: "模型" },
  ]) {
    expect(modelKey(ref)).toBe(JSON.stringify([ref.provider, ref.id]));
  }
});

test("favorite order is independent of provider and ordinary model ordering", () => {
  const native = { provider: null, id: "native" };
  const policy = {
    ...defaultModelPolicy(),
    favorites: [other, one],
    providerOrder: ["two", "one"],
    modelOrder: [sibling, one],
  };
  const remaining = { provider: "two", id: "ordinary" };
  expect(orderModels(policy, [one, sibling, native, remaining, other])).toEqual([
    other,
    one,
    remaining,
    sibling,
    native,
  ]);
  expect(orderModels({ ...policy, favorites: [] }, [one, sibling, other])).toEqual([
    other,
    sibling,
    one,
  ]);
});

test("unlisted models stay in reported order within first-seen provider groups", () => {
  const unlisted = { provider: "new", id: "new" };
  const missing = { provider: "missing", id: "remembered" };
  const policy = { ...defaultModelPolicy(), modelOrder: [missing] };
  expect(orderModels(policy, [one, other, sibling, unlisted])).toEqual([
    one,
    sibling,
    other,
    unlisted,
  ]);
  expect(policy.modelOrder).toEqual([missing]);
  expect(orderModels(defaultModelPolicy(), [one, other, sibling, unlisted])).toEqual([
    one,
    sibling,
    other,
    unlisted,
  ]);
  expect(orderModels(defaultModelPolicy(), [one, sibling])).toEqual([one, sibling]);
});
