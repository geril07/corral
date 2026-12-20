import {
  AGENT_LAUNCH_CAPABILITY,
  BUILTIN_AGENT_KINDS,
  NATIVE_MODEL_ID,
  type AcpAgentDefinition,
  type AgentAvailability,
  type AgentSettings,
  type LaunchProfile,
  type ResolvedTaskSettings,
} from "@corral/protocol/config";
import type {
  ChatModel,
  ChatModelRef,
  ChatTurnChoice,
  ChatVariantChoice,
} from "@corral/protocol/chat";
import { modelKey, modelScopeKey, type ModelScope } from "@corral/protocol/models";
import { agentDisabled, profileChanged, profileMissing } from "@corral/client/launch-messages";
import type { AgentKind } from "@corral/protocol/rpc";

export interface AgentLaunchChoice {
  kind: AgentKind;
  profileId?: string;
  /** Which configured `acpAgents.<id>` the launch names; present only for `kind: "acp"`. */
  acpAgentId?: string;
  expectedProfileRevision?: string;
  model?: string;
  expectedModel?: ChatModelRef | undefined;
  thinking?: LaunchThinking | undefined;
}

/** A level (pi/Claude) or a named variant/Default (OpenCode) chosen before launch. */
export interface LaunchThinking {
  model: ChatModelRef;
  level?: string | undefined;
  variant?: ChatVariantChoice | undefined;
  remembered?: boolean | undefined;
}

/**
 * The pre-launch seam, not a second runtime choice shape. It keeps what a picker needs before a
 * catalog ref exists: an editable raw `model` string, a display name, and a profile's revision.
 * `launchChoice` is the single conversion into the wire `AgentLaunchChoice`; once the user picks a
 * catalog row, its model/level/variant are the same facts `ChatTurnChoice` carries into drafts,
 * staged switches and the queue. New fields belong in `ChatTurnChoice` first and are mapped here,
 * never independently invented.
 */
export interface LaunchSelection {
  kind: AgentKind;
  profile: Pick<LaunchProfile, "id" | "name" | "revision" | "model" | "provider"> | null;
  /**
   * The configured `acpAgents` entry, as its id and the label it had when chosen; `null` or
   * absent for every built-in and profile launch.
   */
  acpAgent?: { id: string; label: string } | null;
  /** Raw input, including an unfinished/invalid native ID. Only submit trims and validates it. */
  model: string;
  expectedModel?: ChatModelRef | undefined;
  thinking?: LaunchThinking | undefined;
}

export function supportsModel(kind: AgentKind): boolean {
  return AGENT_LAUNCH_CAPABILITY[kind].model;
}

/** Whether an agent offers thinking levels, named variants, or no thinking control at all. */
export function thinkingControlFor(kind: AgentKind): "levels" | "variants" | null {
  if (kind === "opencode") return "variants";
  if (kind === "pi" || kind === "claude" || kind === "antigravity" || kind === "acp")
    return "levels";
  return null;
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

/**
 * A retry target as the picker edits it. It keeps the pending turn's agent, profile, ACP entry
 * and catalog ref, so switching before retry never invents a different launch than the choice
 * the picker shows.
 */
export function launchSelectionOfTarget(
  target: ChatTurnChoice,
  profiles: readonly LaunchProfile[],
  acpAgents: Readonly<Record<string, AcpAgentDefinition>> = {},
): LaunchSelection {
  const profile =
    target.profileId === null
      ? null
      : (profiles.find((candidate) => candidate.id === target.profileId) ?? {
          id: target.profileId,
          name: target.profileId,
          revision: target.profileRevision ?? "",
          model: target.model?.id ?? null,
          provider: target.model?.provider ?? null,
        });
  return {
    kind: target.kind,
    profile,
    acpAgent:
      target.acpAgentId == null
        ? null
        : {
            id: target.acpAgentId,
            label: acpAgents[target.acpAgentId]?.label ?? target.acpAgentId,
          },
    model: target.model?.id ?? "",
    expectedModel: target.model ?? undefined,
    thinking:
      target.model === null || (target.level === null && target.variant === undefined)
        ? undefined
        : {
            model: target.model,
            level: target.level ?? undefined,
            ...(target.variant === undefined ? {} : { variant: target.variant }),
          },
  };
}

/** The retry target for the picker's committed selection. */
export function retryTargetOf(selection: LaunchSelection): ChatTurnChoice {
  const model =
    selection.expectedModel ??
    (selection.model.trim() === ""
      ? null
      : { provider: selection.profile?.provider ?? null, id: selection.model.trim() });
  return {
    kind: selection.kind,
    profileId: selection.profile?.id ?? null,
    profileRevision: selection.profile?.revision ?? null,
    ...(selection.acpAgent == null ? {} : { acpAgentId: selection.acpAgent.id }),
    model,
    level: selection.thinking?.level ?? null,
    ...(selection.thinking?.variant === undefined ? {} : { variant: selection.thinking.variant }),
  };
}

export function launchKey(selection: LaunchSelection): string {
  if (selection.profile) return `profile:${selection.profile.id}:${selection.profile.revision}`;
  if (selection.acpAgent) return `acp:${selection.acpAgent.id}`;
  return `native:${selection.kind}`;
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

/** Shared detail copy for a synthetic current-model row when it is absent from visible rows. */
export function syntheticCurrentRowDetail(options: {
  inCatalog: boolean;
  unconfirmed?: boolean | undefined;
  configuredDefault?: boolean | undefined;
}): string {
  if (options.inCatalog) return "Current · hidden by filter";
  if (options.unconfirmed) return "Current · not confirmed";
  if (options.configuredDefault) return CONFIGURED_DEFAULT;
  return "Current";
}

export function launchCurrentModelRow<T extends ChatModelRef & { name?: string }>(
  selection: LaunchSelection,
  catalog: readonly T[],
  visible: readonly string[],
  blocked = false,
) {
  const model = launchModel(selection);
  if (model === undefined) return undefined;
  const row = launchCatalogRow(selection, catalog);
  if (row !== undefined && visible.includes(modelKey(row))) return undefined;
  return {
    key: CURRENT_ROW_KEY,
    name: row !== undefined ? modelDisplayName(row) : model,
    current: true,
    disabled: blocked,
    detail: syntheticCurrentRowDetail({
      inCatalog: row !== undefined,
      unconfirmed: Boolean(selection.expectedModel),
      configuredDefault: !selection.expectedModel,
    }),
  };
}

/** The catalog row a launch selection names; one mapping for the picker and the manager. */
export function launchCatalogRow<T extends ChatModelRef>(
  selection: LaunchSelection,
  models: readonly T[],
): T | undefined {
  const eligible = models.filter((model) => catalogLaunchModel(selection, model) !== undefined);
  if (selection.expectedModel !== undefined) {
    const exact = eligible.find(
      (model) =>
        model.provider === selection.expectedModel!.provider &&
        model.id === selection.expectedModel!.id,
    );
    if (exact !== undefined) return exact;
  }
  const selectedId = modelOverride(selection.model) ?? selection.profile?.model;
  if (!selectedId) return undefined;
  // Prefer an exact provider-qualified launch match so another provider's raw id collision
  // (e.g. `id: "deepseek/deepseek-v4-pro"`) cannot turn a valid selection ambiguous.
  const qualified = eligible.filter((model) => catalogLaunchModel(selection, model) === selectedId);
  if (qualified.length === 1) return qualified[0];
  if (qualified.length > 1) return undefined;
  const byId = eligible.filter((model) => model.id === selectedId);
  return byId.length === 1 ? byId[0] : undefined;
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

/** The label a built-in agent shows; the raw kind is a protocol value, not a name. */
const AGENT_LABELS = {
  claude: "Claude",
  pi: "Pi",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  acp: "ACP",
} satisfies Record<AgentKind, string>;

export function agentLabel(kind: AgentKind): string {
  return AGENT_LABELS[kind];
}

export function launchName(selection: LaunchSelection): string {
  return selection.profile?.name ?? selection.acpAgent?.label ?? agentLabel(selection.kind);
}

/** The model this launch names: an override, else the pinned profile's, else none. */
export function launchModel(selection: LaunchSelection): string | undefined {
  if (!supportsModel(selection.kind)) return undefined;
  const model = modelOverride(selection.model) ?? selection.profile?.model ?? undefined;
  return model === "" ? undefined : model;
}

/** One visible label for a model: trimmed catalog display name, or its id when there is none. */
export function modelDisplayName(model: { name?: string | null | undefined; id: string }): string {
  const name = model.name?.trim() ?? "";
  return name === "" ? model.id : name;
}

/**
 * The model a launch button names. Prefers the matched catalog display name, then the structured
 * ref id, and falls back to the raw launch string only when neither is known.
 */
export function launchModelLabel(
  selection: LaunchSelection,
  models?: readonly (ChatModelRef & { name: string })[],
): string | undefined {
  if (models !== undefined && models.length > 0) {
    const matched =
      (selection.expectedModel !== undefined
        ? models.find(
            (model) =>
              model.provider === selection.expectedModel!.provider &&
              model.id === selection.expectedModel!.id,
          )
        : undefined) ?? launchCatalogRow(selection, models);
    if (matched !== undefined) return modelDisplayName(matched);
  }
  return selection.expectedModel?.id ?? launchModel(selection);
}

export function launchChoice(selection: LaunchSelection): AgentLaunchChoice {
  const model = supportsModel(selection.kind) ? modelOverride(selection.model) : undefined;
  return {
    kind: selection.kind,
    ...(selection.profile
      ? { profileId: selection.profile.id, expectedProfileRevision: selection.profile.revision }
      : {}),
    ...(selection.acpAgent ? { acpAgentId: selection.acpAgent.id } : {}),
    ...(model ? { model } : {}),
    ...(selection.expectedModel === undefined ? {} : { expectedModel: selection.expectedModel }),
    ...(selection.thinking === undefined ? {} : { thinking: selection.thinking }),
  };
}

/**
 * Every launch the pickers offer: the built-in agents this build's settings offer, every enabled
 * `acpAgents` entry, then the profiles. A configured ACP agent is an agent of its own, so it
 * appears by its label beside the built-ins, never as a bare `acp`.
 */
export function launchOptions(
  profiles: readonly LaunchProfile[],
  agents: AgentSettings,
  acpAgents: Readonly<Record<string, AcpAgentDefinition>> = {},
): LaunchSelection[] {
  return [
    ...BUILTIN_AGENT_KINDS.filter((kind) => agents[kind].enabled.value).map((kind) => ({
      kind,
      profile: null,
      model: "",
    })),
    ...Object.entries(acpAgents)
      .filter(([, agent]) => agent.enabled)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([id, agent]) => ({
        kind: "acp" as const,
        acpAgent: { id, label: agent.label },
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

function acpAgentMissing(label: string | null): string {
  return label === null
    ? "No ACP agent is selected. Choose one from the config file."
    : `The ACP agent "${label}" is no longer in the config file. Choose another agent.`;
}

/** A configured ACP entry the file disabled; the launch is refused rather than replaced. */
function acpAgentDisabled(label: string): string {
  return `The ${label} agent is disabled in the config file. Choose another agent.`;
}

export function launchProblem(
  selection: LaunchSelection,
  profiles: readonly LaunchProfile[],
  agents: AgentSettings,
  acpAgents: Readonly<Record<string, AcpAgentDefinition>> = {},
): string | undefined {
  if (selection.kind === "acp") {
    const chosen = selection.acpAgent;
    if (chosen === undefined || chosen === null) return acpAgentMissing(null);
    const configured = acpAgents[chosen.id];
    if (configured === undefined) return acpAgentMissing(chosen.label);
    if (!configured.enabled) return acpAgentDisabled(configured.label);
  } else if (!agents[selection.kind].enabled.value) return agentDisabled(selection.kind);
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
