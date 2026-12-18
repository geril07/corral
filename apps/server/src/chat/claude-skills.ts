// Synchronous filesystem scanner for Claude Code skills, honoring CLAUDE_CONFIG_DIR,
// project `.claude/skills`, `--add-dir`, `--plugin-dir`, `CLAUDE_CODE_PLUGIN_DIRS`,
// installed plugins and `skillOverrides`. Adapted from T3 Code's ClaudeSkills.ts (MIT License).
import type { AgentCommandItem, AgentSkillItem } from "@corral/protocol/chat";
import { parse as parseJsonc } from "jsonc-parser";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseSkillFrontmatter } from "./skill-frontmatter.ts";
import { SKILL_MENTION_PATTERN } from "./skill-mentions.ts";

export interface DiscoveredClaudeSkill {
  readonly name: string;
  readonly path: string;
  readonly enabled: boolean;
  readonly scope: "user" | "project" | "plugin";
  readonly description?: string;
  readonly userInvocationOnly?: boolean;
  readonly userInvocable?: boolean;
}

interface ClaudeSkillRoot {
  readonly directory: string;
  readonly scope: "user" | "project" | "plugin";
  readonly prefix?: string;
}

interface SkillOverride {
  readonly enabled: boolean;
  readonly userInvocationOnly: boolean;
}

const SYNCED_SKILL_PREFIX = "anthropic-skills";
const VALID_OVERRIDE_VALUES = new Set(["on", "name-only", "user-invocable-only", "off"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readTextIfPresent(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

function readDirIfPresent(directory: string): string[] {
  try {
    return readdirSync(directory);
  } catch {
    return [];
  }
}

function parseLenientJson(contents: string): Record<string, unknown> | undefined {
  try {
    const errors: { error: number; offset: number; length: number }[] = [];
    const parsed: unknown = parseJsonc(contents, errors, {
      allowTrailingComma: true,
      disallowComments: false,
    });
    return errors.length === 0 && isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function parseStrictJson(contents: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(contents);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function expandHome(value: string, home: string): string {
  return value === "~" || value.startsWith("~/") ? home + value.slice(1) : value;
}

function pluginNameKey(name: string): string {
  return name.normalize("NFC").toLowerCase();
}

function isInsideDirectory(directory: string, candidate: string): boolean {
  const rel = relative(directory, candidate);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function resolveRealPath(target: string): string | undefined {
  try {
    return realpathSync(target);
  } catch {
    return undefined;
  }
}

function windowsEnvValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const lower = name.toLowerCase();
  return Object.entries(env)
    .find(([key]) => key.toLowerCase() === lower)?.[1]
    ?.trim();
}

function claudeManagedDirectory(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (platform === "darwin") return "/Library/Application Support/ClaudeCode";
  if (platform === "win32") {
    const programFiles = windowsEnvValue(env, "ProgramFiles");
    return programFiles ? join(programFiles, "ClaudeCode") : undefined;
  }
  return "/etc/claude-code";
}

function claudeManagedSettingsPaths(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  const managed = claudeManagedDirectory(platform, env);
  const programData = platform === "win32" ? windowsEnvValue(env, "ProgramData") : undefined;
  return [
    ...(programData ? [join(programData, "ClaudeCode", "managed-settings.json")] : []),
    ...(managed ? [join(managed, "managed-settings.json")] : []),
  ];
}

function findRepositoryRoot(cwd: string): string | undefined {
  let current = resolve(cwd);
  for (;;) {
    if (existsSync(join(current, ".git"))) return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function parseGitfileTarget(contents: string): string | undefined {
  const firstLine = contents.split(/\r?\n/, 1)[0]?.trim() ?? "";
  return firstLine.startsWith("gitdir:") ? firstLine.slice("gitdir:".length).trim() : undefined;
}

function findPluginRepositoryRoot(cwd: string): string | undefined {
  const root = findRepositoryRoot(cwd);
  if (root === undefined) return undefined;
  const gitFile = readTextIfPresent(join(root, ".git"));
  if (gitFile === undefined) return root;
  const target = parseGitfileTarget(gitFile);
  if (!target) return root;
  const gitDirectory = resolve(root, target);
  const commonFile = readTextIfPresent(join(gitDirectory, "commondir"))?.trim();
  const worktreeFile = readTextIfPresent(join(gitDirectory, "gitdir"))?.trim();
  if (!commonFile || !worktreeFile) return root;
  const commonDirectory = resolve(gitDirectory, commonFile);
  const backlink = resolveRealPath(resolve(gitDirectory, worktreeFile));
  const worktreeGit = resolveRealPath(join(root, ".git"));
  if (
    dirname(gitDirectory) !== join(commonDirectory, "worktrees") ||
    backlink === undefined ||
    backlink !== worktreeGit
  ) {
    return root;
  }
  return basename(commonDirectory) === ".git" ? dirname(commonDirectory) : commonDirectory;
}

function parseSkillOverride(value: string): SkillOverride {
  switch (value) {
    case "off":
      return { enabled: false, userInvocationOnly: false };
    case "user-invocable-only":
      return { enabled: true, userInvocationOnly: true };
    default:
      return { enabled: true, userInvocationOnly: false };
  }
}

function claudeSettingsPaths(
  configDirPath: string,
  cwd: string | undefined,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  repositoryRoot: string | undefined,
): string[] {
  const root = repositoryRoot !== undefined && repositoryRoot !== cwd ? repositoryRoot : undefined;
  return [
    join(configDirPath, "settings.json"),
    ...(cwd
      ? [join(cwd, ".claude", "settings.json"), join(cwd, ".claude", "settings.local.json")]
      : []),
    ...(root ? [join(root, ".claude", "settings.local.json")] : []),
    ...claudeManagedSettingsPaths(platform, env),
  ];
}

function readSkillSettings(
  configDirPath: string,
  cwd: string | undefined,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
) {
  const skillOverrides = new Map<string, SkillOverride>();
  const enabledPlugins = new Map<string, boolean>();
  const managedPluginNames = new Set<string>();
  const managedPaths = new Set(claudeManagedSettingsPaths(platform, env));
  const repositoryRoot = cwd === undefined ? undefined : findRepositoryRoot(cwd);
  let inlinePluginDirsEnv: string | undefined;

  for (const settingsPath of claudeSettingsPaths(
    configDirPath,
    cwd,
    platform,
    env,
    repositoryRoot,
  )) {
    const contents = readTextIfPresent(settingsPath);
    if (contents === undefined) continue;
    const parsed = parseLenientJson(contents);
    if (parsed === undefined) continue;

    // Claude validates skillOverrides as a whole map: one invalid entry drops every override in that file.
    const rawOverrides = parsed["skillOverrides"];
    if (isRecord(rawOverrides)) {
      const entries = Object.entries(rawOverrides);
      if (
        entries.every(([, value]) => typeof value === "string" && VALID_OVERRIDE_VALUES.has(value))
      ) {
        for (const [name, value] of entries) {
          skillOverrides.set(name, parseSkillOverride(value as string));
        }
      }
    }

    const rawEnabledPlugins = parsed["enabledPlugins"];
    if (isRecord(rawEnabledPlugins)) {
      for (const [key, enabled] of Object.entries(rawEnabledPlugins)) {
        if (typeof enabled === "boolean") {
          enabledPlugins.set(key, enabled);
          if (managedPaths.has(settingsPath) && key.includes("@")) {
            managedPluginNames.add(pluginNameKey(key.slice(0, key.indexOf("@"))));
          }
        } else {
          enabledPlugins.delete(key);
        }
      }
    }

    const isProjectSettings =
      cwd !== undefined && settingsPath === join(cwd, ".claude", "settings.json");
    if (!isProjectSettings && isRecord(parsed["env"])) {
      const pluginDirs = parsed["env"]["CLAUDE_CODE_PLUGIN_DIRS"];
      if (typeof pluginDirs === "string") inlinePluginDirsEnv = pluginDirs;
    }
  }

  return { skillOverrides, enabledPlugins, managedPluginNames, inlinePluginDirsEnv };
}

function resolveClaudeConfigDir(
  env: NodeJS.ProcessEnv,
  cwd: string | undefined,
  home: string,
): string {
  const explicit = env["CLAUDE_CONFIG_DIR"]?.trim() ?? "";
  if (explicit.length > 0) {
    return cwd ? resolve(cwd, explicit) : resolve(explicit);
  }
  return join(home, ".claude");
}

function extractAddDirs(args: readonly string[] | undefined): string[] {
  if (!args || args.length === 0) return [];
  const directories: string[] = [];
  let collecting = false;
  for (const token of args) {
    if (token === "--") break;
    if (token === "--add-dir") {
      collecting = true;
    } else if (token.startsWith("--add-dir=")) {
      directories.push(token.slice("--add-dir=".length));
      collecting = false;
    } else if (token.startsWith("-")) {
      collecting = false;
    } else if (collecting) {
      directories.push(token);
    }
  }
  return directories;
}

function extractPluginDirs(args: readonly string[] | undefined): string[] {
  if (!args || args.length === 0) return [];
  const directories: string[] = [];
  for (let index = 0; index < args.length && args[index] !== "--"; index += 1) {
    const token = args[index]!;
    if (token.startsWith("--plugin-dir=")) {
      directories.push(token.slice("--plugin-dir=".length));
      continue;
    }
    if (token === "--plugin-dir") {
      const next = args[index + 1];
      if (next !== undefined && !next.startsWith("--")) {
        directories.push(next);
        index += 1;
      }
    }
  }
  return directories;
}

function readPluginManifest(pluginPath: string):
  | {
      name?: string;
      skills?: string | string[];
      defaultEnabled?: unknown;
    }
  | undefined {
  const contents = readTextIfPresent(join(pluginPath, ".claude-plugin", "plugin.json"));
  if (contents === undefined) return undefined;
  const parsed = parseStrictJson(contents);
  if (parsed === undefined) return undefined;
  const rawName = parsed["name"];
  const rawSkills = parsed["skills"];
  return {
    ...(typeof rawName === "string" && rawName.trim().length > 0 ? { name: rawName.trim() } : {}),
    ...(typeof rawSkills === "string"
      ? { skills: rawSkills }
      : Array.isArray(rawSkills) && rawSkills.every((entry) => typeof entry === "string")
        ? { skills: rawSkills }
        : {}),
    ...(Object.hasOwn(parsed, "defaultEnabled")
      ? { defaultEnabled: parsed["defaultEnabled"] }
      : {}),
  };
}

function containedSkillDirectories(installPath: string, declared: readonly string[]): string[] {
  const canonicalInstall = resolveRealPath(installPath);
  if (canonicalInstall === undefined) return [];
  const directories: string[] = [];
  for (const rel of declared) {
    const directory = resolve(installPath, rel);
    if (!isInsideDirectory(installPath, directory)) continue;
    const canonicalDir = resolveRealPath(directory);
    if (canonicalDir !== undefined && isInsideDirectory(canonicalInstall, canonicalDir)) {
      directories.push(directory);
    }
  }
  return directories;
}

function pluginSkillRoots(
  installPath: string,
  prefix: string,
  manifest: ReturnType<typeof readPluginManifest>,
  entrySkills?: readonly string[],
): ClaudeSkillRoot[] {
  const defaultDirectory = join(installPath, "skills");
  const entryDirectories =
    entrySkills === undefined ? [] : containedSkillDirectories(installPath, entrySkills);
  if (entryDirectories.length > 0) {
    return entryDirectories.map((directory) => ({
      directory: directory === installPath ? defaultDirectory : directory,
      scope: "plugin",
      prefix,
    }));
  }
  const roots: ClaudeSkillRoot[] = [];
  const hasDefault = existsSync(defaultDirectory);
  if (hasDefault) roots.push({ directory: defaultDirectory, scope: "plugin", prefix });
  const declared = manifest?.skills;
  if (declared === undefined && !hasDefault && existsSync(join(installPath, "SKILL.md"))) {
    roots.push({ directory: installPath, scope: "plugin", prefix });
  }
  const declaredList =
    declared === undefined ? [] : typeof declared === "string" ? [declared] : declared;
  for (const directory of containedSkillDirectories(installPath, declaredList)) {
    roots.push({ directory, scope: "plugin", prefix });
  }
  return roots;
}

function expandInlinePluginDirectory(directory: string): string[] {
  for (const component of [join(".claude-plugin", "plugin.json"), "skills", "SKILL.md"]) {
    if (existsSync(join(directory, component))) return [directory];
  }
  return readDirIfPresent(directory)
    .toSorted()
    .map((child) => join(directory, child))
    .filter((child) => existsSync(join(child, ".claude-plugin", "plugin.json")));
}

function discoverInlinePluginSkillRoots(
  args: readonly string[] | undefined,
  envPluginDirs: string | undefined,
  cwd: string | undefined,
  home: string,
  platform: NodeJS.Platform,
  enabledPlugins: ReadonlyMap<string, boolean>,
  managedPluginNames: ReadonlySet<string>,
): { roots: ClaudeSkillRoot[]; names: Set<string> } {
  const roots: ClaudeSkillRoot[] = [];
  const names = new Set<string>();
  const seen = new Set<string>();
  const directories = [
    ...extractPluginDirs(args)
      .filter((dir) => dir.length > 0 && (cwd !== undefined || isAbsolute(dir)))
      .map((dir) => resolve(cwd ?? ".", dir)),
    ...(envPluginDirs ?? "")
      .split(platform === "win32" ? ";" : ":")
      .map((entry) => expandHome(entry.trim(), home))
      .filter((dir) => dir.length > 0 && isAbsolute(dir))
      .map((dir) => resolve(dir)),
  ];

  for (const directory of directories) {
    for (const installPath of expandInlinePluginDirectory(directory)) {
      if (seen.has(installPath)) continue;
      seen.add(installPath);
      const manifest = readPluginManifest(installPath);
      const prefix = manifest?.name ?? basename(installPath);
      const setting = enabledPlugins.get(`${prefix}@inline`);
      if (setting === false || (setting === undefined && manifest?.defaultEnabled === false)) {
        continue;
      }
      if (managedPluginNames.has(pluginNameKey(prefix))) continue;
      names.add(pluginNameKey(prefix));
      roots.push(...pluginSkillRoots(installPath, prefix, manifest));
    }
  }
  return { roots, names };
}

function discoverInstalledPluginSkillRoots(
  configDirPath: string,
  cwd: string | undefined,
  home: string,
  env: NodeJS.ProcessEnv,
  enabledPlugins: ReadonlyMap<string, boolean>,
  inlinePluginNames: ReadonlySet<string>,
): ClaudeSkillRoot[] {
  const pluginCacheOverride = env["CLAUDE_CODE_PLUGIN_CACHE_DIR"];
  const pluginsPath = pluginCacheOverride
    ? resolve(cwd ?? ".", expandHome(pluginCacheOverride, home))
    : join(configDirPath, "plugins");
  const installedRaw = readTextIfPresent(join(pluginsPath, "installed_plugins.json"));
  if (installedRaw === undefined) return [];
  const installed = parseStrictJson(installedRaw);
  const pluginsRecord = installed?.["plugins"];
  if (!isRecord(pluginsRecord)) return [];

  const workspace = cwd === undefined ? undefined : (resolveRealPath(cwd) ?? resolve(cwd));
  const repositoryRoot = workspace === undefined ? undefined : findPluginRepositoryRoot(workspace);
  const projectRepoRoots = new Map<string, string | undefined>();
  const knownMarketplacesRaw = readTextIfPresent(join(pluginsPath, "known_marketplaces.json"));
  const knownMarketplaces = knownMarketplacesRaw
    ? (parseStrictJson(knownMarketplacesRaw) ?? {})
    : {};
  const marketplaceCache = new Map<
    string,
    { directory: string | undefined; entries: readonly unknown[] }
  >();

  const readMarketplaceEntry = (marketplace: string, plugin: string) => {
    let cached = marketplaceCache.get(marketplace);
    if (cached === undefined) {
      const known = knownMarketplaces[marketplace];
      const installLocation =
        isRecord(known) && typeof known["installLocation"] === "string"
          ? known["installLocation"]
          : undefined;
      const sourceType =
        isRecord(known) &&
        isRecord(known["source"]) &&
        typeof known["source"]["source"] === "string"
          ? known["source"]["source"]
          : undefined;
      const manifestRaw =
        installLocation === undefined
          ? undefined
          : readTextIfPresent(join(installLocation, ".claude-plugin", "marketplace.json"));
      const manifest = manifestRaw ? parseStrictJson(manifestRaw) : undefined;
      cached = {
        directory: sourceType === "directory" ? installLocation : undefined,
        entries: Array.isArray(manifest?.["plugins"]) ? manifest["plugins"] : [],
      };
      marketplaceCache.set(marketplace, cached);
    }
    const entry = cached.entries.find(
      (candidate) => isRecord(candidate) && candidate["name"] === plugin,
    );
    if (!isRecord(entry) || typeof entry["source"] !== "string") return {};
    const source = entry["source"];
    const sourcePath =
      cached.directory === undefined ? undefined : resolve(cached.directory, source);
    const livePath =
      sourcePath !== undefined &&
      cached.directory !== undefined &&
      isInsideDirectory(cached.directory, sourcePath)
        ? sourcePath
        : undefined;
    const isRootSource = source.split(/[\\/]/).every((seg) => seg === "" || seg === ".");
    const rawSkills = entry["skills"];
    const entrySkills =
      !isRootSource || rawSkills === undefined
        ? undefined
        : typeof rawSkills === "string"
          ? [rawSkills]
          : Array.isArray(rawSkills) && rawSkills.every((item) => typeof item === "string")
            ? rawSkills
            : undefined;
    return { livePath, entrySkills };
  };

  const roots: ClaudeSkillRoot[] = [];
  for (const [key, rawEntries] of Object.entries(pluginsRecord).toSorted(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (enabledPlugins.get(key) !== true || !Array.isArray(rawEntries)) continue;
    const applicable = rawEntries.filter((entry): entry is Record<string, unknown> => {
      if (!isRecord(entry)) return false;
      const scope = entry["scope"];
      const installPath = entry["installPath"];
      if (typeof installPath !== "string" || installPath.length === 0) return false;
      if (scope === "user" || scope === "managed") return true;
      if (scope !== "project" && scope !== "local") return false;
      const projectPath = entry["projectPath"];
      if (typeof projectPath !== "string" || projectPath.length === 0 || workspace === undefined) {
        return false;
      }
      const resolvedProject = resolve(projectPath);
      if (resolvedProject === workspace) return true;
      if (repositoryRoot === undefined) return false;
      if (!projectRepoRoots.has(resolvedProject)) {
        projectRepoRoots.set(resolvedProject, findPluginRepositoryRoot(resolvedProject));
      }
      return projectRepoRoots.get(resolvedProject) === repositoryRoot;
    });
    if (applicable.length === 0) continue;
    const install =
      applicable.find((record) =>
        existsSync(resolve(cwd ?? ".", record["installPath"] as string)),
      ) ?? applicable[0]!;
    const separator = key.lastIndexOf("@");
    const { livePath, entrySkills } =
      separator > 0 ? readMarketplaceEntry(key.slice(separator + 1), key.slice(0, separator)) : {};
    const installPath =
      livePath !== undefined && existsSync(livePath)
        ? livePath
        : resolve(cwd ?? ".", install["installPath"] as string);
    const manifest = readPluginManifest(installPath);
    const prefix = manifest?.name ?? key.split("@")[0];
    if (!prefix || inlinePluginNames.has(pluginNameKey(prefix))) continue;
    roots.push(...pluginSkillRoots(installPath, prefix, manifest, entrySkills));
  }
  return roots;
}

export interface DiscoverClaudeSkillsInput {
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly args?: readonly string[] | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}

/**
 * Discovers Claude Code skills from managed, user (`CLAUDE_CONFIG_DIR`), project (`.claude/skills`),
 * `--add-dir`, inline plugin (`--plugin-dir` / `CLAUDE_CODE_PLUGIN_DIRS`) and installed plugin roots.
 * First name wins.
 */
export function discoverClaudeSkillsSync(
  input: DiscoverClaudeSkillsInput,
): DiscoveredClaudeSkill[] {
  const env = input.env ?? process.env;
  const platform = input.platform ?? process.platform;
  const home = env["HOME"] || homedir();
  const cwd = input.cwd;
  const configDirPath = resolveClaudeConfigDir(env, cwd, home);
  const { skillOverrides, enabledPlugins, managedPluginNames, inlinePluginDirsEnv } =
    readSkillSettings(configDirPath, cwd, platform, env);
  const managedDirectory = claudeManagedDirectory(platform, env);
  const inlinePlugins = discoverInlinePluginSkillRoots(
    input.args,
    inlinePluginDirsEnv ?? env["CLAUDE_CODE_PLUGIN_DIRS"],
    cwd,
    home,
    platform,
    enabledPlugins,
    managedPluginNames,
  );

  const roots: ClaudeSkillRoot[] = [
    ...(managedDirectory
      ? [{ directory: join(managedDirectory, ".claude", "skills"), scope: "user" as const }]
      : []),
    { directory: join(configDirPath, "skills"), scope: "user" },
    ...(cwd ? [{ directory: join(cwd, ".claude", "skills"), scope: "project" as const }] : []),
    ...extractAddDirs(input.args)
      .filter((dir) => dir.length > 0 && (cwd !== undefined || isAbsolute(dir)))
      .map((dir) => ({
        directory: join(resolve(cwd ?? ".", dir), ".claude", "skills"),
        scope: "project" as const,
      })),
    ...inlinePlugins.roots,
    ...discoverInstalledPluginSkillRoots(
      configDirPath,
      cwd,
      home,
      env,
      enabledPlugins,
      inlinePlugins.names,
    ),
  ];

  const skillsByName = new Map<string, DiscoveredClaudeSkill>();
  for (const root of roots) {
    let singleSkill = false;
    if (root.prefix !== undefined) {
      try {
        singleSkill = statSync(join(root.directory, "SKILL.md")).isFile();
      } catch {
        singleSkill = false;
      }
    }
    const entries = singleSkill
      ? [basename(root.directory)]
      : readDirIfPresent(root.directory).toSorted();

    for (const entry of entries) {
      const skillPath = singleSkill
        ? join(root.directory, "SKILL.md")
        : join(root.directory, entry, "SKILL.md");
      const contents = readTextIfPresent(skillPath);
      if (contents === undefined) continue;
      const frontmatter = parseSkillFrontmatter(contents);
      if (frontmatter.kind === "malformed") continue;

      const directoryName = entry.trim();
      if (!directoryName) continue;
      let name = directoryName;
      if (root.prefix === undefined) {
        const names = [directoryName, frontmatter.kind === "parsed" ? frontmatter.name : undefined];
        const reserved = (candidate?: string) =>
          candidate?.toLowerCase() === SYNCED_SKILL_PREFIX ||
          candidate?.toLowerCase().startsWith(`${SYNCED_SKILL_PREFIX}:`) === true;
        if (names.some(reserved)) continue;
      } else {
        const declaredName = singleSkill && frontmatter.kind === "parsed" ? frontmatter.name : "";
        const unprefixed = declaredName?.startsWith(`${root.prefix}:`)
          ? declaredName.slice(root.prefix.length + 1)
          : declaredName;
        name = `${root.prefix}:${(unprefixed || entry).replace(/[^a-zA-Z0-9_-]/g, "-")}`;
        const [mention] = `$${name}`.matchAll(SKILL_MENTION_PATTERN);
        if (mention?.[2] !== name) continue;
      }

      if (skillsByName.has(name)) continue;
      // Plugin skills ignore skillOverrides.
      const override = root.prefix === undefined ? skillOverrides.get(name) : undefined;
      const userInvocationOnly =
        (frontmatter.kind === "parsed" && frontmatter.userInvocationOnly === true) ||
        override?.userInvocationOnly === true;
      skillsByName.set(name, {
        name,
        path: skillPath,
        enabled: override?.enabled ?? true,
        scope: root.scope,
        ...(frontmatter.kind === "parsed" && frontmatter.description
          ? { description: frontmatter.description }
          : {}),
        ...(userInvocationOnly ? { userInvocationOnly: true } : {}),
        ...(frontmatter.kind === "parsed" && frontmatter.userInvocable === false
          ? { userInvocable: false }
          : {}),
      });
    }
  }

  return [...skillsByName.values()].toSorted((left, right) => left.name.localeCompare(right.name));
}

/** Filters to enabled, user-invocable skills and strips local filesystem paths. */
export function toOfferedClaudeSkills(skills: readonly DiscoveredClaudeSkill[]): AgentSkillItem[] {
  return skills
    .filter((skill) => skill.enabled && skill.userInvocable !== false)
    .map((skill) => ({
      name: skill.name,
      ...(skill.description === undefined ? {} : { description: skill.description }),
      scope: skill.scope,
      ...(skill.userInvocationOnly === true ? { userInvocationOnly: true } : {}),
    }));
}

/** Removes scanner-discovered user-invocable skill names from `/` commands so they never duplicate. */
export function dedupeClaudeCommands(
  commands: readonly AgentCommandItem[],
  skills: readonly DiscoveredClaudeSkill[],
): AgentCommandItem[] {
  const skillNames = new Set(
    skills
      .filter((skill) => skill.enabled && skill.userInvocable !== false)
      .map((skill) => skill.name),
  );
  if (skillNames.size === 0) return [...commands];
  return commands.filter((command) => !skillNames.has(command.name));
}
