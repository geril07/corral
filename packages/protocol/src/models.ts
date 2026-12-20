import { eventIterator } from "@orpc/contract";
import { z } from "zod";
import { authenticated } from "./auth.ts";
import {
  AgentCommandItem,
  AgentSkillItem,
  ChatModel,
  ChatModelRef,
  ChatRememberedChoice,
  ChatVariantChoice,
  type ChatModelRef as ModelRef,
} from "./chat.ts";
import { AcpAgentId, AgentKind } from "./config.ts";

export const MODEL_SELECTION_MEMORY = "models.selection.v1";
export const COMPOSER_COMMANDS = "composer.commands.v1";

export const ModelScope = z.object({
  kind: AgentKind,
  profileId: z.string().min(1).max(128).nullable(),
});
export type ModelScope = z.infer<typeof ModelScope>;

/** Stable across profile revisions and names; never shared between agent kinds. */
export function modelScopeKey(scope: ModelScope): string {
  return JSON.stringify({ kind: scope.kind, profileId: scope.profileId });
}
// Printable ASCII excluding `"` and `\`: safe to inline without JSON escaping or array allocation.
const PLAIN_MODEL_PART = /^[\u0020-\u0021\u0023-\u005b\u005d-\u007e]*$/;
export function modelKey(model: ModelRef): string {
  const { provider, id } = model;
  if (provider === null) {
    return PLAIN_MODEL_PART.test(id) ? `[null,"${id}"]` : JSON.stringify([provider, id]);
  }
  return PLAIN_MODEL_PART.test(provider) && PLAIN_MODEL_PART.test(id)
    ? `["${provider}","${id}"]`
    : JSON.stringify([provider, id]);
}

export const ModelRule = z.discriminatedUnion("type", [
  z.object({ type: z.literal("provider"), provider: z.string().min(1).max(512) }),
  z.object({
    type: z.literal("model"),
    provider: z.string().nullable(),
    id: z.string().min(1).max(512),
  }),
]);
export type ModelRule = z.infer<typeof ModelRule>;
export const ModelPolicy = z.object({
  mode: z.enum(["all", "allow"]),
  allow: z.array(ModelRule).max(10000),
  deny: z.array(ModelRule).max(10000),
  favorites: z.array(ChatModelRef).max(10000),
  providerOrder: z.array(z.string()).max(10000).default([]),
  modelOrder: z.array(ChatModelRef).max(10000).default([]),
});
export type ModelPolicy = z.infer<typeof ModelPolicy>;
export const ModelPreferences = z.object({
  scope: ModelScope,
  /** Opaque content revision, not a counter callers increment. Zero names an absent scope. */
  revision: z.number().int().nonnegative(),
  policy: ModelPolicy,
});
export type ModelPreferences = z.infer<typeof ModelPreferences>;

export function defaultModelPolicy(): ModelPolicy {
  return { mode: "all", allow: [], deny: [], favorites: [], providerOrder: [], modelOrder: [] };
}

/** Favorites keep their own order; ordinary models group by provider, then the configured order. */
export function orderModels<T extends ModelRef>(policy: ModelPolicy, models: readonly T[]): T[] {
  if (models.length <= 1) return models.slice();
  // With no configured order or favorites, group by first-seen provider in one pass without keying models.
  if (
    policy.favorites.length === 0 &&
    policy.providerOrder.length === 0 &&
    policy.modelOrder.length === 0
  ) {
    const groups = new Map<string | null, T[]>();
    for (const model of models) {
      let group = groups.get(model.provider);
      if (group === undefined) {
        group = [];
        groups.set(model.provider, group);
      }
      group.push(model);
    }
    if (groups.size <= 1) return models.slice();
    const result: T[] = [];
    for (const group of groups.values()) {
      for (const model of group) result.push(model);
    }
    return result;
  }
  const favorites = new Map<string, number>();
  for (let index = 0; index < policy.favorites.length; index++) {
    favorites.set(modelKey(policy.favorites[index]!), index);
  }
  const providers = new Map<string | null, number>();
  for (const provider of policy.providerOrder) {
    if (!providers.has(provider)) providers.set(provider, providers.size);
  }
  for (const model of models) {
    if (!providers.has(model.provider)) providers.set(model.provider, providers.size);
  }
  const order = new Map<string, number>();
  for (let index = 0; index < policy.modelOrder.length; index++) {
    order.set(modelKey(policy.modelOrder[index]!), index);
  }
  const decorated = models.map((model, index) => {
    const key = modelKey(model);
    return {
      model,
      favorite: favorites.get(key) ?? Infinity,
      provider: providers.get(model.provider)!,
      modelRank: order.get(key) ?? Infinity,
      index,
    };
  });
  decorated.sort((a, b) => {
    if (a.favorite !== b.favorite) return a.favorite - b.favorite;
    if (a.favorite !== Infinity) return a.index - b.index;
    if (a.provider !== b.provider) return a.provider - b.provider;
    if (a.modelRank !== b.modelRank) return a.modelRank - b.modelRank;
    return a.index - b.index;
  });
  return decorated.map((entry) => entry.model);
}
export function matchesModel(rule: ModelRule, model: ModelRef): boolean {
  return rule.provider === model.provider && (rule.type === "provider" || rule.id === model.id);
}
export function modelVisible(policy: ModelPolicy, model: ModelRef): boolean {
  return (
    !policy.deny.some((rule) => matchesModel(rule, model)) &&
    (policy.mode === "all" || policy.allow.some((rule) => matchesModel(rule, model)))
  );
}
export function providerDenied(policy: ModelPolicy, provider: string | null): boolean {
  return policy.deny.some((rule) => rule.type === "provider" && rule.provider === provider);
}
export function setModelVisible(
  policy: ModelPolicy,
  model: ModelRef,
  visible: boolean,
): ModelPolicy {
  const exact = (rule: ModelRule) => rule.type === "model" && matchesModel(rule, model);
  const rule: ModelRule = { type: "model", provider: model.provider, id: model.id };
  return {
    ...policy,
    allow:
      visible && policy.mode === "allow" && !policy.allow.some((r) => matchesModel(r, model))
        ? [...policy.allow, rule]
        : policy.allow,
    deny: visible
      ? policy.deny.filter((r) => !exact(r))
      : [...policy.deny.filter((r) => !exact(r)), rule],
  };
}
export function setProviderVisible(
  policy: ModelPolicy,
  provider: string,
  visible: boolean,
): ModelPolicy {
  return {
    ...policy,
    allow:
      visible &&
      policy.mode === "allow" &&
      !policy.allow.some((r) => r.type === "provider" && r.provider === provider)
        ? [...policy.allow, { type: "provider", provider }]
        : policy.allow,
    deny: visible
      ? policy.deny.filter((r) => r.provider !== provider)
      : [
          ...policy.deny.filter((r) => !(r.type === "provider" && r.provider === provider)),
          { type: "provider", provider },
        ],
  };
}
/** Set individual visibility for the reported inventory; never creates a whole-provider rule. */
export function setModelsVisible(
  policy: ModelPolicy,
  models: readonly ModelRef[],
  visible: boolean,
): ModelPolicy {
  return models.reduce((next, model) => setModelVisible(next, model, visible), policy);
}
/**
 * Switch the default for unreported models while preserving every reported row's on/off state
 * and existing whole-provider rules. Exclusions always win; provider inclusions stay saved.
 */
export function setModelMode(
  policy: ModelPolicy,
  mode: ModelPolicy["mode"],
  models: readonly ModelRef[],
): ModelPolicy {
  if (policy.mode === mode) return policy;
  let next: ModelPolicy = { ...policy, mode };
  for (const model of models) {
    const visible = modelVisible(policy, model);
    if (visible) {
      if (!next.allow.some((rule) => matchesModel(rule, model)))
        next = {
          ...next,
          allow: [...next.allow, { type: "model", provider: model.provider, id: model.id }],
        };
    } else if (!next.deny.some((rule) => matchesModel(rule, model))) {
      next = {
        ...next,
        deny: [...next.deny, { type: "model", provider: model.provider, id: model.id }],
      };
    }
  }
  return next;
}
export function setModelFavorite(
  policy: ModelPolicy,
  model: ModelRef,
  favorite: boolean,
): ModelPolicy {
  const key = modelKey(model);
  const present = policy.favorites.some((m) => modelKey(m) === key);
  const base =
    favorite && !modelVisible(policy, model) ? setModelVisible(policy, model, true) : policy;
  if (favorite === present) return base;
  return {
    ...base,
    favorites: favorite
      ? [...base.favorites, { provider: model.provider, id: model.id }]
      : base.favorites.filter((m) => modelKey(m) !== key),
  };
}
export function toggleModelFavorite(policy: ModelPolicy, model: ModelRef): ModelPolicy {
  const key = modelKey(model);
  return setModelFavorite(policy, model, !policy.favorites.some((m) => modelKey(m) === key));
}
/** Target order of the settings list and the model picker rail, shared per server. */
export const ModelTargetOrder = z.object({
  /** Opaque content revision; zero names an empty saved order. */
  revision: z.number().int().nonnegative(),
  order: z.array(ModelScope).max(1000),
});
export type ModelTargetOrder = z.infer<typeof ModelTargetOrder>;

/** No client-supplied filesystem path or environment; context names an existing project/task. */
export const ModelContext = z.object({
  projectId: z.string().min(1).optional(),
  taskId: z.string().min(1).optional(),
});
export type ModelContext = z.infer<typeof ModelContext>;
export const CATALOG_PROGRESS = "models.progress.v1";
export const ModelCatalogInput = z.object({
  scope: ModelScope,
  context: ModelContext,
  /** A configured `acpAgents.<id>` entry, for its own remembered choices. */
  acpAgentId: AcpAgentId.optional(),
  expectedProfileRevision: z.string().optional(),
  refresh: z.boolean().optional(),
  /** Opt into a saved snapshot followed by an ordinary catalog read for the outcome. */
  interim: z.boolean().optional(),
});
export type ModelCatalogInput = z.infer<typeof ModelCatalogInput>;
export const ModelCatalog = z.object({
  /** A check is under way. Only ready and partial rows can be chosen, even while retrying. */
  checking: z.boolean().optional(),
  models: z.array(ChatModel),
  status: z.enum(["ready", "partial", "stale", "error", "unsupported"]),
  fetchedAt: z.number().nullable(),
  message: z.string().nullable(),
  rememberedThinking: z
    .array(
      z.object({
        model: ChatModelRef,
        level: z.string().min(1).optional(),
        variant: ChatVariantChoice.optional(),
      }),
    )
    .optional(),
});
export type ModelCatalog = z.infer<typeof ModelCatalog>;

export const CommandsCatalogInput = z.object({
  scope: ModelScope,
  context: ModelContext,
  acpAgentId: AcpAgentId.optional(),
  expectedProfileRevision: z.string().optional(),
  refresh: z.boolean().optional(),
  /** Opt into a saved snapshot followed by an ordinary catalog read for the outcome. */
  interim: z.boolean().optional(),
});
export type CommandsCatalogInput = z.infer<typeof CommandsCatalogInput>;

export const CommandsCatalog = z.object({
  checking: z.boolean().optional(),
  status: z.enum(["ready", "partial", "stale", "error", "unsupported"]),
  fetchedAt: z.number().nullable(),
  message: z.string().nullable().optional(),
  commands: z.array(AgentCommandItem),
  skills: z.array(AgentSkillItem),
});
export type CommandsCatalog = z.infer<typeof CommandsCatalog>;

/**
 * The complete identity of an explicitly selected model: which agent and configured profile or
 * ACP entry, its provider and its id. `profileRevision` is the revision the user chose, so a later
 * profile edit is visible as an unavailable remembered selection rather than silently replaced.
 */
export const ModelSelectionTarget = z.object({
  kind: AgentKind,
  profileId: z.string().min(1).max(128).nullable().default(null),
  profileRevision: z.string().min(1).nullable().default(null),
  acpAgentId: AcpAgentId.nullable().optional(),
  model: ChatModelRef,
});
export type ModelSelectionTarget = z.infer<typeof ModelSelectionTarget>;

/** The shared last-explicitly-selected model, with its model's remembered thinking preference. */
export const ModelMemory = z.object({
  target: ModelSelectionTarget,
  thinking: ChatRememberedChoice,
});
export type ModelMemory = z.infer<typeof ModelMemory>;

/** An explicit thinking preference for one agent/profile/provider/model combination. */
export const ModelThinkingPreference = z.object({
  scope: ModelScope,
  acpAgentId: AcpAgentId.optional(),
  model: ChatModelRef,
  /** `{level:null,variant:null}` explicitly selects the native default. */
  choice: ChatRememberedChoice,
});
export type ModelThinkingPreference = z.infer<typeof ModelThinkingPreference>;

/**
 * An explicit selection write. A model selection and a thinking change travel separately so a
 * thinking-only change never replaces the remembered model.
 */
export const ModelMemoryWrite = z
  .object({
    target: ModelSelectionTarget.optional(),
    thinking: ModelThinkingPreference.optional(),
  })
  .refine((value) => value.target !== undefined || value.thinking !== undefined, {
    message: "a memory write needs a model or a thinking choice",
  });
export type ModelMemoryWrite = z.infer<typeof ModelMemoryWrite>;

export const modelsContract = {
  watch: authenticated.output(eventIterator(z.array(ModelPreferences))),
  save: authenticated
    .input(ModelPreferences)
    .output(ModelPreferences)
    .errors({
      MODEL_PREFERENCES_CHANGED: { status: 409 },
      MODEL_PREFERENCES_CONFIG_INVALID: { status: 422 },
    }),
  targetOrder: authenticated.output(ModelTargetOrder),
  saveTargetOrder: authenticated
    .input(
      z.object({
        revision: z.number().int().nonnegative(),
        order: z.array(ModelScope).max(1000),
      }),
    )
    .output(ModelTargetOrder)
    .errors({
      MODEL_PREFERENCES_CHANGED: { status: 409 },
      MODEL_PREFERENCES_CONFIG_INVALID: { status: 422 },
    }),
  catalog: authenticated.input(ModelCatalogInput).output(ModelCatalog),
  /** The remembered level or variant a plain model click would use, before the click. */
  thinking: authenticated
    .input(z.object({ scope: ModelScope, acpAgentId: AcpAgentId.optional(), model: ChatModelRef }))
    .output(ChatRememberedChoice),
  /** The server-shared last explicit model selection and its model's thinking preference. */
  memory: authenticated.output(eventIterator(z.array(ModelMemory))),
  /** Records an explicit model selection and/or thinking preference without launching anything. */
  select: authenticated.input(ModelMemoryWrite).output(z.array(ModelMemory)),
};
