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
  // Codex cannot be told an id, and `thread/start` alone writes no rollout: an id with no file is a
  // conversation that never got a turn, so `resume <id>` would fail and the launch starts fresh.
  hasConversation: (agentSessionId, env) => codexHasRollout(codexHome(env), agentSessionId),
};

/**
 * The per-session app-server both of a Codex session's frontends attach to (C3, measured): the
 * chat driver is a JSON-RPC client of this socket and the terminal is a second client, which is
 * what makes the two views live at once. `--listen unix://PATH` is the measured form; a managed
 * daemon (`codex` with no `--remote`) is never used, because it outlives the session and its
 * threads belong to whoever loaded them first.
 */
export function codexServerArgs(socketPath: string, overrides: readonly string[] = []): string[] {
  return [...overrides, "app-server", "--listen", `unix://${socketPath}`];
}

/**
 * The scoped worktree tool as a per-session app-server config override. The bearer is named by
 * environment variable so it never enters argv, and an app-server without Corral's URL
 * (`CORRAL_MCP_URL`) gets no server at all.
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

/** Root flags that make the TUI a client of `socketPath` instead of starting its own server. */
export function codexRemoteArgs(socketPath: string): string[] {
  return ["--remote", `unix://${socketPath}`];
}
