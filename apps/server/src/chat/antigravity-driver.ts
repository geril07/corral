import type { ChatDriverRegistration, ChatLaunchFacts } from "./chat-driver.ts";
import { AcpDriver } from "./acp-driver.ts";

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
  },
  args: antigravityChatArgs,
  create: (launch) => new AcpDriver(launch, "antigravity"),
};
