import type { AgentKind } from "@corral/protocol/config";
import { AGENTS } from "../agents/agents.ts";

/** The agent `naming` resolved to, and the model/provider a profile or the section chose. */
export interface NamingLaunch {
  kind: AgentKind;
  model: string | null;
  provider: string | null;
}

/**
 * argv for one unattended naming request: the agent's own model/provider flags, its
 * non-interactive mode with no session saved and no tools where the agent has such a mode, then
 * the prompt. Each flag was checked against the installed CLI's `--help`.
 *
 * Claude and pi disable tools outright; the empty temporary directory only keeps relative work
 * away from the repository.
 *
 * `undefined` for OpenCode: `opencode run` has no way to avoid saving a session (2.2.5), and a
 * naming run must leave nothing behind. The config refuses it before this point; this keeps a
 * direct caller honest.
 */
export function namingArgs(launch: NamingLaunch, prompt: string): string[] | undefined {
  const adapter = AGENTS[launch.kind];
  const model = adapter.launchArgs(launch.model, launch.provider);
  switch (launch.kind) {
    case "claude":
      // `--tools` is variadic, so its one empty value sits before the next option, not at the end
      // where the prompt positional would be read as another tool name.
      return [
        "-p",
        "--tools",
        "",
        "--no-session-persistence",
        ...model,
        ...adapter.promptArgs(prompt),
      ];
    case "pi":
      return ["-p", "--no-session", "--no-tools", ...model, ...adapter.promptArgs(prompt)];
    case "opencode":
      return undefined;
    case "antigravity":
      // The `agy` CLI has no unattended mode that leaves no session behind; the config refuses it.
      return undefined;
  }
  return undefined;
}
