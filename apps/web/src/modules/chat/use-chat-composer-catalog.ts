import type { CorralClient } from "@corral/client/corral-client";
import type { AgentCommandItem, AgentSkillItem, ChatSessionState } from "@corral/protocol/chat";
import type { AgentKind } from "@corral/protocol/config";
import type { ModelContext } from "@corral/protocol/models";
import { useMemo } from "react";
import { useCommandsCatalog, useDriverCapabilities } from "../settings/index.ts";
import type { StagedProviderSwitch } from "./chat-choice-dialog.tsx";

const EMPTY_COMMANDS: readonly AgentCommandItem[] = [];
const EMPTY_SKILLS: readonly AgentSkillItem[] = [];
const EMPTY_SKILL_NAMES: ReadonlySet<string> = new Set();

export interface ChatComposerCatalog {
  readonly commands: readonly AgentCommandItem[];
  readonly skills: readonly AgentSkillItem[];
  readonly skillNames: ReadonlySet<string>;
  readonly slashCommandsEnabled: boolean;
  readonly skillsEnabled: boolean;
  readonly resetKey: string;
}

/**
 * Resolves the active `/` commands and `$` skills for a chat session.
 * Prefers live `sessionState.commands`/`sessionState.skills` on a running session when no switch
 * is staged, and falls back to cold `chat.commandsCatalog` for stopped chats, staged switches,
 * or before the active driver has reported live lists. Generic `acp` never triggers cold reads.
 */
export function useChatComposerCatalog({
  client,
  agent,
  stopped,
  sessionState,
  stagedSwitch,
  profileId,
  profileRevision,
  acpAgentId,
  context,
  slashCommandsSupported,
  skillsSupported,
  reloadKey,
}: {
  client: CorralClient | undefined;
  agent: AgentKind;
  stopped: boolean;
  sessionState: ChatSessionState;
  stagedSwitch: StagedProviderSwitch | null;
  profileId: string | null;
  profileRevision: string | null;
  acpAgentId: string | null;
  context: ModelContext;
  slashCommandsSupported: boolean | undefined;
  skillsSupported: boolean | undefined;
  reloadKey: number | undefined;
}): ChatComposerCatalog {
  const targetKind = stagedSwitch?.target.kind ?? agent;
  const targetProfileId = stagedSwitch === null ? profileId : stagedSwitch.target.profileId;
  const targetProfileRevision =
    stagedSwitch === null
      ? (profileRevision ?? undefined)
      : (stagedSwitch.target.profileRevision ?? undefined);
  const targetAcpAgentId =
    stagedSwitch === null
      ? (acpAgentId ?? undefined)
      : (stagedSwitch.target.acpAgentId ?? undefined);

  const liveDriverCaps = useDriverCapabilities(client, targetKind);
  const slashCommandsEnabled =
    (stagedSwitch === null
      ? (slashCommandsSupported ?? liveDriverCaps?.slashCommands)
      : liveDriverCaps?.slashCommands) !== false;
  const skillsEnabled =
    (stagedSwitch === null
      ? (skillsSupported ?? liveDriverCaps?.skills)
      : liveDriverCaps?.skills) === true;

  const useLive = !stopped && stagedSwitch === null;
  const liveCommands = useLive ? sessionState.commands : undefined;
  const liveSkills = useLive ? sessionState.skills : undefined;

  const needsColdCommands = slashCommandsEnabled && liveCommands === undefined;
  const needsColdSkills = skillsEnabled && liveSkills === undefined;
  const coldActive = targetKind !== "acp" && (needsColdCommands || needsColdSkills);

  const cold = useCommandsCatalog(
    client,
    {
      scope: { kind: targetKind, profileId: targetProfileId },
      context,
      ...(targetProfileRevision === undefined
        ? {}
        : { expectedProfileRevision: targetProfileRevision }),
      ...(targetAcpAgentId === undefined ? {} : { acpAgentId: targetAcpAgentId }),
    },
    coldActive,
    reloadKey,
  );

  const commands = slashCommandsEnabled
    ? (liveCommands ?? (targetKind === "acp" ? EMPTY_COMMANDS : cold.commands))
    : EMPTY_COMMANDS;
  const skills = skillsEnabled
    ? (liveSkills ?? (targetKind === "acp" ? EMPTY_SKILLS : cold.skills))
    : EMPTY_SKILLS;
  const skillNames = useMemo<ReadonlySet<string>>(
    () => (skills.length === 0 ? EMPTY_SKILL_NAMES : new Set(skills.map((skill) => skill.name))),
    [skills],
  );
  const resetKey = `${targetKind}:${targetProfileId ?? ""}:${targetProfileRevision ?? ""}:${targetAcpAgentId ?? ""}:${context.taskId ?? ""}:${context.projectId ?? ""}`;

  return {
    commands,
    skills,
    skillNames,
    slashCommandsEnabled,
    skillsEnabled,
    resetKey,
  };
}
