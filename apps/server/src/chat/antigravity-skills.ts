// Synchronous filesystem scanner for Antigravity (`agy`) skills, honoring GEMINI_HOME,
// project `.gemini/skills`, `.agents/skills`, `.agent/skills`, `skills.json` manifests,
// plugins and bundled builtin skills. Adapted from T3 Code's AntigravitySkills.ts (MIT License).
import type { AgentCommandItem, AgentSkillItem } from "@corral/protocol/chat";
import {
  closeSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { parseSkillFrontmatter } from "./skill-frontmatter.ts";
import { collectSkillMentions } from "./skill-mentions.ts";

/** Scope of the skills agy bundles. agy activates only some of them, and lists those as commands. */
export const ANTIGRAVITY_BUILTIN_SKILL_SCOPE = "system";

const MAX_SKILL_BYTES = 1_000_000;
const MAX_SCAN_BYTES = 8_000_000;
const MAX_SCAN_ENTRIES = 10_000;
const MAX_INHERIT_DEPTH = 10;
const SKILL_READ_CHUNK_BYTES = 1024;
const DASH = 0x2d;

const PLUGIN_MANIFEST_PATHS = [
  [".antigravity-plugin", "plugin.json"],
  [".gemini-plugin", "plugin.json"],
  ["plugin.json"],
] as const;
const AGENT_PLUGINS_SCHEMA_PREFIX = "https://agent-plugins.org/schemas/";

interface ScanBudget {
  remainingBytes: number;
  remainingEntries: number;
}

interface SkillConfigEntry {
  readonly path: string;
  readonly include_only?: readonly string[];
  readonly exclude?: readonly string[];
}

interface SkillEntryFilter {
  readonly includeGroups: readonly (readonly string[])[];
  readonly excludeNames: readonly string[];
}

const EMPTY_SKILL_FILTER: SkillEntryFilter = { includeGroups: [], excludeNames: [] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isIgnorableFsError(error: unknown): boolean {
  if (error === null || typeof error !== "object" || !("code" in error)) return false;
  const code = (error as { code?: unknown }).code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP";
}

function statIfPresent(target: string) {
  try {
    return statSync(target);
  } catch (error) {
    if (isIgnorableFsError(error)) return undefined;
    return undefined;
  }
}

function lstatIfPresent(target: string) {
  try {
    return lstatSync(target);
  } catch (error) {
    if (isIgnorableFsError(error)) return undefined;
    return undefined;
  }
}

function readDirIfPresent(directory: string): string[] | undefined {
  try {
    return readdirSync(directory);
  } catch {
    return undefined;
  }
}

/** The native loader orders child paths with Go's URL.EscapedPath encoding. */
function skillPathSortKey(entry: string): string {
  return encodeURI(entry).replace(
    /[!'()*?#]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function resolveUserHome(env: NodeJS.ProcessEnv, home: string): string {
  if (process.platform === "win32") {
    if (env["USERPROFILE"]) return env["USERPROFILE"];
    if (env["HOMEDRIVE"] && env["HOMEPATH"]) return `${env["HOMEDRIVE"]}${env["HOMEPATH"]}`;
    return home;
  }
  return env["HOME"] || home;
}

function userSkillRoot(profileDir: string, globalDir: string): string {
  const info = lstatIfPresent(profileDir);
  if (info?.isDirectory() !== true) return globalDir;
  const entries = readDirIfPresent(profileDir);
  return entries !== undefined && entries.length > 0 ? profileDir : globalDir;
}

function matchesSkillFilter(entry: string, filter: SkillEntryFilter): boolean {
  for (const group of filter.includeGroups) {
    if (!group.includes(entry)) return false;
  }
  return !filter.excludeNames.includes(entry);
}

function narrowSkillFilter(parent: SkillEntryFilter, entry: SkillConfigEntry): SkillEntryFilter {
  const includeGroups =
    entry.include_only !== undefined && entry.include_only.length > 0
      ? [...parent.includeGroups, entry.include_only]
      : parent.includeGroups;
  const excludeNames =
    entry.exclude !== undefined && entry.exclude.length > 0
      ? [...parent.excludeNames, ...entry.exclude]
      : parent.excludeNames;
  return { includeGroups, excludeNames };
}

function resolveSkillsConfigPath(rawPath: string, baseDir: string): string {
  return isAbsolute(rawPath) ? resolve(rawPath) : resolve(baseDir, rawPath);
}

/** Reads through the closing `---` frontmatter marker only, so skill bodies do not spend budget. */
function readSkillFrontmatterChunk(skillPath: string, budget: ScanBudget): string | undefined {
  const info = statIfPresent(skillPath);
  if (info?.isFile() !== true) return undefined;
  const byteLimit = Math.min(MAX_SKILL_BYTES, budget.remainingBytes);
  if (byteLimit <= 0) return undefined;

  let fd: number;
  try {
    fd = openSync(skillPath, "r");
  } catch {
    return undefined;
  }
  try {
    const chunks: Buffer[] = [];
    const scratch = Buffer.allocUnsafe(Math.min(SKILL_READ_CHUNK_BYTES, byteLimit + 1));
    let totalBytes = 0;
    let dashes = 0;
    let markers = 0;
    let frontmatterEnd: number | undefined;

    while (totalBytes <= byteLimit && frontmatterEnd === undefined) {
      const remaining = Math.min(scratch.byteLength, byteLimit + 1 - totalBytes);
      const read = readSync(fd, scratch, 0, remaining, totalBytes);
      if (read === 0) break;
      const slice = Buffer.from(scratch.subarray(0, read));
      for (let i = 0; i < slice.byteLength; i += 1) {
        dashes = slice[i] === DASH ? dashes + 1 : 0;
        if (dashes === 3) {
          dashes = 0;
          markers += 1;
          if (markers === 2) {
            frontmatterEnd = totalBytes + i + 1;
            break;
          }
        }
      }
      chunks.push(slice);
      totalBytes += read;
    }

    budget.remainingBytes -= totalBytes;
    if ((frontmatterEnd ?? totalBytes) > byteLimit) return undefined;
    const buffer = Buffer.concat(chunks);
    return buffer.toString("utf8", 0, frontmatterEnd);
  } catch {
    return undefined;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Nothing left to release.
    }
  }
}

function parseSkillConfigEntries(raw: unknown): SkillConfigEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: SkillConfigEntry[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item["path"] !== "string") continue;
    const includeOnly = item["include_only"];
    const exclude = item["exclude"];
    entries.push({
      path: item["path"],
      ...(Array.isArray(includeOnly) && includeOnly.every((s) => typeof s === "string")
        ? { include_only: includeOnly }
        : {}),
      ...(Array.isArray(exclude) && exclude.every((s) => typeof s === "string") ? { exclude } : {}),
    });
  }
  return entries;
}

export interface DiscoverAntigravitySkillsInput {
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv | undefined;
}

/**
 * Discovers Antigravity skills across `GEMINI_HOME`, `~/.gemini`, workspace roots, `skills.json`
 * manifests, plugins and bundled `system` skills. Call `offeredAntigravitySkills` with the live
 * `available_commands_update` list to filter inactive `system` builtins.
 */
export function discoverAntigravitySkillsSync(
  input: DiscoverAntigravitySkillsInput,
): AgentSkillItem[] {
  const env = input.env ?? process.env;
  const userHome = resolveUserHome(env, homedir());
  const globalGeminiHome = join(userHome, ".gemini");
  const profileEnv = env["GEMINI_HOME"]?.trim() ?? "";
  const profileDirectory = profileEnv.length > 0 ? resolve(profileEnv) : globalGeminiHome;

  const globalConfigSkills = join(globalGeminiHome, "config", "skills");
  const globalCliSkills = join(globalGeminiHome, "antigravity-cli", "skills");
  const profileConfigSkills = join(profileDirectory, "config", "skills");
  const profileCliSkills = join(profileDirectory, "antigravity-cli", "skills");

  const budget: ScanBudget = {
    remainingBytes: MAX_SCAN_BYTES,
    remainingEntries: MAX_SCAN_ENTRIES,
  };
  const skillsByName = new Map<string, AgentSkillItem>();

  const addSkillFile = (
    skillPath: string,
    scope: NonNullable<AgentSkillItem["scope"]>,
    pluginName?: string,
  ): void => {
    const fileName = basename(skillPath);
    if (fileName.toLowerCase() !== "skill.md" || !fileName.endsWith(".md")) return;
    const contents = readSkillFrontmatterChunk(skillPath, budget);
    if (contents === undefined) return;
    const frontmatter = parseSkillFrontmatter(contents);
    if (frontmatter.kind === "malformed") return;
    const name =
      (frontmatter.kind === "parsed" ? frontmatter.name : undefined) ?? fileName.slice(0, -3);
    if (!name || name !== name.trim() || skillsByName.has(name)) return;
    const description = frontmatter.kind === "parsed" ? frontmatter.description : undefined;
    skillsByName.set(name, {
      name,
      ...(pluginName === undefined ? {} : { displayName: `${pluginName}:${name}` }),
      ...(description === undefined ? {} : { description }),
      scope,
    });
  };

  const scanDirectory = (
    directory: string,
    scope: NonNullable<AgentSkillItem["scope"]>,
    mode: "directory" | "agent-root" | "child" | "manifest",
    filter: SkillEntryFilter = EMPTY_SKILL_FILTER,
    pluginName?: string,
  ): void => {
    const info = statIfPresent(directory);
    if (info?.isFile() === true && mode === "manifest") {
      if (budget.remainingEntries <= 0) return;
      budget.remainingEntries -= 1;
      if (matchesSkillFilter(basename(dirname(directory)), filter)) {
        addSkillFile(directory, scope, pluginName);
      }
      return;
    }
    if (info?.isDirectory() !== true) return;
    const entries = readDirIfPresent(directory);
    if (entries === undefined || entries.length > budget.remainingEntries) return;
    budget.remainingEntries -= entries.length;

    const sortedEntries = entries.toSorted();
    const skillFileName = sortedEntries.find((entry) => entry.toLowerCase() === "skill.md");
    // agy treats `.agent(s)/skills` roots as collections, never a single skill.
    if (skillFileName !== undefined && mode !== "agent-root") {
      if (matchesSkillFilter(basename(directory), filter)) {
        addSkillFile(join(directory, skillFileName), scope, pluginName);
      }
      return;
    }
    if (mode === "child") return;
    const children = sortedEntries
      .filter((entry) => matchesSkillFilter(entry, filter))
      .map((entry) => ({ entry, sortKey: skillPathSortKey(entry) }))
      .toSorted((left, right) =>
        left.sortKey < right.sortKey ? -1 : left.sortKey > right.sortKey ? 1 : 0,
      );
    for (const { entry } of children) {
      scanDirectory(join(directory, entry), scope, "child", EMPTY_SKILL_FILTER, pluginName);
    }
  };

  const scanSkillsConfig = (
    configPath: string,
    baseDir: string,
    scope: NonNullable<AgentSkillItem["scope"]>,
    filter: SkillEntryFilter,
    visited: ReadonlySet<string>,
    depth: number,
  ): void => {
    if (depth > MAX_INHERIT_DEPTH) return;
    const resolvedConfig = resolve(configPath);
    if (visited.has(resolvedConfig)) return;
    const info = statIfPresent(resolvedConfig);
    if (info?.isFile() !== true) return;
    if (info.size > Math.min(MAX_SKILL_BYTES, budget.remainingBytes)) return;
    let raw: string;
    try {
      raw = readFileSync(resolvedConfig, "utf8");
    } catch {
      return;
    }
    budget.remainingBytes -= Buffer.byteLength(raw, "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;

    const nextVisited = new Set(visited);
    nextVisited.add(resolvedConfig);
    for (const inherited of parseSkillConfigEntries(parsed["inherits"])) {
      const inheritedPath = resolveSkillsConfigPath(inherited.path, baseDir);
      scanSkillsConfig(
        inheritedPath,
        dirname(inheritedPath),
        scope,
        narrowSkillFilter(filter, inherited),
        nextVisited,
        depth + 1,
      );
    }
    for (const entry of parseSkillConfigEntries(parsed["entries"])) {
      const entryDir = resolveSkillsConfigPath(entry.path, baseDir);
      scanDirectory(entryDir, scope, "manifest", narrowSkillFilter(filter, entry));
    }
  };

  const roots: {
    directory: string;
    scope: NonNullable<AgentSkillItem["scope"]>;
    agentRoot?: boolean;
  }[] = [
    { directory: userSkillRoot(profileConfigSkills, globalConfigSkills), scope: "user" },
    { directory: resolve(input.cwd, ".gemini", "skills"), scope: "project" },
    { directory: userSkillRoot(profileCliSkills, globalCliSkills), scope: "user" },
    { directory: resolve(input.cwd, ".agents", "skills"), scope: "project", agentRoot: true },
    { directory: resolve(input.cwd, ".agent", "skills"), scope: "project", agentRoot: true },
  ];
  for (const root of roots) {
    scanDirectory(root.directory, root.scope, root.agentRoot ? "agent-root" : "directory");
  }

  const skillConfigs: {
    configPath: string;
    baseDir: string;
    scope: NonNullable<AgentSkillItem["scope"]>;
  }[] = [
    {
      configPath: resolve(input.cwd, ".agents", "skills.json"),
      baseDir: input.cwd,
      scope: "project",
    },
    {
      configPath: resolve(input.cwd, ".agent", "skills.json"),
      baseDir: input.cwd,
      scope: "project",
    },
    {
      configPath: join(profileDirectory, "config", "skills.json"),
      baseDir: join(profileDirectory, "config"),
      scope: "user",
    },
    {
      configPath: join(globalGeminiHome, "config", "skills.json"),
      baseDir: join(globalGeminiHome, "config"),
      scope: "user",
    },
  ];
  for (const config of skillConfigs) {
    scanSkillsConfig(
      config.configPath,
      config.baseDir,
      config.scope,
      EMPTY_SKILL_FILTER,
      new Set(),
      0,
    );
  }

  const pluginsDirectory = join(profileDirectory, "config", "plugins");
  const plugins = readDirIfPresent(pluginsDirectory);
  if (plugins !== undefined && plugins.length > 0) {
    let pluginPreferences: Record<string, unknown> | undefined;
    const configPath = join(profileDirectory, "config", "config.json");
    const configInfo = statIfPresent(configPath);
    if (configInfo?.isFile() === true && configInfo.size <= MAX_SKILL_BYTES) {
      try {
        const config: unknown = JSON.parse(readFileSync(configPath, "utf8"));
        if (isRecord(config) && isRecord(config["plugins"])) {
          pluginPreferences = config["plugins"];
        }
      } catch {
        // Malformed plugin config leaves all plugins at their manifest defaults.
      }
    }
    for (const plugin of plugins.toSorted()) {
      const pref = pluginPreferences?.[plugin];
      const enabled =
        isRecord(pref) && typeof pref["enabled"] === "boolean" ? pref["enabled"] : undefined;
      if (enabled === false) continue;
      const pluginDirectory = join(pluginsDirectory, plugin);
      if (statIfPresent(pluginDirectory)?.isDirectory() !== true) continue;
      let manifestSkillPaths: string[] | undefined;
      for (const segments of PLUGIN_MANIFEST_PATHS) {
        const manifestPath = join(pluginDirectory, ...segments);
        const info = statIfPresent(manifestPath);
        if (info?.isFile() !== true) continue;
        if (info.size > Math.min(MAX_SKILL_BYTES, budget.remainingBytes)) {
          manifestSkillPaths = undefined;
          break;
        }
        try {
          const raw = readFileSync(manifestPath, "utf8").replace(/^\uFEFF/, "");
          budget.remainingBytes -= Buffer.byteLength(raw, "utf8");
          const manifest: unknown = JSON.parse(raw);
          if (!isRecord(manifest)) {
            manifestSkillPaths = undefined;
            break;
          }
          if (manifest["disabled"] === true && enabled !== true) {
            manifestSkillPaths = undefined;
            break;
          }
          const schema = manifest["$schema"];
          if (typeof schema === "string" && schema.startsWith(AGENT_PLUGINS_SCHEMA_PREFIX)) {
            manifestSkillPaths = [];
            break;
          }
          const rawSkills = manifest["skills"];
          const list =
            typeof rawSkills === "string"
              ? [rawSkills]
              : Array.isArray(rawSkills) && rawSkills.every((s) => typeof s === "string")
                ? rawSkills
                : [];
          manifestSkillPaths = list.map((entry) => resolve(pluginDirectory, entry));
        } catch {
          manifestSkillPaths = undefined;
        }
        break;
      }
      if (manifestSkillPaths === undefined) continue;
      scanDirectory(
        join(pluginDirectory, "skills"),
        "plugin",
        "directory",
        EMPTY_SKILL_FILTER,
        plugin,
      );
      for (const skillPath of manifestSkillPaths) {
        scanDirectory(skillPath, "plugin", "manifest", EMPTY_SKILL_FILTER, plugin);
      }
    }
  }

  // Bundled skills are scanned last so user/project/plugin skills win on name collisions.
  scanDirectory(
    join(profileDirectory, "antigravity-acp", "builtin", "skills"),
    ANTIGRAVITY_BUILTIN_SKILL_SCOPE,
    "directory",
  );

  return [...skillsByName.values()].toSorted((left, right) => left.name.localeCompare(right.name));
}

/** Offer a bundled `system` skill only when agy also advertises it in `available_commands_update`. */
export function offeredAntigravitySkills(
  skills: readonly AgentSkillItem[],
  commands: readonly AgentCommandItem[],
): AgentSkillItem[] {
  const commandNames = new Set(commands.map((command) => command.name));
  return skills.filter(
    (skill) => skill.scope !== ANTIGRAVITY_BUILTIN_SKILL_SCOPE || commandNames.has(skill.name),
  );
}

/** Rewrites validated `$name` skill mentions (at or after `mentionsFrom`) to `/name` for agy. */
export function rewriteAntigravitySkillMentions(
  text: string,
  skills: readonly AgentSkillItem[],
  mentionsFrom = 0,
): string {
  const allowed = new Set(skills.map((skill) => skill.name));
  if (allowed.size === 0) return text;
  const mentions = collectSkillMentions(text, mentionsFrom).filter((mention) =>
    allowed.has(mention.name),
  );
  if (mentions.length === 0) return text;
  let result = "";
  let cursor = 0;
  for (const mention of mentions) {
    result += `${text.slice(cursor, mention.start)}/${mention.name}`;
    cursor = mention.end;
  }
  return result + text.slice(cursor);
}
