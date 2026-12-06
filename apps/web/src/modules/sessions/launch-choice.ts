import {
  AGENT_LAUNCH_CAPABILITY,
  NATIVE_MODEL_ID,
  type AgentAvailability,
  type AgentSettings,
  type LaunchProfile,
  type ResolvedTaskSettings,
  type TaskView,
} from "@corral/protocol/config";
import type { ChatModel, ChatModelRef, ChatVariantChoice } from "@corral/protocol/chat";
import { modelKey, modelScopeKey, type ModelScope } from "@corral/protocol/models";
import { AGENTS } from "@corral/client/session-state";
import { agentDisabled, profileChanged, profileMissing } from "@corral/client/launch-messages";
import type { AgentKind } from "@corral/protocol/rpc";

export interface AgentLaunchChoice {
  kind: AgentKind;
  profileId?: string;
  expectedProfileRevision?: string;
  model?: string;
  expectedModel?: ChatModelRef | undefined;
  thinking?: LaunchThinking | undefined;
  view?: TaskView;
}

/** A level (pi/Claude/Codex) or a named variant/Default (OpenCode) chosen before launch. */
export interface LaunchThinking {
  model: ChatModelRef;
  level?: string | undefined;
  variant?: ChatVariantChoice | undefined;
  remembered?: boolean | undefined;
}

/** A user selection pins its profile; live config updates cannot silently substitute a launch. */
export interface LaunchSelection {
  kind: AgentKind;
  profile: Pick<LaunchProfile, "id" | "name" | "revision" | "model" | "provider"> | null;
  /** Raw input, including an unfinished/invalid native ID. Only submit trims and validates it. */
  model: string;
  expectedModel?: ChatModelRef | undefined;
  thinking?: LaunchThinking | undefined;
}

export function supportsModel(kind: AgentKind): boolean {
  return AGENT_LAUNCH_CAPABILITY[kind].model;
}

export function modelOverride(text: string): string | undefined {
  const trimmed = text.trim();
  return trimmed === "" ? undefined : trimmed;
}

export function modelProblem(kind: AgentKind, text: string): string | undefined {
  const model = modelOverride(text);
  if (model === undefined || !supportsModel(kind)) return undefined;
  return NATIVE_MODEL_ID.test(model)
    ? undefined
    : "Use a native model id (letters, digits and . _ : / @ + - only).";
}

export function launchKey(selection: LaunchSelection): string {
  return selection.profile
    ? `profile:${selection.profile.id}:${selection.profile.revision}`
    : `native:${selection.kind}`;
}

export function launchScope(selection: LaunchSelection): ModelScope {
  return { kind: selection.kind, profileId: selection.profile?.id ?? null };
}

/** A pinned native provider is a launch constraint, not a menu visibility rule. */
export function catalogLaunchModel(
  selection: LaunchSelection,
  model: ChatModelRef,
): string | undefined {
  if (!supportsModel(selection.kind)) return undefined;
  if (selection.profile?.provider && model.provider !== selection.profile.provider)
    return undefined;
  const id =
    selection.kind === "pi" && model.provider && !selection.profile?.provider
      ? `${model.provider}/${model.id}`
      : model.id;
  return modelProblem(selection.kind, id) ? undefined : id;
}

export const CONFIGURED_DEFAULT = "Configured default";

/** The synthetic current row a launch needs when no visible catalog row names its model. */
export const CURRENT_ROW_KEY = "current";

export function launchCurrentModelRow(
  selection: LaunchSelection,
  catalog: readonly ChatModelRef[],
  visible: readonly string[],
  blocked = false,
) {
  const model = launchModel(selection);
  if (model === undefined) return undefined;
  const row = launchCatalogRow(selection, catalog);
  if (row !== undefined && visible.includes(modelKey(row))) return undefined;
  return {
    key: CURRENT_ROW_KEY,
    name: model,
    current: true,
    disabled: blocked,
    detail: row === undefined ? CONFIGURED_DEFAULT : "Current · hidden by filter",
  };
}

/** The catalog row a launch selection names; one mapping for the picker and the manager. */
export function launchCatalogRow<T extends ChatModelRef>(
  selection: LaunchSelection,
  models: readonly T[],
): T | undefined {
  const selectedId = modelOverride(selection.model) ?? selection.profile?.model;
  const candidates = models.filter(
    (model) =>
      catalogLaunchModel(selection, model) !== undefined &&
      (catalogLaunchModel(selection, model) === selectedId || model.id === selectedId),
  );
  return candidates.length === 1 ? candidates[0] : undefined;
}

/** The row the configured default launch uses in `scope`; no row when it cannot launch there. */
export function configuredDefaultRow(
  scope: ModelScope,
  settings: ResolvedTaskSettings,
  profiles: readonly LaunchProfile[],
  agents: AgentSettings,
  models: readonly ChatModel[],
): ChatModel | undefined {
  const selection = defaultLaunch(settings, profiles, agents);
  if (
    !selection ||
    modelScopeKey(launchScope(selection)) !== modelScopeKey(scope) ||
    launchProblem(selection, profiles, agents) !== undefined
  )
    return undefined;
  return launchCatalogRow(selection, models);
}

export function launchName(selection: LaunchSelection): string {
  return selection.profile?.name ?? selection.kind;
}

/** The model this launch names: an override, else the pinned profile's, else none. */
export function launchModel(selection: LaunchSelection): string | undefined {
  if (!supportsModel(selection.kind)) return undefined;
  const model = modelOverride(selection.model) ?? selection.profile?.model ?? undefined;
  return model === "" ? undefined : model;
}

/**
 * The model a launch button names. pi and Codex carry it on the launch flag; OpenCode carries it
 * on the chat conversation, so its catalog choice is the only name there is.
 */
export function launchModelLabel(selection: LaunchSelection, chat: boolean): string | undefined {
  return launchModel(selection) ?? (chat ? selection.expectedModel?.id : undefined);
}

export function launchChoice(selection: LaunchSelection): AgentLaunchChoice {
  const model = supportsModel(selection.kind) ? modelOverride(selection.model) : undefined;
  return {
    kind: selection.kind,
    ...(selection.profile
      ? { profileId: selection.profile.id, expectedProfileRevision: selection.profile.revision }
      : {}),
    ...(model ? { model } : {}),
    ...(selection.expectedModel === undefined ? {} : { expectedModel: selection.expectedModel }),
    ...(selection.thinking === undefined ? {} : { thinking: selection.thinking }),
  };
}

export function launchOptions(
  profiles: readonly LaunchProfile[],
  agents: AgentSettings,
): LaunchSelection[] {
  return [
    ...AGENTS.filter((kind) => agents[kind].enabled.value).map((kind) => ({
      kind,
      profile: null,
      model: "",
    })),
    ...profiles
      .filter((profile) => profile.enabled !== false && agents[profile.agent].enabled.value)
      .map((profile) => ({
        kind: profile.agent,
        profile: {
          id: profile.id,
          name: profile.name,
          revision: profile.revision,
          model: profile.model,
          provider: profile.provider,
        },
        model: "",
      })),
  ];
}

export function defaultLaunch(
  settings: ResolvedTaskSettings,
  profiles: readonly LaunchProfile[],
  agents: AgentSettings,
): LaunchSelection | undefined {
  const choices = launchOptions(profiles, agents);
  const profile = choices.find((choice) => choice.profile?.id === settings.profile.value);
  const selected =
    profile ??
    choices.find((choice) => choice.profile === null && choice.kind === settings.agent.value) ??
    choices[0];
  return selected ? { ...selected, model: settings.model.value ?? "" } : undefined;
}

export function launchProblem(
  selection: LaunchSelection,
  profiles: readonly LaunchProfile[],
  agents: AgentSettings,
): string | undefined {
  if (!agents[selection.kind].enabled.value) return agentDisabled(selection.kind);
  if (selection.profile) {
    const current = profiles.find((profile) => profile.id === selection.profile?.id);
    if (!current) return profileMissing(selection.profile.name);
    // A disabled instance is not offered, but a retained selection still names it; the server
    // refuses the launch, so the picker says why before the request exists. The server's own
    // message for this state says "instance".
    if (current.enabled === false)
      return `The instance "${current.name}" is disabled in the config file. Choose an agent or another instance.`;
    if (current.revision !== selection.profile.revision) return profileChanged(current.name);
  }
  return modelProblem(selection.kind, selection.model);
}

/** A known unsupported Chat launch falls back; an unanswered check cannot choose a view. */
export function launchView(wanted: TaskView, support: ChatSupport): TaskView | undefined {
  if (wanted === "terminal" || support === "unsupported") return "terminal";
  return support === "supported" ? "chat" : undefined;
}

export const CHAT_SUPPORT_CHECK_FAILED = "Could not check Chat availability.";
export const CHAT_SUPPORT_CHECK_PENDING = "Checking Chat availability…";

/**
 * Whether chat can be offered for an agent, and whether that is a fact or still unknown.
 * `chat.capabilities` is authoritative once answered; before that (or after a failed retry) the
 * config snapshot's build fact still confirms support or its absence. An agent the snapshot does
 * not name stays unknown, so a failed lookup is never read as "terminal only".
 */
export type ChatSupport = "supported" | "unsupported" | "unknown";

export function chatSupportFor(
  kind: AgentKind | undefined,
  chatDrivers: readonly AgentKind[],
  availability: readonly AgentAvailability[],
  capabilitiesReady: boolean,
): ChatSupport {
  if (kind === undefined) return "unknown";
  if (capabilitiesReady) return chatDrivers.includes(kind) ? "supported" : "unsupported";
  const host = availability.find((candidate) => candidate.kind === kind);
  if (host === undefined) return "unknown";
  return host.chatDriver ? "supported" : "unsupported";
}
