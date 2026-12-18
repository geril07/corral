import type { ChatDriverRegistration, ChatLaunchFacts } from "./chat-driver.ts";
import { AcpDriver, type AcpDriverHooks } from "./acp-driver.ts";
import {
  discoverAntigravitySkillsSync,
  offeredAntigravitySkills,
  rewriteAntigravitySkillMentions,
} from "./antigravity-skills.ts";

function publishAntigravitySkills(driver: AcpDriver): void {
  const discovered = discoverAntigravitySkillsSync({
    cwd: driver.requestCwd,
    env: driver.requestEnv,
  });
  driver.timeline.setState({
    skills: offeredAntigravitySkills(discovered, driver.commands),
  });
}

const antigravityHooks: AcpDriverHooks = {
  onReady: (driver) => publishAntigravitySkills(driver),
  onCommands: (_commands, driver) => publishAntigravitySkills(driver),
  transformPromptText: (text, mentionsFrom, driver) => {
    const discovered = discoverAntigravitySkillsSync({
      cwd: driver.requestCwd,
      env: driver.requestEnv,
    });
    const offered = offeredAntigravitySkills(discovered, driver.commands);
    return rewriteAntigravitySkillMentions(text, offered, mentionsFrom);
  },
};

/**
 * Antigravity's chat argv: the ACP frontend. The conversation, model and thinking level are all
 * ACP requests or session config options, never launch flags, so nothing about them is argv.
 */
export function antigravityChatArgs(_facts: ChatLaunchFacts): string[] {
  return ["acp"];
}

/** Antigravity as one structured chat driver over ACP. */
export const antigravityChatDriver: ChatDriverRegistration = {
  requiresPreparationSignal: true,
  capabilities: {
    steer: false,
    followUp: true,
    approvals: true,
    modelSwitch: true,
    reasoningLevels: true,
    slashCommands: true,
    skills: true,
  },
  args: antigravityChatArgs,
  create: (launch) => new AcpDriver(launch, "antigravity", antigravityHooks),
};
