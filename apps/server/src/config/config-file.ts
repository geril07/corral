import {
  ACCENT_COLOR,
  ACP_AGENT_ID,
  AgentKind,
  BUILTIN_AGENT_KINDS,
  MAX_SNOOZE_PRESETS,
  WorkspaceMode,
  SlugMode,
  defaultClientConfig,
  defaultNamingSettings,
  parseSnoozePreset,
  type AcpAgentDefinition,
  type ClientConfig,
  type ConfigProblem,
  type EnvEntry,
  type LaunchProfile,
  type NamingSettings,
  type RawKeysConfig,
  type ResolvedTaskSettings,
  type SettingSource,
  type SnoozePreset,
} from "@corral/protocol/config";
import { isValidSecretName } from "@corral/protocol/secrets";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, normalize, sep } from "node:path";
import { launchChoiceProblems, modelIdProblem } from "../agents/launch-capabilities.ts";
import { ENV_NAME, isReservedEnvName } from "../agents/launch-env.ts";
import { hasChatDriver } from "../chat/chat-drivers.ts";
import { placeholderProblem, splitCommand } from "../files/editor-command.ts";
import type { SecretReader } from "../secrets/secret-store.ts";
import { worktreeRootProblem } from "./worktree-root.ts";

const BINDINGS_PATH = "keys.bindings";
const DIRECT_PATH = "keys.direct";
const PROFILES_PATH = "profiles";
const TASKS_PATH = "tasks";
const NAMING_PATH = "naming";
const SNOOZE_PATH = "snooze";
const AGENTS_PATH = "agents";
const AGENT_ENV_PATH = "agentEnv";
const ACP_AGENTS_PATH = "acpAgents";
const EDITOR_PATH = "editor";
const PROJECTS_PATH = "projects";
const SECTIONS = new Set([
  "keys",
  PROFILES_PATH,
  TASKS_PATH,
  NAMING_PATH,
  SNOOZE_PATH,
  AGENTS_PATH,
  AGENT_ENV_PATH,
  ACP_AGENTS_PATH,
  EDITOR_PATH,
  PROJECTS_PATH,
]);
const PROFILE_KEYS = new Set([
  "name",
  "agent",
  "model",
  "provider",
  "env",
  "command",
  "args",
  "enabled",
  "accentColor",
]);
const ENV_KEYS = new Set(["targetName", "fromEnv", "secretRef"]);
const AGENT_KEYS = new Set(["enabled", "command", "displayName", "accentColor", "args", "env"]);
const ACP_AGENT_KEYS = new Set(["label", "command", "args", "env", "enabled"]);
const EDITOR_KEYS = new Set(["command"]);
const KEYS_KEYS = new Set(["prefix", "bindings", "direct"]);
const PROFILE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_PROFILE_NAME = 80;
const MAX_ENV_REFS = 32;

/** The keys `tasks` and `projects.<path>` share. */
const TASK_KEYS: ReadonlySet<string> = new Set([
  "agent",
  "profile",
  "model",
  "workspace",
  "worktreeRoot",
  "branchPrefix",
  "slugMode",
]);
const NAMING_KEYS: ReadonlySet<string> = new Set(["profile", "agent", "model", "timeoutSeconds"]);
const SNOOZE_KEYS: ReadonlySet<string> = new Set(["presets"]);

/** One full set of task settings, before or after a layer is applied. */
interface TaskValues {
  agent: AgentKind | null;
  profile: string | null;
  model: string | null;
  workspace: WorkspaceMode;
  worktreeRoot: string;
  branchPrefix: string;
  slugMode: SlugMode;
}

/** The entries one table (`tasks` or a project's) sets; a missing key falls through. */
type TaskLayer = { [K in keyof TaskValues]?: TaskValues[K] };

interface NamingValues {
  profile: string | null;
  agent: AgentKind | null;
  model: string | null;
  timeoutSeconds: number;
}

type NamingLayer = { [K in keyof NamingValues]?: NamingValues[K] };

/** The entries one `agents.<kind>` table sets; a missing key falls through to the default. */
interface AgentLayer {
  enabled?: boolean;
  command?: string;
  displayName?: string;
  accentColor?: string;
  args?: string[];
  env?: EnvEntry[];
}

/** The entries `editor` sets; a missing key falls through to the default (nothing configured). */
interface EditorLayer {
  command?: string;
}

/**
 * A kind the file disabled. Naming one from a profile or a task default is a problem rather than
 * a launch the pickers never offered, so the entry is dropped like any other invalid one.
 */
type DisabledAgents = ReadonlySet<AgentKind>;

export interface ParsedConfigFile {
  config: ClientConfig;
  profiles: LaunchProfile[];
  problems: ConfigProblem[];
  /** The server-only `editor.command`; `""` when unset. Never part of the client config. */
  editorCommand: string;
}

export interface PrivateProfile {
  id: string;
  agent: AgentKind;
  command: string | null;
  args: string[];
  enabled: boolean;
  env: EnvEntry[];
}

const NO_SECRETS: SecretReader = { get: () => undefined, sha256: () => undefined };

/**
 * Per-process key: folding a secret's digest into a profile revision lets a saved or deleted
 * secret bump the revision, but hashing the digest again keeps the result from confirming a
 * guessed value. A restart changes every revision, which is fine because revisions are compared
 * only within one server run.
 */
const SECRET_REVISION_KEY = randomBytes(32);

/**
 * File text to the effective config: the defaults with every valid entry applied, and one
 * problem per rejected entry. The caller reads the bytes; the only file access here is resolving
 * a project key through a symlink (`realpathSync`), so it matches the path the server stored.
 * `dataDir` only supplies the built-in worktree root (`<data dir>/worktrees`).
 */
export function parseConfigFile(
  text: string,
  dataDir: string,
  /** Which agents this build can show as chat; a test passes a narrower set. */
  hasDriver: (kind: AgentKind) => boolean = hasChatDriver,
  /** Explicit server-only destination for private definitions; never included in the result. */
  privateProfiles: PrivateProfile[] = [],
  /** The store a profile's `secretRef` digest reads; a watcher passes its own. */
  secrets: SecretReader = NO_SECRETS,
): ParsedConfigFile {
  const problems: ConfigProblem[] = [];
  const config = defaultClientConfig(dataDir);
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    // The parser's own message can quote the input, which may be a secret: never echo it.
    return { config, profiles: [], problems: [errorAt("", "invalid JSON")], editorCommand: "" };
  }
  if (!isPlainObject(document))
    return {
      config,
      profiles: [],
      problems: [errorAt("", "the file is not a JSON object")],
      editorCommand: "",
    };

  for (const key of Object.keys(document)) {
    if (!SECTIONS.has(key)) problems.push(errorAt(key, `unknown section "${key}"`));
  }
  // Agents first: a profile or a default may not name a disabled one.
  const agents = agentLayer(document[AGENTS_PATH], problems);
  for (const [kind, layer] of agents) {
    if (layer.enabled !== undefined)
      config.agents[kind].enabled = { value: layer.enabled, source: "global" };
    if (layer.command !== undefined)
      config.agents[kind].command = { value: layer.command, source: "global" };
    if (layer.displayName !== undefined)
      config.agents[kind].displayName = { value: layer.displayName, source: "global" };
    if (layer.accentColor !== undefined)
      config.agents[kind].accentColor = { value: layer.accentColor, source: "global" };
    if (layer.args !== undefined)
      config.agents[kind].args = { value: layer.args, source: "global" };
    if (layer.env !== undefined) config.agents[kind].env = { value: layer.env, source: "global" };
  }
  const sharedEnv = profileEnv(document[AGENT_ENV_PATH], AGENT_ENV_PATH, problems);
  if (sharedEnv !== undefined) config.agentEnv = sharedEnv;
  const disabled: DisabledAgents = new Set(
    AgentKind.options.filter((kind) => !config.agents[kind].enabled.value),
  );
  config.acpAgents = acpAgentsLayer(document[ACP_AGENTS_PATH], problems);
  const editor = editorLayer(document[EDITOR_PATH], problems);
  const profiles = validProfiles(
    document["profiles"],
    problems,
    disabled,
    privateProfiles,
    secrets,
  );
  const profilesById = new Map(profiles.map((profile) => [profile.id, profile]));
  const tasks = taskLayer(document[TASKS_PATH], TASKS_PATH, problems, profilesById, disabled);
  const naming = namingLayer(document[NAMING_PATH], problems, profilesById, disabled);
  const snooze = snoozeLayer(document[SNOOZE_PATH], problems);
  config.tasks = chatOnlyAgent(
    resolveTaskSettings(tasks, undefined, dataDir),
    TASKS_PATH,
    problems,
    profilesById,
    hasDriver,
  );
  config.naming = resolvedNaming(naming);
  if (snooze.presets !== undefined)
    config.snooze.presets = { value: snooze.presets, source: "global" };
  config.projects = resolvedProjects(
    document[PROJECTS_PATH],
    tasks,
    dataDir,
    problems,
    profilesById,
    disabled,
    hasDriver,
  );
  // Keybindings are the client's: the server forwards the raw overrides and checks only that the
  // JSON shape is one the client can resolve, so an unknown action name survives to its validator.
  config.keys = rawKeys(document["keys"], problems);
  return { config, profiles, problems, editorCommand: editor.command ?? "" };
}

/**
 * The keys the server can check without owning the keymap: `prefix` is a non-empty string,
 * `bindings` and `direct` are string-or-null maps. An empty string is an unbind, exactly like
 * `null`; unknown action or command names stay verbatim for the client.
 */
function rawKeys(value: unknown, problems: ConfigProblem[]): RawKeysConfig {
  if (value === undefined) return { bindings: {}, direct: {} };
  if (!isPlainObject(value)) {
    problems.push(errorAt("keys", `expected an object, got ${describe(value)}`));
    return { bindings: {}, direct: {} };
  }
  for (const key of Object.keys(value)) {
    if (!KEYS_KEYS.has(key)) problems.push(errorAt(`keys.${key}`, `unknown key "${key}"`));
  }
  const config: RawKeysConfig = { bindings: {}, direct: {} };
  const prefix = value["prefix"];
  if (prefix !== undefined) {
    if (typeof prefix !== "string") {
      problems.push(errorAt("keys.prefix", `expected a string, got ${describe(prefix)}`));
    } else if (prefix === "") {
      problems.push(errorAt("keys.prefix", "the prefix may not be empty"));
    } else {
      config.prefix = prefix;
    }
  }
  config.bindings = bindingMap(value["bindings"], BINDINGS_PATH, problems);
  config.direct = bindingMap(value["direct"], DIRECT_PATH, problems);
  return config;
}

function bindingMap(
  value: unknown,
  path: string,
  problems: ConfigProblem[],
): Record<string, string | null> {
  const bindings: Record<string, string | null> = {};
  if (value === undefined) return bindings;
  if (!isPlainObject(value)) {
    problems.push(errorAt(path, `expected an object, got ${describe(value)}`));
    return bindings;
  }
  for (const [key, chord] of Object.entries(value)) {
    // A plain object cannot hold `__proto__` as an own key: assigning it would rewrite the
    // prototype, and the wire schema strips it, so report it instead of losing it silently.
    if (key === "__proto__") {
      problems.push(errorAt(`${path}.${key}`, '"__proto__" is not a valid key binding name'));
      continue;
    }
    if (typeof chord === "string") bindings[key] = chord === "" ? null : chord;
    else if (chord === null) bindings[key] = null;
    else problems.push(errorAt(`${path}.${key}`, `expected a string, got ${describe(chord)}`));
  }
  return bindings;
}

/**
 * `agents.<kind>`: every valid entry, and one problem per rejected one. An invalid value drops
 * only itself, so a bad `command` does not take `enabled` with it. Unlike a profile, the table is
 * not all-or-nothing: each agent is independent.
 */
function agentLayer(value: unknown, problems: ConfigProblem[]): Map<AgentKind, AgentLayer> {
  const layers = new Map<AgentKind, AgentLayer>();
  if (value === undefined) return layers;
  if (!isPlainObject(value)) {
    problems.push(errorAt(AGENTS_PATH, `expected an object, got ${describe(value)}`));
    return layers;
  }
  for (const [key, entry] of Object.entries(value)) {
    const path = `${AGENTS_PATH}.${key}`;
    const kind = AgentKind.safeParse(key);
    if (!kind.success) {
      problems.push(
        errorAt(path, `unknown agent "${key}"; use one of ${AgentKind.options.join(", ")}`),
      );
      continue;
    }
    if (kind.data === "acp") {
      problems.push(
        errorAt(path, "a local ACP agent is configured under acpAgents, not under agents"),
      );
      continue;
    }
    if (!isPlainObject(entry)) {
      problems.push(errorAt(path, `expected an object, got ${describe(entry)}`));
      continue;
    }
    const layer: AgentLayer = {};
    for (const field of Object.keys(entry)) {
      if (!AGENT_KEYS.has(field))
        problems.push(errorAt(`${path}.${field}`, `unknown key "${field}"`));
    }
    const enabled = entry["enabled"];
    if (enabled !== undefined) {
      if (typeof enabled === "boolean") layer.enabled = enabled;
      else
        problems.push(
          errorAt(`${path}.enabled`, `expected true or false, got ${describe(enabled)}`),
        );
    }
    const command = entry["command"];
    if (command !== undefined) {
      const problem = agentCommandProblem(command);
      if (problem !== undefined) problems.push(errorAt(`${path}.command`, problem));
      else if (typeof command === "string") layer.command = command;
    }
    const displayName = entry["displayName"];
    if (displayName !== undefined) {
      const problem = displayNameProblem(displayName);
      if (problem !== undefined) problems.push(errorAt(`${path}.displayName`, problem));
      else if (typeof displayName === "string") layer.displayName = displayName.trim();
    }
    const accentColor = entry["accentColor"];
    if (accentColor !== undefined) {
      const normalized = parseAccentColor(accentColor);
      if (normalized === undefined)
        problems.push(errorAt(`${path}.accentColor`, "accentColor must be a #rrggbb hex color"));
      else layer.accentColor = normalized;
    }
    const rawArgs = entry["args"];
    if (rawArgs !== undefined) {
      if (!Array.isArray(rawArgs) || rawArgs.length > 64 || !rawArgs.every(validArg)) {
        problems.push(
          errorAt(
            `${path}.args`,
            "args must be an array of at most 64 strings without control characters, each at most 4096 characters",
          ),
        );
      } else {
        layer.args = rawArgs;
      }
    }
    if (entry["env"] !== undefined) {
      const parsedEnv = profileEnv(entry["env"], `${path}.env`, problems);
      if (parsedEnv !== undefined) layer.env = parsedEnv;
    }
    layers.set(kind.data, layer);
  }
  return layers;
}

/**
 * `acpAgents.<id>`: every valid local ACP agent, and one problem per rejected entry. Each entry is
 * all-or-nothing so a selectable agent always describes the process that will run, and a bad one
 * drops only itself.
 */
function acpAgentsLayer(
  value: unknown,
  problems: ConfigProblem[],
): Record<string, AcpAgentDefinition> {
  const agents: Record<string, AcpAgentDefinition> = {};
  if (value === undefined) return agents;
  if (!isPlainObject(value)) {
    problems.push(errorAt(ACP_AGENTS_PATH, `expected an object, got ${describe(value)}`));
    return agents;
  }
  for (const [id, entry] of Object.entries(value)) {
    const path = `${ACP_AGENTS_PATH}.${id}`;
    if (!ACP_AGENT_ID.test(id)) {
      problems.push(
        errorAt(
          ACP_AGENTS_PATH,
          "an ACP agent id must be lowercase letters, digits, underscore or dash, starting with a letter or digit",
        ),
      );
      continue;
    }
    if (AgentKind.safeParse(id).success) {
      problems.push(
        errorAt(ACP_AGENTS_PATH, `"${id}" is a built-in agent kind; choose another ACP agent id`),
      );
      continue;
    }
    if (!isPlainObject(entry)) {
      problems.push(errorAt(path, `expected an object, got ${describe(entry)}`));
      continue;
    }
    const issues: string[] = [];
    for (const key of Object.keys(entry)) {
      if (!ACP_AGENT_KEYS.has(key)) issues.push("unknown key in the ACP agent");
    }
    const rawLabel = entry["label"];
    const rawCommand = entry["command"];
    const labelProblem = acpLabelProblem(rawLabel);
    if (labelProblem !== undefined) issues.push(labelProblem);
    const commandProblem = acpCommandProblem(rawCommand);
    if (commandProblem !== undefined) issues.push(commandProblem);
    const rawArgs = entry["args"] ?? [];
    let args: string[] = [];
    if (!Array.isArray(rawArgs) || rawArgs.length > 64 || !rawArgs.every(validArg)) {
      issues.push(
        "args must be an array of at most 64 strings without control characters, each at most 4096 characters",
      );
    } else args = rawArgs;
    const env = profileEnv(entry["env"], path, problems);
    const rawEnabled = entry["enabled"] ?? true;
    if (typeof rawEnabled !== "boolean") issues.push("enabled must be true or false");
    if (
      issues.length > 0 ||
      env === undefined ||
      typeof rawLabel !== "string" ||
      typeof rawCommand !== "string"
    ) {
      for (const message of issues) problems.push(errorAt(path, message));
      continue;
    }
    agents[id] = {
      label: rawLabel.trim(),
      command: rawCommand,
      args,
      env,
      enabled: rawEnabled === true,
    };
  }
  return agents;
}

/** A name every picker, tab and divider shows; the raw `acp` kind is not a name. */
function acpLabelProblem(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim() === "")
    return "the ACP agent needs a non-empty label";
  if (value.length > MAX_PROFILE_NAME)
    return `the ACP agent label may be at most ${MAX_PROFILE_NAME} characters`;
  // oxlint-disable-next-line no-control-regex -- rejecting control characters is the point
  if (/[\u0000-\u001f\u007f]/.test(value))
    return "the ACP agent label may not hold control characters";
  return undefined;
}

/**
 * One executable, never a command line: `spawn` runs it without a shell, so whitespace or shell
 * syntax could only be a user's mistake (arguments belong in `args`). A bare name is looked up on
 * the server's `PATH`, like every agent's own command.
 */
function acpCommandProblem(value: unknown): string | undefined {
  if (typeof value !== "string") return `expected a string, got ${describe(value)}`;
  if (value === "") return "the command may not be empty";
  // oxlint-disable-next-line no-control-regex -- rejecting control characters is the point
  if (/[\u0000-\u001f\u007f]/.test(value)) return "the command may not hold control characters";
  if (/[\s"'`$&|;<>(){}*?!#]/.test(value))
    return "the command must be one executable without whitespace or shell syntax; put arguments in args";
  return undefined;
}

/**
 * `editor`: the command a local file link in chat runs. An invalid value drops only itself (the
 * server then falls back to `$VISUAL`/`$EDITOR`), so a typo in one key never takes the rest of the
 * file with it.
 */
function editorLayer(value: unknown, problems: ConfigProblem[]): EditorLayer {
  if (value === undefined) return {};
  if (!isPlainObject(value)) {
    problems.push(errorAt(EDITOR_PATH, `expected an object, got ${describe(value)}`));
    return {};
  }
  for (const key of Object.keys(value)) {
    if (!EDITOR_KEYS.has(key))
      problems.push(errorAt(`${EDITOR_PATH}.${key}`, `unknown key "${key}"`));
  }
  const command = value["command"];
  if (command === undefined) return {};
  if (typeof command !== "string") {
    problems.push(errorAt(`${EDITOR_PATH}.command`, `expected a string, got ${describe(command)}`));
    return {};
  }
  const problem = editorCommandProblem(command);
  if (problem !== undefined) {
    problems.push(errorAt(`${EDITOR_PATH}.command`, problem));
    return {};
  }
  return { command };
}

/**
 * `snooze` presets. A bad entry drops alone, so one typo keeps the rest of the menu; an empty
 * list is a menu that offers only the custom time.
 */
function snoozeLayer(value: unknown, problems: ConfigProblem[]): { presets?: SnoozePreset[] } {
  if (value === undefined) return {};
  if (!isPlainObject(value)) {
    problems.push(errorAt(SNOOZE_PATH, `expected an object, got ${describe(value)}`));
    return {};
  }
  for (const key of Object.keys(value)) {
    if (!SNOOZE_KEYS.has(key))
      problems.push(errorAt(`${SNOOZE_PATH}.${key}`, `unknown key "${key}"`));
  }
  const raw = value["presets"];
  if (raw === undefined) return {};
  if (!Array.isArray(raw)) {
    problems.push(errorAt(`${SNOOZE_PATH}.presets`, `expected an array, got ${describe(raw)}`));
    return {};
  }
  const presets: SnoozePreset[] = [];
  let full = false;
  raw.forEach((entry, index) => {
    const path = `${SNOOZE_PATH}.presets.${index}`;
    if (presets.length >= MAX_SNOOZE_PRESETS) {
      if (!full)
        problems.push(
          errorAt(
            `${SNOOZE_PATH}.presets`,
            `at most ${MAX_SNOOZE_PRESETS} presets; the rest are ignored`,
          ),
        );
      full = true;
      return;
    }
    if (typeof entry !== "string") {
      problems.push(errorAt(path, `expected a string, got ${describe(entry)}`));
      return;
    }
    const preset = parseSnoozePreset(entry);
    if (preset === undefined) {
      problems.push(
        errorAt(
          path,
          `"${entry}" is not a wake time; write "90m", "2h", "1d", "today 18:00", "tomorrow 09:00" or "monday 09:00"`,
        ),
      );
      return;
    }
    presets.push(preset);
  });
  return { presets };
}

/**
 * A command line that has to parse and use only the placeholders this build fills. Unlike an agent
 * command it may be a bare name: `$EDITOR=nvim` is the same shape, so a lookup on the server's
 * `PATH` is what the user expects.
 */
function editorCommandProblem(value: string): string | undefined {
  if (value.trim() === "") return "the command may not be empty";
  // oxlint-disable-next-line no-control-regex -- rejecting control characters is the point
  if (/[\u0000-\u001f\u007f]/.test(value)) return "the command may not hold control characters";
  const split = splitCommand(value);
  if ("problem" in split) return split.problem;
  return placeholderProblem(split.argv);
}

/**
 * An absolute executable path, because it replaces a lookup that starts from the server's `PATH`:
 * a bare name or a relative path would only be found from the server's own working directory, not
 * from the workspace a launch runs in.
 */
function agentCommandProblem(value: unknown): string | undefined {
  if (typeof value !== "string") return `expected a string, got ${describe(value)}`;
  if (value === "") return "the command may not be empty";
  if (!isAbsolute(value)) return "the command must be an absolute path";
  // oxlint-disable-next-line no-control-regex -- rejecting control characters is the point
  if (/[\u0000-\u001f\u007f]/.test(value)) return "the command may not hold control characters";
  return undefined;
}

/**
 * Profiles are all-or-nothing: one unknown key, bad type, reserved variable or unsupported
 * model/provider drops the whole profile, so a selectable profile always describes the launch
 * that will happen. Messages never quote a file value, which may be a secret.
 */
function validProfiles(
  value: unknown,
  problems: ConfigProblem[],
  disabled: DisabledAgents,
  privateProfiles: PrivateProfile[],
  secrets: SecretReader,
): LaunchProfile[] {
  if (value === undefined) return [];
  if (!isPlainObject(value)) {
    problems.push(errorAt(PROFILES_PATH, `expected an object, got ${describe(value)}`));
    return [];
  }
  const profiles: LaunchProfile[] = [];
  for (const [id, entry] of Object.entries(value)) {
    if (!PROFILE_ID.test(id)) {
      problems.push(
        errorAt(
          PROFILES_PATH,
          "a profile id must be letters, digits, dot, underscore or dash, starting with a letter or digit",
        ),
      );
      continue;
    }
    const path = `${PROFILES_PATH}.${id}`;
    if (!isPlainObject(entry)) {
      problems.push(errorAt(path, `expected an object, got ${describe(entry)}`));
      continue;
    }
    const issues: string[] = [];
    for (const key of Object.keys(entry)) {
      if (!PROFILE_KEYS.has(key)) issues.push("unknown key in the profile");
    }
    const name = profileName(entry["name"], issues);
    const parsedAgent = AgentKind.safeParse(entry["agent"]);
    const agent = parsedAgent.success ? parsedAgent.data : null;
    if (agent === null) issues.push(`agent must be one of ${BUILTIN_AGENT_KINDS.join(", ")}`);
    else if (agent === "acp")
      issues.push("a profile cannot name acp; configure the local agent under acpAgents");
    else if (disabled.has(agent)) issues.push(`the ${agent} agent is disabled in agents`);
    const model = textField(entry["model"], "model", issues);
    const provider = textField(entry["provider"], "provider", issues);
    const env = profileEnv(entry["env"], path, problems);
    const rawCommand = entry["command"];
    const command = rawCommand === undefined || rawCommand === "" ? null : rawCommand;
    if (
      command !== null &&
      (agentCommandProblem(command) !== undefined ||
        (typeof command === "string" && command.length > 4096))
    )
      issues.push(
        "command must be an absolute path of at most 4096 characters without control characters",
      );
    const rawArgs = entry["args"] ?? [];
    let args: string[] = [];
    if (!Array.isArray(rawArgs) || rawArgs.length > 64 || !rawArgs.every(validArg)) {
      issues.push(
        "args must be an array of at most 64 strings without control characters, each at most 4096 characters",
      );
    } else args = rawArgs;
    const rawEnabled = entry["enabled"] ?? true;
    if (typeof rawEnabled !== "boolean") issues.push("enabled must be true or false");
    const rawAccentColor = entry["accentColor"];
    let accentColor: string | null = null;
    if (rawAccentColor !== undefined && rawAccentColor !== null) {
      const normalized = parseAccentColor(rawAccentColor);
      if (normalized === undefined) issues.push("accentColor must be a #rrggbb hex color");
      else accentColor = normalized;
    }
    if (agent !== null) {
      for (const problem of launchChoiceProblems({ kind: agent, model, provider })) {
        issues.push(problem.message);
      }
    }
    if (issues.length > 0 || agent === null || env === undefined) {
      for (const message of issues) problems.push(errorAt(path, message));
      continue;
    }
    const privateProfile: PrivateProfile = {
      id,
      agent,
      command: typeof command === "string" ? command : null,
      args,
      enabled: rawEnabled === true,
      env,
    };
    privateProfiles.push(privateProfile);
    const definition = {
      id,
      name,
      agent,
      model,
      provider,
      env,
      command: privateProfile.command,
      args,
      enabled: privateProfile.enabled,
      ...(accentColor === null ? {} : { accentColor }),
    };
    profiles.push({
      ...definition,
      revision: profileRevision(definition, privateProfile, secrets),
    });
  }
  return profiles;
}

function validArg(arg: unknown): arg is string {
  return typeof arg === "string" && arg.length <= 4096 && !hasControlCharacters(arg);
}

function displayNameProblem(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim() === "")
    return "displayName must be a non-empty string";
  if (value.length > MAX_PROFILE_NAME)
    return `displayName may be at most ${MAX_PROFILE_NAME} characters`;
  if (hasControlCharacters(value)) return "displayName may not hold control characters";
  return undefined;
}

function parseAccentColor(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return ACCENT_COLOR.test(trimmed) ? trimmed.toLowerCase() : undefined;
}

function hasControlCharacters(value: string): boolean {
  // oxlint-disable-next-line no-control-regex -- these characters cannot enter process arguments or environment
  return /[\u0000-\u001f\u007f]/.test(value);
}

function profileName(value: unknown, issues: string[]): string {
  if (typeof value !== "string" || value.trim() === "") {
    issues.push("the profile needs a non-empty name");
    return "";
  }
  if (value.length > MAX_PROFILE_NAME) {
    issues.push(`the profile name may be at most ${MAX_PROFILE_NAME} characters`);
  }
  // oxlint-disable-next-line no-control-regex -- rejecting control characters is the point
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    issues.push("the profile name may not hold control characters");
  }
  return value.trim();
}

function textField(value: unknown, field: string, issues: string[]): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    issues.push(`${field} must be a string`);
    return null;
  }
  return value;
}

/**
 * Environment references only: a literal `value` is refused wherever it appears, because a
 * settings file that is safe to commit must never hold secret material. The message never quotes
 * the value. Returns `undefined` when the whole profile must be dropped.
 */
function profileEnv(
  value: unknown,
  base: string,
  problems: ConfigProblem[],
): EnvEntry[] | undefined {
  if (value === undefined) return [];
  const path = `${base}.env`;
  if (!Array.isArray(value)) {
    problems.push(
      errorAt(path, "env must be an array of { targetName, fromEnv or secretRef } objects"),
    );
    return undefined;
  }
  if (value.length > MAX_ENV_REFS) {
    problems.push(errorAt(path, `env may hold at most ${MAX_ENV_REFS} entries`));
    return undefined;
  }
  const refs: EnvEntry[] = [];
  const targets = new Set<string>();
  let ok = true;
  for (const item of value) {
    if (!isPlainObject(item)) {
      problems.push(errorAt(path, "each env entry must be an object"));
      ok = false;
      continue;
    }
    if ("value" in item) {
      problems.push(
        errorAt(
          path,
          "literal env values are not allowed in settings.json; use secretRef or fromEnv",
        ),
      );
      ok = false;
      continue;
    }
    for (const key of Object.keys(item)) {
      if (!ENV_KEYS.has(key)) {
        problems.push(errorAt(path, "an env entry holds only targetName and one source"));
        ok = false;
      }
    }
    const targetName = item["targetName"];
    const fromEnv = item["fromEnv"];
    const secretRef = item["secretRef"];
    if (typeof targetName !== "string" || !ENV_NAME.test(targetName)) {
      problems.push(errorAt(path, "env targetName must be an environment variable name"));
      ok = false;
      continue;
    }
    if ((fromEnv === undefined) === (secretRef === undefined)) {
      problems.push(errorAt(path, "env needs exactly one of fromEnv or secretRef"));
      ok = false;
      continue;
    }
    if (fromEnv !== undefined && (typeof fromEnv !== "string" || !ENV_NAME.test(fromEnv))) {
      problems.push(errorAt(path, "env fromEnv must be an environment variable name"));
      ok = false;
      continue;
    }
    // Syntax only: a dotfile must stay portable to a machine where the secret was never stored.
    if (
      secretRef !== undefined &&
      (typeof secretRef !== "string" || !isValidSecretName(secretRef))
    ) {
      problems.push(errorAt(path, "env secretRef must be a secret name"));
      ok = false;
      continue;
    }
    if (isReservedEnvName(targetName)) {
      problems.push(errorAt(path, "env may not set a reserved variable"));
      ok = false;
      continue;
    }
    if (targets.has(targetName)) {
      problems.push(errorAt(path, "env sets the same variable twice"));
      ok = false;
      continue;
    }
    targets.add(targetName);
    if (typeof fromEnv === "string") refs.push({ targetName, fromEnv });
    else if (typeof secretRef === "string") refs.push({ targetName, secretRef });
  }
  return ok ? refs : undefined;
}

/**
 * A `tasks` or `projects."<path>"` table: every valid entry, and one problem per rejected one. A
 * rejected entry is dropped alone, so the rest of the table still applies.
 */
function taskLayer(
  value: unknown,
  base: string,
  problems: ConfigProblem[],
  profilesById: ReadonlyMap<string, LaunchProfile>,
  disabled: DisabledAgents,
): TaskLayer {
  if (value === undefined) return {};
  if (!isPlainObject(value)) {
    problems.push(errorAt(base, `expected an object, got ${describe(value)}`));
    return {};
  }
  for (const key of Object.keys(value)) {
    if (key === "view") {
      problems.push(
        errorAt(`${base}.view`, "the view setting was removed: every task's agent opens as chat"),
      );
      continue;
    }
    if (!TASK_KEYS.has(key)) problems.push(errorAt(`${base}.${key}`, `unknown key "${key}"`));
  }
  const layer: TaskLayer = {};
  const agent = enabledAgent(
    choiceField(BUILTIN_AGENT_KINDS, value["agent"], `${base}.agent`, problems),
    `${base}.agent`,
    problems,
    disabled,
  );
  const profile = profileRef(value["profile"], `${base}.profile`, problems, profilesById);
  const launchedAgent = agentKeepingProfile(agent, profile, `${base}.agent`, problems);
  if (launchedAgent !== undefined) layer.agent = launchedAgent;
  if (profile !== undefined) layer.profile = profile.id;
  // A profile wins over the agent, so its agent is the one the model has to fit.
  const model = modelField(
    value["model"],
    `${base}.model`,
    profile?.agent ?? launchedAgent,
    problems,
  );
  if (model !== undefined) layer.model = model;
  const workspace = choiceField(
    WorkspaceMode.options,
    value["workspace"],
    `${base}.workspace`,
    problems,
  );
  if (workspace !== undefined) layer.workspace = workspace;
  const root = worktreeRoot(value["worktreeRoot"], `${base}.worktreeRoot`, problems);
  if (root !== undefined) layer.worktreeRoot = root;
  const prefix = branchPrefix(value["branchPrefix"], `${base}.branchPrefix`, problems);
  if (prefix !== undefined) layer.branchPrefix = prefix;
  const slugMode = choiceField(SlugMode.options, value["slugMode"], `${base}.slugMode`, problems);
  if (slugMode !== undefined) layer.slugMode = slugMode;
  return layer;
}

/** `naming`: a profile or an agent and model, and how long to wait for it. */
function namingLayer(
  value: unknown,
  problems: ConfigProblem[],
  profilesById: ReadonlyMap<string, LaunchProfile>,
  disabled: DisabledAgents,
): NamingLayer {
  if (value === undefined) return {};
  if (!isPlainObject(value)) {
    problems.push(errorAt(NAMING_PATH, `expected an object, got ${describe(value)}`));
    return {};
  }
  for (const key of Object.keys(value)) {
    if (!NAMING_KEYS.has(key))
      problems.push(errorAt(`${NAMING_PATH}.${key}`, `unknown key "${key}"`));
  }
  const layer: NamingLayer = {};
  const profile = profileRef(value["profile"], `${NAMING_PATH}.profile`, problems, profilesById);
  const agent = enabledAgent(
    choiceField(BUILTIN_AGENT_KINDS, value["agent"], `${NAMING_PATH}.agent`, problems),
    `${NAMING_PATH}.agent`,
    problems,
    disabled,
  );
  const launchedAgent = agentKeepingProfile(agent, profile, `${NAMING_PATH}.agent`, problems);
  // Naming runs unattended and must leave no session behind. OpenCode 2.2.5 has no such mode
  // (`opencode run` always persists a session) and Antigravity has no non-interactive mode at all,
  // so neither can name; the entry is dropped whole.
  const runner = profile?.agent ?? launchedAgent;
  const namesNothing =
    runner === "opencode"
      ? "opencode cannot generate names: its non-interactive mode always saves a session"
      : runner === "antigravity"
        ? "antigravity cannot generate names: its CLI has no unattended mode"
        : undefined;
  if (namesNothing !== undefined) {
    problems.push(
      errorAt(
        profile !== undefined ? `${NAMING_PATH}.profile` : `${NAMING_PATH}.agent`,
        namesNothing,
      ),
    );
  } else {
    if (profile !== undefined) layer.profile = profile.id;
    if (launchedAgent !== undefined) layer.agent = launchedAgent;
  }
  // A profile wins over the agent, so its agent is the one the model has to fit. A runner that
  // cannot name is already refused above, so its missing model flag is not a second problem.
  const model =
    namesNothing !== undefined
      ? undefined
      : modelField(
          value["model"],
          `${NAMING_PATH}.model`,
          profile?.agent ?? launchedAgent,
          problems,
        );
  if (model !== undefined) {
    // Unlike `tasks`, naming runs unattended: a model the file names no agent or profile for
    // would never run, so it is a problem of its own. A runner that was written but rejected is
    // reported as itself, and the model waits until it is fixed.
    if (value["agent"] === undefined && value["profile"] === undefined) {
      problems.push(
        errorAt(`${NAMING_PATH}.model`, "naming needs a profile or an agent to use that model"),
      );
    } else if (layer.profile !== undefined || layer.agent !== undefined) {
      layer.model = model;
    }
  }
  const timeout = timeoutSeconds(
    value["timeoutSeconds"],
    `${NAMING_PATH}.timeoutSeconds`,
    problems,
  );
  if (timeout !== undefined) layer.timeoutSeconds = timeout;
  return layer;
}

/** Each configured project's table, resolved against `tasks`. Keys match `Project.path`. */
function resolvedProjects(
  value: unknown,
  global: TaskLayer,
  dataDir: string,
  problems: ConfigProblem[],
  profilesById: ReadonlyMap<string, LaunchProfile>,
  disabled: DisabledAgents,
  hasDriver: (kind: AgentKind) => boolean,
): Record<string, ResolvedTaskSettings> {
  if (value === undefined) return {};
  if (!isPlainObject(value)) {
    problems.push(errorAt(PROJECTS_PATH, `expected an object, got ${describe(value)}`));
    return {};
  }
  const projects: Record<string, ResolvedTaskSettings> = {};
  for (const [path, entry] of Object.entries(value)) {
    const base = `${PROJECTS_PATH}."${path}"`;
    const pathProblem = projectPathProblem(path);
    if (pathProblem !== undefined) {
      problems.push(errorAt(base, pathProblem));
      continue;
    }
    if (!isPlainObject(entry)) {
      problems.push(errorAt(base, `expected an object, got ${describe(entry)}`));
      continue;
    }
    // Projects are stored by the main working tree's real path, so a symlinked key has to
    // become that path too or its overrides would never apply.
    const canonical = canonicalProjectPath(path);
    if ("problem" in canonical) {
      problems.push(errorAt(base, canonical.problem));
      continue;
    }
    const key = canonical.path;
    if (projects[key] !== undefined) {
      problems.push(errorAt(base, "another project table already resolves to this path"));
      continue;
    }
    const resolved = resolveTaskSettings(
      global,
      taskLayer(entry, base, problems, profilesById, disabled),
      dataDir,
    );
    projects[key] = chatOnlyAgent(
      launchConsistentSettings(resolved, base, problems, profilesById),
      base,
      problems,
      profilesById,
      hasDriver,
    );
  }
  return projects;
}

/**
 * A task's agent always opens as chat, so an agent without a chat driver cannot run one. The
 * problem goes where the fix is: the table that set the agent, or the project whose own agent or
 * profile made the inherited settings unusable. A project that inherits both from `tasks` is
 * covered by the problem `tasks` already got.
 */
function chatOnlyAgent(
  settings: ResolvedTaskSettings,
  base: string,
  problems: ConfigProblem[],
  profilesById: ReadonlyMap<string, LaunchProfile>,
  hasDriver: (kind: AgentKind) => boolean,
): ResolvedTaskSettings {
  const profile =
    settings.profile.value === null ? undefined : profilesById.get(settings.profile.value);
  const kind = profile?.agent ?? settings.agent.value;
  if (kind === null || hasDriver(kind)) return settings;
  const ownedHere =
    base === TASKS_PATH
      ? settings.agent.source !== "default" || settings.profile.source !== "default"
      : settings.agent.source === "project" || settings.profile.source === "project";
  if (!ownedHere) return settings;
  const path =
    base === TASKS_PATH
      ? `${TASKS_PATH}.${settings.profile.source !== "default" ? "profile" : "agent"}`
      : base;
  problems.push(errorAt(path, `the ${kind} agent has no chat driver, so it cannot run a task`));
  return settings;
}

/**
 * The post-layering half of the profile/agent rule: a profile from one layer (say the project's)
 * can meet an agent from another (say `tasks`). A launch refuses that pair, so it is reported
 * at the project's key and the agent is dropped; the profile's agent is the one that launches.
 */
function launchConsistentSettings(
  settings: ResolvedTaskSettings,
  base: string,
  problems: ConfigProblem[],
  profilesById: ReadonlyMap<string, LaunchProfile>,
): ResolvedTaskSettings {
  const profile =
    settings.profile.value === null ? undefined : profilesById.get(settings.profile.value);
  const agent = settings.agent.value;
  if (profile === undefined || agent === null || agent === profile.agent) return settings;
  problems.push(
    errorAt(
      base,
      `the profile "${profile.id}" launches ${profile.agent}, but this project resolves to the ${agent} agent`,
    ),
  );
  return { ...settings, agent: { value: null, source: "default" } };
}

/**
 * The real path of an existing key, else the key as written (the project may not exist yet).
 * Only "not there" falls back: a path that exists but cannot be resolved (permissions, a
 * symlink loop) is a problem, because its overrides could silently never apply.
 */
export function canonicalProjectPath(path: string): { path: string } | { problem: string } {
  try {
    return { path: realpathSync(path) };
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return { path };
    return { problem: `cannot resolve the project path: ${messageOf(error)}` };
  }
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

/**
 * Resolution for one project: built-in default, then `tasks`, then the
 * project's own table. The result says which layer each value came from, so no client has to
 * look it up.
 */
function resolveTaskSettings(
  global: TaskLayer,
  project: TaskLayer | undefined,
  dataDir: string,
): ResolvedTaskSettings {
  const builtin = builtinTaskValues(dataDir);
  const resolved = <K extends keyof TaskValues>(key: K) => {
    const source: SettingSource =
      project?.[key] !== undefined ? "project" : global[key] !== undefined ? "global" : "default";
    return { value: project?.[key] ?? global[key] ?? builtin[key], source };
  };
  return {
    agent: resolved("agent"),
    profile: resolved("profile"),
    model: resolved("model"),
    workspace: resolved("workspace"),
    worktreeRoot: resolved("worktreeRoot"),
    branchPrefix: resolved("branchPrefix"),
    slugMode: resolved("slugMode"),
  };
}

/**
 * The agent a table may keep: with a profile set, the profile's agent is the one that launches
 * (`launchSnapshotFor` rejects any other kind), so an explicit agent that disagrees with it is
 * reported and dropped instead of being advertised as effective.
 */
function agentKeepingProfile(
  agent: AgentKind | undefined,
  profile: LaunchProfile | undefined,
  path: string,
  problems: ConfigProblem[],
): AgentKind | undefined {
  if (agent === undefined || profile === undefined || agent === profile.agent) return agent;
  problems.push(
    errorAt(path, `the profile "${profile.id}" launches ${profile.agent}, not ${agent}`),
  );
  return undefined;
}

/** The protocol's built-in layer, without the sources: the one default definition, reused. */
function builtinTaskValues(dataDir: string): TaskValues {
  const { tasks } = defaultClientConfig(dataDir);
  return {
    agent: tasks.agent.value,
    profile: tasks.profile.value,
    model: tasks.model.value,
    workspace: tasks.workspace.value,
    worktreeRoot: tasks.worktreeRoot.value,
    branchPrefix: tasks.branchPrefix.value,
    slugMode: tasks.slugMode.value,
  };
}

/** `naming` has no per-project layer, so a value is either the built-in default or the file's. */
function resolvedNaming(layer: NamingLayer): NamingSettings {
  const defaults = defaultNamingSettings();
  const resolved = <K extends keyof NamingValues>(key: K) => {
    const applied = layer[key];
    if (applied === undefined) return defaults[key];
    const source: SettingSource = "global";
    return { value: applied, source };
  };
  return {
    profile: resolved("profile"),
    agent: resolved("agent"),
    model: resolved("model"),
    timeoutSeconds: resolved("timeoutSeconds"),
  };
}

function choiceField<T extends string>(
  options: readonly T[],
  value: unknown,
  path: string,
  problems: ConfigProblem[],
): T | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    problems.push(errorAt(path, `expected a string, got ${describe(value)}`));
    return undefined;
  }
  const match = options.find((option) => option === value);
  if (match === undefined) {
    problems.push(errorAt(path, `must be one of ${options.join(", ")}`));
    return undefined;
  }
  return match;
}

/**
 * The agent a table names, unless `agents.<kind>` disabled it: a disabled agent is not offered
 * anywhere, so a default or a naming runner pointing at it is reported and dropped.
 */
function enabledAgent(
  kind: AgentKind | undefined,
  path: string,
  problems: ConfigProblem[],
  disabled: DisabledAgents,
): AgentKind | undefined {
  if (kind === undefined || !disabled.has(kind)) return kind;
  problems.push(errorAt(path, `the ${kind} agent is disabled in agents`));
  return undefined;
}

/** A profile a setting may name: a profile that is in the file and valid, so a launch can use it. */
function profileRef(
  value: unknown,
  path: string,
  problems: ConfigProblem[],
  profilesById: ReadonlyMap<string, LaunchProfile>,
): LaunchProfile | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    problems.push(errorAt(path, `expected a string, got ${describe(value)}`));
    return undefined;
  }
  const profile = profilesById.get(value);
  if (profile === undefined) {
    problems.push(errorAt(path, `there is no valid profile with id "${value}"`));
    return undefined;
  }
  if (profile.enabled === false) {
    problems.push(errorAt(path, "the profile is disabled"));
    return undefined;
  }
  return profile;
}

/**
 * A model is checked against the agent that will run it: the profile's agent when a profile
 * wins, else the table's agent. With no agent yet, only the model id syntax can be checked.
 */
function modelField(
  value: unknown,
  path: string,
  agent: AgentKind | undefined,
  problems: ConfigProblem[],
): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    problems.push(errorAt(path, `expected a string, got ${describe(value)}`));
    return undefined;
  }
  const issue =
    agent === undefined
      ? modelIdProblem(value)
      : launchChoiceProblems({ kind: agent, model: value, provider: null }).find(
          (problem) => problem.field === "model",
        )?.message;
  if (issue !== undefined) {
    problems.push(errorAt(path, issue));
    return undefined;
  }
  return value;
}

/**
 * An absolute path or one below `~`, validated with the same rule that expands it for use.
 * The value stays as written so Settings shows what the user typed.
 */
function worktreeRoot(value: unknown, path: string, problems: ConfigProblem[]): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    problems.push(errorAt(path, `expected a string, got ${describe(value)}`));
    return undefined;
  }
  const problem = worktreeRootProblem(value);
  if (problem !== undefined) {
    problems.push(errorAt(path, problem));
    return undefined;
  }
  return value;
}

/** A prefix `<branchPrefix><slug>` has to stay usable as a branch name. */
function branchPrefix(value: unknown, path: string, problems: ConfigProblem[]): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    problems.push(errorAt(path, `expected a string, got ${describe(value)}`));
    return undefined;
  }
  const problem = branchPrefixProblem(value);
  if (problem !== undefined) {
    problems.push(errorAt(path, problem));
    return undefined;
  }
  return value;
}

function branchPrefixProblem(prefix: string): string | undefined {
  // oxlint-disable-next-line no-control-regex -- rejecting control characters is the point
  if (/[\s\u0000-\u001f\u007f~^:?*[\\]/.test(prefix))
    return "a branch prefix may not hold whitespace or any of ~ ^ : ? * [ \\";
  if (prefix.includes("..") || prefix.includes("//") || prefix.includes("@{"))
    return 'a branch prefix may not hold "..", "//" or "@{"';
  if (/^[/.-]/.test(prefix)) return "a branch prefix may not start with /, . or -";
  return undefined;
}

function timeoutSeconds(
  value: unknown,
  path: string,
  problems: ConfigProblem[],
): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    problems.push(errorAt(path, "the timeout must be a whole number of seconds, at least 1"));
    return undefined;
  }
  return value;
}

function projectPathProblem(path: string): string | undefined {
  if (!isAbsolute(path)) return "a project key must be an absolute repository path";
  if (path.endsWith(sep) || normalize(path) !== path)
    return "a project key must match the added path exactly, without a trailing separator or . and .. segments";
  return undefined;
}

function profileRevision(
  profile: Omit<LaunchProfile, "revision">,
  privateProfile: PrivateProfile,
  secrets: SecretReader,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        profile.id,
        profile.name,
        profile.agent,
        profile.model,
        profile.provider,
        profile.accentColor ?? null,
        privateProfile,
        secretRevision(privateProfile.env, secrets),
      ]),
    )
    .digest("hex")
    .slice(0, 12);
}

/**
 * Each referenced secret's current digest under the per-process key, or a `"missing"` sentinel:
 * a `secrets.set` or `secrets.delete` changes this, so the revision and any discovery cache keyed
 * on it change too, without the revision ever revealing a value.
 */
function secretRevision(env: readonly EnvEntry[], secrets: SecretReader): string {
  return JSON.stringify(
    env.map((entry) => {
      if (!("secretRef" in entry)) return [entry.targetName, "fromEnv"];
      const digest = secrets.sha256(entry.secretRef) ?? "missing";
      return [
        entry.targetName,
        createHmac("sha256", SECRET_REVISION_KEY).update(digest).digest("hex"),
      ];
    }),
  );
}

function errorAt(path: string, message: string): ConfigProblem {
  return { severity: "error", path, message };
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date)
  );
}

function describe(value: unknown): string {
  if (Array.isArray(value)) return "an array";
  if (isPlainObject(value)) return "an object";
  if (value instanceof Date) return "a date";
  if (value === null) return "null";
  return typeof value === "string" ? "a string" : `a ${typeof value}`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
