import type {
  AcpAgentDefinition,
  AgentSettings,
  LaunchProfile,
  ResolvedTaskSettings,
} from "@corral/protocol/config";
import type { ChatModelRef, ChatRememberedChoice } from "@corral/protocol/chat";
import {
  modelVisible,
  orderModels,
  type ModelCatalog,
  type ModelMemory,
  type ModelPolicy,
  type ModelSelectionTarget,
  type ModelThinkingPreference,
} from "@corral/protocol/models";
import {
  catalogLaunchModel,
  defaultLaunch,
  launchModel,
  supportsModel,
  type LaunchSelection,
  type LaunchThinking,
} from "./launch-choice.ts";

/**
 * Whether the project layer explicitly named any launch field. A project that only overrides
 * workspace or branch settings inherits its launch from shared memory and the global defaults.
 */
export function projectLaunchConfigured(settings: ResolvedTaskSettings, project: unknown): boolean {
  if (project === undefined || project === null) return false;
  return (
    settings.agent.source === "project" ||
    settings.profile.source === "project" ||
    settings.model.source === "project"
  );
}

/** The complete model reference a launch selection names, including native provider-qualified ids. */
export function launchModelRef(
  selection: Pick<LaunchSelection, "kind" | "profile" | "model" | "expectedModel">,
  explicit?: ChatModelRef,
): ChatModelRef | undefined {
  if (explicit !== undefined) return { provider: explicit.provider, id: explicit.id };
  if (selection.expectedModel !== undefined)
    return { provider: selection.expectedModel.provider, id: selection.expectedModel.id };
  if (!supportsModel(selection.kind)) return undefined;
  const raw = launchModel(selection);
  if (raw === undefined) return undefined;
  if (selection.kind === "pi" && !selection.profile?.provider) {
    const slash = raw.indexOf("/");
    if (slash > 0 && slash < raw.length - 1)
      return { provider: raw.slice(0, slash), id: raw.slice(slash + 1) };
  }
  return { provider: selection.profile?.provider ?? null, id: raw };
}

export function launchModelTarget(
  selection: LaunchSelection,
  explicit?: ChatModelRef,
): ModelSelectionTarget | undefined {
  const model = launchModelRef(selection, explicit);
  if (model === undefined) return undefined;
  if (selection.kind === "acp" && selection.acpAgent == null) return undefined;
  return {
    kind: selection.kind,
    profileId: selection.profile?.id ?? null,
    profileRevision: selection.profile?.revision ?? null,
    ...(selection.kind === "acp" && selection.acpAgent
      ? { acpAgentId: selection.acpAgent.id }
      : {}),
    model,
  };
}

export function launchThinkingChoice(thinking: LaunchThinking): ChatRememberedChoice {
  if (thinking.variant !== undefined) return { level: null, variant: thinking.variant };
  return { level: thinking.level ?? null, variant: null };
}

export function launchThinkingPreference(
  selection: LaunchSelection,
  thinking: LaunchThinking,
): ModelThinkingPreference | undefined {
  const model = launchModelRef(selection, thinking.model);
  if (model === undefined) return undefined;
  return {
    scope: { kind: selection.kind, profileId: selection.profile?.id ?? null },
    ...(selection.kind === "acp" && selection.acpAgent
      ? { acpAgentId: selection.acpAgent.id }
      : {}),
    model,
    choice: launchThinkingChoice(thinking),
  };
}

function rememberedThinking(
  model: ChatModelRef,
  choice: ChatRememberedChoice,
): LaunchThinking | undefined {
  if (choice.level !== null && choice.level !== "")
    return { model, level: choice.level, remembered: true };
  if (choice.variant !== null) return { model, variant: choice.variant, remembered: true };
  return undefined;
}

/**
 * The launch a remembered model target names, preserving its recorded profile revision and
 * thinking preference so a changed or disabled profile stays visible as unavailable.
 */
export function rememberedLaunchSelection(
  memory: ModelMemory,
  profiles: readonly LaunchProfile[],
  acpAgents: Readonly<Record<string, AcpAgentDefinition>> = {},
): LaunchSelection {
  const { target } = memory;
  const currentProfile =
    target.profileId === null
      ? undefined
      : profiles.find((candidate) => candidate.id === target.profileId);
  const profile =
    target.profileId === null
      ? null
      : {
          id: target.profileId,
          name: currentProfile?.name ?? target.profileId,
          revision: target.profileRevision ?? currentProfile?.revision ?? "",
          model: currentProfile?.model ?? null,
          provider: currentProfile?.provider ?? null,
        };
  const acpAgent =
    target.kind !== "acp"
      ? undefined
      : target.acpAgentId == null
        ? null
        : {
            id: target.acpAgentId,
            label: acpAgents[target.acpAgentId]?.label ?? target.acpAgentId,
          };
  const base: LaunchSelection = {
    kind: target.kind,
    profile,
    ...(acpAgent === undefined ? {} : { acpAgent }),
    model: "",
    expectedModel: target.model,
  };
  const chatCarriesModel =
    target.kind === "opencode" || target.kind === "antigravity" || target.kind === "acp";
  const raw = chatCarriesModel
    ? ""
    : (catalogLaunchModel(base, target.model) ??
      (!supportsModel(target.kind)
        ? ""
        : target.model.provider === null
          ? target.model.id
          : `${target.model.provider}/${target.model.id}`));
  const thinking = rememberedThinking(target.model, memory.thinking);
  return {
    ...base,
    model: raw,
    ...(thinking === undefined ? {} : { thinking }),
  };
}

/** Resolves a new task's launch in the agreed precedence order. */
export function resolveNewTaskLaunch(options: {
  settings: ResolvedTaskSettings;
  projectTemplate?: unknown;
  profiles: readonly LaunchProfile[];
  agents: AgentSettings;
  acpAgents?: Readonly<Record<string, AcpAgentDefinition>>;
  memory: ModelMemory | null;
}): LaunchSelection | undefined {
  if (
    !projectLaunchConfigured(options.settings, options.projectTemplate) &&
    options.memory !== null
  )
    return rememberedLaunchSelection(options.memory, options.profiles, options.acpAgents);
  return defaultLaunch(options.settings, options.profiles, options.agents);
}

/**
 * When a new task's automatic remembered model is no longer in the provider's ready catalog or
 * was disabled in Settings, fall back to the first visible favorite (or first visible model) so
 * the user never hits `Model unavailable` on an obsolete default.
 */
export function reconcileRememberedLaunch(
  selection: LaunchSelection,
  catalog: ModelCatalog | undefined,
  policy: ModelPolicy,
  prefsLoaded: boolean,
): LaunchSelection {
  const expected = selection.expectedModel;
  if (
    expected === undefined ||
    catalog?.status !== "ready" ||
    catalog.models.length === 0 ||
    !prefsLoaded
  )
    return selection;
  const present = catalog.models.some(
    (model) => model.provider === expected.provider && model.id === expected.id,
  );
  if (present && modelVisible(policy, expected)) return selection;
  const visible = orderModels(
    policy,
    catalog.models.filter((model) => modelVisible(policy, model)),
  );
  const replacement = visible[0];
  if (replacement === undefined) {
    const { expectedModel: _dropped, thinking: _thinking, ...rest } = selection;
    return { ...rest, model: "" };
  }
  const ref = { provider: replacement.provider, id: replacement.id };
  const chatCarriesModel =
    selection.kind === "opencode" || selection.kind === "antigravity" || selection.kind === "acp";
  const raw = chatCarriesModel
    ? ""
    : (catalogLaunchModel(selection, ref) ??
      (!supportsModel(selection.kind)
        ? ""
        : ref.provider === null
          ? ref.id
          : `${ref.provider}/${ref.id}`));
  const { thinking: _thinking, ...rest } = selection;
  return {
    ...rest,
    model: raw,
    expectedModel: ref,
  };
}
