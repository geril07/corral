import type { AgentAdapter } from "./agent-adapter.ts";

/**
 * Antigravity's ACP frontend assigns the conversation id (`session/new`), so Corral records it
 * after the launch instead of choosing one; a terminal launch is the plain `agy` TUI, which has
 * no id Corral can name.
 *
 * The terminal is the minimal PTY fallback of ADR 0004: a prompt is the CLI's positional, and a
 * prompt whose first word would read as a flag goes after `--`.
 */
export const antigravity: AgentAdapter = {
  command: "agy",
  newSessionId: () => null,
  // The ACP and TUI commands have no model or provider launch flag; both are session choices.
  launchArgs: () => [],
  startArgs: () => [],
  resumeArgs: () => [],
  promptArgs: (prompt) => (prompt.startsWith("-") ? ["--", prompt] : [prompt]),
};
