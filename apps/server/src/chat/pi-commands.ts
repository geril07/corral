import type { AgentCommandItem, AgentSkillItem } from "@corral/protocol/chat";
import { readFileSync } from "node:fs";
import { formatPiSkillBlock } from "./skill-frontmatter.ts";
import { collectSkillMentions, parseLeadingSlashCommand } from "./skill-mentions.ts";

export interface DiscoveredPiSkill extends AgentSkillItem {
  /** Absolute path to SKILL.md when reported by `get_commands`. */
  readonly path?: string;
}

export interface PiDiscoveredCommands {
  readonly commands: AgentCommandItem[];
  readonly skills: DiscoveredPiSkill[];
}

function normalizePiSkillScope(scope: string | undefined): AgentSkillItem["scope"] {
  if (scope === undefined) return undefined;
  const normalized = scope.trim().toLowerCase();
  if (normalized === "global" || normalized === "personal" || normalized === "user") return "user";
  if (normalized === "workspace" || normalized === "local" || normalized === "project")
    return "project";
  if (normalized === "plugin") return "plugin";
  if (normalized === "system" || normalized === "builtin") return "system";
  return undefined;
}

function recordField(input: unknown, key: string): unknown {
  return input !== null && typeof input === "object" && !Array.isArray(input)
    ? (input as Record<string, unknown>)[key]
    : undefined;
}

function recordString(input: unknown, key: string): string | undefined {
  const value = recordField(input, key);
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/** Splits Pi's `get_commands` RPC response into slash commands and skills. */
export function parsePiDiscoveredCommands(data: unknown): PiDiscoveredCommands {
  const rawCommands = recordField(data, "commands");
  if (!Array.isArray(rawCommands)) return { commands: [], skills: [] };
  const commands: AgentCommandItem[] = [];
  const skills: DiscoveredPiSkill[] = [];
  for (const entry of rawCommands) {
    const commandName = recordString(entry, "name");
    if (commandName === undefined) continue;
    const description = recordString(entry, "description");
    if (recordString(entry, "source") === "skill") {
      const name = commandName.startsWith("skill:")
        ? commandName.slice("skill:".length)
        : commandName;
      if (name.length === 0) continue;
      const sourceInfo = recordField(entry, "sourceInfo");
      const commandInterface = recordField(entry, "interface");
      const path = recordString(sourceInfo, "path") ?? recordString(entry, "path");
      const scope = normalizePiSkillScope(
        recordString(sourceInfo, "scope") ?? recordString(entry, "location"),
      );
      const displayName =
        recordString(entry, "displayName") ??
        recordString(sourceInfo, "displayName") ??
        recordString(commandInterface, "displayName");
      skills.push({
        name,
        ...(displayName === undefined ? {} : { displayName }),
        ...(description === undefined ? {} : { description }),
        ...(scope === undefined ? {} : { scope }),
        ...(path === undefined ? {} : { path }),
      });
      continue;
    }
    const argumentHint = recordString(entry, "argumentHint");
    commands.push({
      name: commandName,
      ...(description === undefined ? {} : { description }),
      ...(argumentHint === undefined ? {} : { argumentHint }),
    });
  }
  return { commands, skills };
}

/** Strips internal filesystem paths before publishing skills over RPC. */
export function toOfferedPiSkills(skills: readonly DiscoveredPiSkill[]): AgentSkillItem[] {
  return skills.map(({ path: _path, ...item }) => item);
}

/**
 * Expands validated `$name` mentions into Pi `<skill>` blocks server-side so skills work even
 * when Pi runs with `--no-extensions`. Skips any skill already invoked by a leading `/skill:<name>`.
 */
export function expandPiSkillMentions(
  text: string,
  skillsByName: ReadonlyMap<string, DiscoveredPiSkill>,
  mentionsFrom = 0,
  readFile: (filePath: string) => string = (filePath) => readFileSync(filePath, "utf8"),
): string {
  const mentions = collectSkillMentions(text, mentionsFrom);
  if (mentions.length === 0 || skillsByName.size === 0) return text;

  const leadingText = mentionsFrom > 0 ? text.slice(mentionsFrom) : text;
  const leading = parseLeadingSlashCommand(leadingText);
  const alreadyInvoked =
    leading?.name.startsWith("skill:") === true ? leading.name.slice("skill:".length) : undefined;

  const seen = new Set<string>();
  const blocks: string[] = [];
  for (const mention of mentions) {
    if (seen.has(mention.name) || mention.name === alreadyInvoked) continue;
    const skill = skillsByName.get(mention.name);
    if (skill?.path === undefined) continue;
    let contents: string;
    try {
      contents = readFile(skill.path);
    } catch {
      continue;
    }
    seen.add(mention.name);
    blocks.push(formatPiSkillBlock(skill.name, skill.path, contents));
  }
  if (blocks.length === 0) return text;
  return `${text}\n\n${blocks.join("\n\n")}`;
}
