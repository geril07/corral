import type { AgentAdapter } from "./agent-adapter.ts";

/**
 * A local ACP agent is chat-only: its conversation id comes from `session/new` and its model,
 * level and prompt are ACP requests, so no launch flag or prompt argv exists. The TERMINAL leg
 * never runs it (`SessionRuntime.viewFor` resolves `acp` to chat and refuses anything else); the
 * adapter stays total so every agent kind keeps one entry in `AGENTS`.
 */
export const acp: AgentAdapter = {
  command: "acp",
  newSessionId: () => null,
  launchArgs: () => [],
  startArgs: () => [],
  resumeArgs: () => [],
  promptArgs: (prompt) => (prompt.startsWith("-") ? ["--", prompt] : [prompt]),
};
