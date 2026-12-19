import type { AgentCommandItem, AgentSkillItem } from "@corral/protocol/chat";

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringField(value: unknown, key: string): string | undefined {
  const field = recordOf(value)?.[key];
  return typeof field === "string" && field.trim().length > 0 ? field.trim() : undefined;
}

function arrayField(value: unknown, key: string): unknown[] {
  const field = recordOf(value)?.[key];
  return Array.isArray(field) ? field : [];
}

/** Parses OpenCode v2 `GET /api/command` responses. */
export function parseOpenCodeCommands(body: unknown): AgentCommandItem[] {
  const commands: AgentCommandItem[] = [];
  const seen = new Set<string>();
  for (const entry of arrayField(body, "data")) {
    const name = stringField(entry, "name");
    if (name === undefined || seen.has(name)) continue;
    seen.add(name);
    const description = stringField(entry, "description");
    commands.push({
      name,
      ...(description === undefined ? {} : { description }),
    });
  }
  return commands;
}

/** Parses OpenCode v2 `GET /api/skill` responses (`id` -> `name`, `name` -> `displayName`). */
export function parseOpenCodeSkills(body: unknown): AgentSkillItem[] {
  const skills: AgentSkillItem[] = [];
  const seen = new Set<string>();
  for (const entry of arrayField(body, "data")) {
    const id = stringField(entry, "id");
    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    const displayName = stringField(entry, "name");
    const description = stringField(entry, "description");
    const autoinvoke = recordOf(entry)?.["autoinvoke"];
    skills.push({
      name: id,
      ...(displayName === undefined || displayName === id ? {} : { displayName }),
      ...(description === undefined ? {} : { description }),
      ...(autoinvoke === false ? { userInvocationOnly: true } : {}),
    });
  }
  return skills;
}

/** Order-independent fingerprint of normalized OpenCode commands and skills for startup settling. */
export function openCodeCatalogSignature(
  commands: readonly AgentCommandItem[],
  skills: readonly AgentSkillItem[],
): string {
  const sortedCommands = commands.toSorted((a, b) => a.name.localeCompare(b.name));
  const sortedSkills = skills.toSorted((a, b) => a.name.localeCompare(b.name));
  return JSON.stringify([sortedCommands, sortedSkills]);
}
