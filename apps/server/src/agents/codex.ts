import type { AgentAdapter } from "./agent-adapter.ts";

/**
 * Codex has no chat driver, so Corral never launches it as a task's agent. The adapter remains
 * because naming may run `codex exec` unattended (`namingArgs`), and a launch flag must still be
 * expressible for that one use.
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
};
