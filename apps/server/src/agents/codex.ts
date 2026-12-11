import type { AgentAdapter } from "./agent-adapter.ts";
import { codexHasRollout, codexHome } from "./codex-sessions.ts";

/**
 * Codex cannot be given an id; the server learns it afterwards (`codex-sessions.ts`).
 *
 * codex 0.166.0 prompts with the top-level `[PROMPT]` positional, but its parser (clap) dispatches
 * the first operand as a subcommand (`codex review …` runs `codex review`), so the prompt always
 * follows `--`: clap then reads every later word as a positional. That also covers a prompt whose
 * first word looks like a flag.
 */
export const codex: AgentAdapter = {
  command: "codex",
  newSessionId: () => null,
  // `-p/--profile` would layer a user config file; `-c model_provider` keeps this launch ours.
  launchArgs: (model, provider) => [
    ...(model === null ? [] : ["-m", model]),
    ...(provider === null ? [] : ["-c", `model_provider=${provider}`]),
  ],
  startArgs: () => [],
  resumeArgs: (id) => ["resume", id],
  promptArgs: (prompt) => ["--", prompt],
  // Codex cannot be told an id, and a conversation with no turn writes no rollout: an id with no
  // file is a conversation that never got a turn, so `resume <id>` would fail and the launch
  // starts fresh.
  hasConversation: (agentSessionId, env) => codexHasRollout(codexHome(env), agentSessionId),
};

/**
 * The scoped worktree tool as root config overrides. The bearer is named by environment variable
 * so it never enters argv, and a launch without Corral's URL (`CORRAL_MCP_URL`) gets no server at
 * all. Codex reads these before its subcommand, so they stay ahead of `resume` and the prompt.
 */
export function codexMcpArgs(env: NodeJS.ProcessEnv): string[] {
  const url = env["CORRAL_MCP_URL"];
  if (url === undefined || url === "") return [];
  return [
    "-c",
    `mcp_servers.corral.url=${JSON.stringify(url)}`,
    "-c",
    'mcp_servers.corral.bearer_token_env_var="CORRAL_MCP_TOKEN"',
  ];
}
