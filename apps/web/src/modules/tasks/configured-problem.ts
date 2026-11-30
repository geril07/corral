import type { ClientConfig, ConfigProblem, ResolvedTaskSettings } from "@corral/protocol/config";

/** The parser's own refusal of a configured profile, which resolved settings cannot carry. */
export function configuredProfileProblem(
  problems: readonly ConfigProblem[],
  settingsPath: string,
  effectiveProfile: string | null,
): string | undefined {
  const project =
    settingsPath === "tasks"
      ? undefined
      : problems.find((problem) => problem.path === `${settingsPath}.profile`);
  const problem =
    project ??
    (effectiveProfile === null
      ? problems.find((candidate) => candidate.path === "tasks.profile")
      : undefined);
  if (problem === undefined) return undefined;
  return `The configured profile cannot be used: ${problem.message}. Choose another agent.`;
}

/** A configured agent survives the parser only when enabled; a profile's agent is checked there. */
export function configuredDefaultProblem(
  settings: ResolvedTaskSettings,
  agents: ClientConfig["agents"],
): string | undefined {
  if (settings.profile.value !== null) return undefined;
  const kind = settings.agent.value;
  if (kind !== null && !agents[kind].enabled.value)
    return `The configured ${kind} agent is disabled in the config file; choose another.`;
  return undefined;
}
