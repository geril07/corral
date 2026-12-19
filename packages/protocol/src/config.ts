import { eventIterator } from "@orpc/contract";
import { z } from "zod";
import { authenticated } from "./auth.ts";

/**
 * User configuration, read by the server from `$CORRAL_CONFIG_DIR/settings.json`, else
 * `$XDG_CONFIG_HOME/corral/settings.json`, else `~/.config/corral/settings.json`, and pushed to
 * every client. The server owns the file so that every client (desktop, browser, later mobile)
 * gets the same settings. The file is sparse: an omitted field means its built-in default.
 *
 * ```json
 * {
 *   "keys": {
 *     "prefix": "alt+a",
 *     "bindings": { "new-terminal": "a", "close-tab": null },
 *     "direct": { "new-task": "mod+n" }
 *   },
 *   "profiles": {
 *     "gateway": {
 *       "name": "Claude via gateway",
 *       "agent": "claude",
 *       "model": "claude-sonnet-4-5",
 *       "env": [{ "targetName": "ANTHROPIC_AUTH_TOKEN", "secretRef": "gateway-token" }]
 *     }
 *   },
 *   "tasks": { "workspace": "new-worktree", "branchPrefix": "corral/" },
 *   "naming": { "agent": "claude", "model": "claude-haiku-4-5" },
 *   "snooze": { "presets": ["90m", "3h", "today 18:00", "tomorrow 09:00"] },
 *   "agents": { "pi": { "enabled": true, "command": "/opt/pi/bin/pi" } },
 *   "acpAgents": {
 *     "my-acp": {
 *       "label": "My ACP Agent",
 *       "command": "/usr/local/bin/my-acp",
 *       "args": ["--acp"],
 *       "env": [{ "targetName": "API_KEY", "secretRef": "my-acp-key" }],
 *       "enabled": true
 *     }
 *   },
 *   "editor": { "command": "code --goto {file}:{line}" },
 *   "projects": { "/home/me/code/app": { "workspace": "main-worktree" } }
 * }
 * ```
 */

/**
 * The agent kinds Corral can launch. Every one but `acp` is a single built-in CLI configured
 * through `agents.<kind>`; `acp` runs a local executable declared under `acpAgents.<id>` over the
 * Agent Client Protocol, so `acpAgentId` names which entry a task or session uses.
 */
export const AgentKind = z.enum(["claude", "codex", "pi", "opencode", "antigravity", "acp"]);
export type AgentKind = z.infer<typeof AgentKind>;

/** The kinds with a built-in CLI: each has an `agents.<kind>` row and can be a profile's agent. */
export const BUILTIN_AGENT_KINDS = [
  "claude",
  "codex",
  "pi",
  "opencode",
  "antigravity",
] as const satisfies readonly AgentKind[];
export type BuiltinAgentKind = (typeof BUILTIN_AGENT_KINDS)[number];

/** A native model id passed as one argv value, shared by config, launches and UI validation. */
export const NATIVE_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;

/** What a new-session picker may offer for each agent; the server validates with the same table. */
export interface AgentLaunchCapability {
  readonly model: boolean;
  readonly provider: boolean;
  readonly providerRequiresModel: boolean;
}

export const AGENT_LAUNCH_CAPABILITY = {
  claude: { model: true, provider: false, providerRequiresModel: false },
  codex: { model: true, provider: true, providerRequiresModel: false },
  pi: { model: true, provider: true, providerRequiresModel: true },
  opencode: { model: false, provider: false, providerRequiresModel: false },
  // Antigravity chooses its model on the ACP session, not on the launch command.
  antigravity: { model: false, provider: false, providerRequiresModel: false },
  // A custom ACP agent's model is a session config option, never a launch flag.
  acp: { model: false, provider: false, providerRequiresModel: false },
} as const satisfies Readonly<Record<AgentKind, AgentLaunchCapability>>;

/**
 * A server environment variable a profile hands to the agent. Only names: the value is read
 * from the server environment at launch and never stored, sent to a client or written to argv.
 */
export const EnvRef = z.object({
  /** Variable name in the agent's environment. */
  targetName: z.string(),
  /** Variable name in the server's environment the value comes from. */
  fromEnv: z.string(),
});
export type EnvRef = z.infer<typeof EnvRef>;

/**
 * A stored secret a profile hands to the agent. Like `EnvRef` this carries names only; the value
 * lives under `<dataDir>/secrets/` and is read at launch, never sent to a client or written to argv.
 */
export const SecretEnvRef = z.object({
  /** Variable name in the agent's environment. */
  targetName: z.string(),
  /** Secret name in the server's secret store. */
  secretRef: z.string(),
});
export type SecretEnvRef = z.infer<typeof SecretEnvRef>;

/** A hex accent color (`#rrggbb`) for a provider or profile badge/icon. */
export const ACCENT_COLOR = /^#[0-9a-fA-F]{6}$/;

/** One environment entry: a server variable or a stored secret, by name only. */
export const EnvEntry = z.union([EnvRef, SecretEnvRef]);
export type EnvEntry = z.infer<typeof EnvEntry>;

/**
 * Merges environment entry layers in precedence order (later layers override earlier ones on
 * matching `targetName`, preserving order of first appearance).
 */
export function mergeEnvEntries(...layers: readonly (readonly EnvEntry[])[]): EnvEntry[] {
  const byTarget = new Map<string, EnvEntry>();
  for (const layer of layers) {
    for (const entry of layer) byTarget.set(entry.targetName, entry);
  }
  return [...byTarget.values()];
}

/**
 * A named launch profile: an agent and, where the agent supports it, a native model/provider.
 * Instance command and args are descriptors; launch integration is not yet complete.
 */
export const LaunchProfile = z.object({
  id: z.string(),
  name: z.string(),
  agent: AgentKind,
  model: z.string().nullable(),
  provider: z.string().nullable(),
  env: z.array(EnvEntry),
  command: z.string().nullable().optional(),
  args: z.array(z.string()).optional(),
  enabled: z.boolean().optional(),
  accentColor: z.string().nullable().optional(),
  /** Content revision of this definition, so a session can say which one it was launched with. */
  revision: z.string(),
});
export type LaunchProfile = z.infer<typeof LaunchProfile>;

/**
 * A configured local ACP agent's id: one slug, so it is safe as an object key and cannot collide
 * by spelling with a built-in kind. A key that is itself an `AgentKind` is refused by the config
 * validator, because `agents.<kind>` and a profile's `agent` already mean the built-in row.
 */
export const ACP_AGENT_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const AcpAgentId = z.string().regex(ACP_AGENT_ID);
export type AcpAgentId = z.infer<typeof AcpAgentId>;

/**
 * One local ACP agent, launched over stdio with `command` and `args`. `command` is one executable
 * (a name looked up on `PATH` or an absolute path), never a shell line: arguments travel in `args`,
 * and `env` holds the same name-only references a profile uses, so the file stays secret-free.
 */
export const AcpAgentDefinition = z.object({
  /** The name pickers, tabs and switch dividers show; the raw `acp` kind is never the label. */
  label: z.string().min(1),
  /** The executable: a bare name looked up on `PATH`, or an absolute path. */
  command: z.string().min(1),
  /** The executable's own argv. A launch adds the ACP protocol, never a shell. */
  args: z.array(z.string()),
  /** Server variables and stored secrets handed to the child; resolved fresh at every launch. */
  env: z.array(EnvEntry),
  /** False hides the agent from every picker and refuses a new launch; a saved session resumes. */
  enabled: z.boolean(),
});
export type AcpAgentDefinition = z.infer<typeof AcpAgentDefinition>;

/** Where an effective value came from: the default, global or project layer. */
export const SettingSource = z.enum(["default", "global", "project"]);
export type SettingSource = z.infer<typeof SettingSource>;

/**
 * `agents.<kind>`: what Corral offers and runs for one agent. It has no per-project layer — an
 * agent is a property of the machine, not of a repository — so a value is either the built-in
 * default or the file's global one. Launch profiles stay the place for a model, a provider and
 * environment references; this table does not repeat them.
 */
export const AgentSetting = z.object({
  /** False hides the agent from every picker and refuses a new launch of it. */
  enabled: sourced(z.boolean()),
  /**
   * The executable a launch runs. Built in it is the agent's own name, looked up on the server's
   * `PATH`; the file may name an absolute path instead. Naming runs use it too.
   */
  command: sourced(z.string()),
  /** Optional custom label shown in Settings, pickers and tabs instead of the built-in name. */
  displayName: sourced(z.string().nullable()),
  /** Optional `#rrggbb` accent color tinting the provider icon/badge. */
  accentColor: sourced(z.string().nullable()),
  /** Extra CLI arguments passed to the executable on session start and catalog discovery. */
  args: sourced(z.array(z.string())),
  /** Server variable and stored secret references layered over `agentEnv` for this agent. */
  env: sourced(z.array(EnvEntry)),
});
export type AgentSetting = z.infer<typeof AgentSetting>;

/** Every agent's setting, keyed by kind. */
export type AgentSettings = Readonly<Record<AgentKind, AgentSetting>>;

/** The command a launch of `kind` runs: the configured override, else the agent's own name. */
export function agentCommand(config: ClientConfig, kind: AgentKind): string {
  // A custom ACP agent's executable comes from its `acpAgents.<id>` entry, not from a shared row.
  if (kind === "acp") return "";
  return config.agents[kind].command.value;
}

/**
 * Whether the agent is offered. `agents.<kind>.enabled` answers for a built-in CLI; `acp` is
 * offered when at least one `acpAgents` entry is enabled, and a launch names its own entry.
 */
export function agentEnabled(config: ClientConfig, kind: AgentKind): boolean {
  if (kind === "acp") return Object.values(config.acpAgents).some((agent) => agent.enabled);
  return config.agents[kind].enabled.value;
}

/**
 * What this server host has for one agent, for Settings. It is a fact about the machine and the
 * build, not a configured value: `found` comes from the server's executable lookup and
 * `chatDriver` from the same list `chat.capabilities` reports.
 */
export const AgentAvailability = z.object({
  kind: AgentKind,
  /**
   * Which configured `acpAgents.<id>` this row is, for `kind: "acp"`; absent for a built-in CLI.
   * One `acp` row is reported per configured entry, because each runs its own executable.
   */
  acpAgentId: AcpAgentId.optional(),
  /** Whether the effective command (`agents.<kind>.command`, else the agent's name) is executable. */
  found: z.boolean(),
  /** Whether this server build can show the agent as chat (`chat.capabilities`). */
  chatDriver: z.boolean(),
  /** Semver reported by `<command> --version` when probed; absent while unknown or unavailable. */
  version: z.string().min(1).optional(),
});
export type AgentAvailability = z.infer<typeof AgentAvailability>;

/** How a new task gets its workspace. */
export const WorkspaceMode = z.enum(["main-worktree", "new-worktree"]);
export type WorkspaceMode = z.infer<typeof WorkspaceMode>;

/** Whether branch and worktree names come from the title or from the naming request. */
export const SlugMode = z.enum(["title", "generated"]);
export type SlugMode = z.infer<typeof SlugMode>;

/** A local day a snooze preset wakes on: that day's next occurrence, today included. */
const SNOOZE_PRESET_DAYS = [
  "today",
  "tomorrow",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
] as const;
export const SnoozePresetDay = z.enum(SNOOZE_PRESET_DAYS);
export type SnoozePresetDay = (typeof SNOOZE_PRESET_DAYS)[number];

/** At most this many presets: the row menu is a list, not a settings screen. */
export const MAX_SNOOZE_PRESETS = 8;
/** The longest a snooze may run, so a typo cannot hide a task for a month. */
export const MAX_SNOOZE_MINUTES = 30 * 24 * 60;

/**
 * One menu choice. `after` wakes a fixed time from now; `at` wakes at a local time on the next
 * occurrence of `day`, which only the client can compute. The server stores the resolved instant,
 * never the preset.
 */
export const SnoozePreset = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("after"),
    minutes: z.number().int().positive().max(MAX_SNOOZE_MINUTES),
  }),
  z.object({
    kind: z.literal("at"),
    day: SnoozePresetDay,
    time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  }),
]);
export type SnoozePreset = z.infer<typeof SnoozePreset>;

/** The presets before the file: the reference menu, Corral words aside. */
export const DEFAULT_SNOOZE_PRESETS: readonly SnoozePreset[] = [
  { kind: "after", minutes: 60 },
  { kind: "after", minutes: 180 },
  { kind: "at", day: "today", time: "18:00" },
  { kind: "at", day: "tomorrow", time: "09:00" },
  { kind: "at", day: "monday", time: "09:00" },
];

function isSnoozePresetDay(value: string): value is SnoozePresetDay {
  return SNOOZE_PRESET_DAYS.some((day) => day === value);
}

/**
 * One preset as `settings.json` writes it: `"90m"`, `"2h"`, `"1d"` is a duration from now, and
 * `"today 18:00"`, `"tomorrow 09:00"`, `"monday 09:00"` is a local time. Anything else has none,
 * so the file can drop a bad entry without dropping the rest.
 */
export function parseSnoozePreset(text: string): SnoozePreset | undefined {
  const duration = /^(\d+)\s*(m|h|d)$/i.exec(text.trim());
  if (duration !== null) {
    const amount = Number(duration[1]);
    const unit = duration[2]!.toLowerCase();
    const minutes = unit === "h" ? amount * 60 : unit === "d" ? amount * 24 * 60 : amount;
    return Number.isSafeInteger(minutes) && minutes > 0 && minutes <= MAX_SNOOZE_MINUTES
      ? { kind: "after", minutes }
      : undefined;
  }
  const at =
    /^(today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\s+(([01]\d|2[0-3]):[0-5]\d)$/i.exec(
      text.trim(),
    );
  if (at === null) return undefined;
  const day = at[1]!.toLowerCase();
  if (!isSnoozePresetDay(day)) return undefined;
  return { kind: "at", day, time: at[2]! };
}

/** The presets as `settings.json` writes them, canonical: `2h` rather than `120m`, `1d` rather than `24h`. */
export function formatSnoozePreset(preset: SnoozePreset): string {
  if (preset.kind === "at") return `${preset.day} ${preset.time}`;
  const { minutes } = preset;
  if (minutes % (24 * 60) === 0) return `${minutes / (24 * 60)}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

function sourced<T extends z.ZodType>(value: T) {
  return z.object({ value, source: SettingSource });
}

/**
 * What task creation and the new-task composer use for one project, with the layer each value
 * came from. The server resolves it (built-in default → `tasks` → `projects["<path>"]`), so
 * clients render it instead of looking layers up themselves. `profile` wins over `agent` when
 * both are set; `model` overrides the profile's model, as it does on `sessions.start`.
 */
export const ResolvedTaskSettings = z.object({
  agent: sourced(AgentKind.nullable()),
  profile: sourced(z.string().nullable()),
  model: sourced(z.string().nullable()),
  workspace: sourced(WorkspaceMode),
  /** An absolute path, or `~`-relative as written; the server expands `~` when it uses it. */
  worktreeRoot: sourced(z.string()),
  branchPrefix: sourced(z.string()),
  slugMode: sourced(SlugMode),
});
export type ResolvedTaskSettings = z.infer<typeof ResolvedTaskSettings>;

/**
 * `naming`: the launch profile or agent and model that generates task titles,
 * and how long Corral waits for it. Naming has no per-project layer: one setting for the server.
 */
export const NamingSettings = z.object({
  profile: sourced(z.string().nullable()),
  agent: sourced(AgentKind.nullable()),
  model: sourced(z.string().nullable()),
  timeoutSeconds: sourced(z.number()),
});
export type NamingSettings = z.infer<typeof NamingSettings>;

/**
 * `snooze`: the row menu's wake times, with the layer they came from. There is no per-project
 * layer: one menu for the server.
 */
export const SnoozeSettings = z.object({
  presets: sourced(z.array(SnoozePreset)),
});
export type SnoozeSettings = z.infer<typeof SnoozeSettings>;

/** The default wait for a naming request, in seconds. */
export const DEFAULT_NAMING_TIMEOUT_SECONDS = 8;

/** Whether `naming` names something to run; empty means seed titles only. */
export function namingConfigured(naming: NamingSettings): boolean {
  return naming.profile.value !== null || naming.agent.value !== null;
}

function builtin<T>(value: T): { value: T; source: SettingSource } {
  return { value, source: "default" };
}

function builtinAgent(command: string): AgentSetting {
  return {
    enabled: builtin(true),
    command: builtin<string>(command),
    displayName: builtin<string | null>(null),
    accentColor: builtin<string | null>(null),
    args: builtin<string[]>([]),
    env: builtin<EnvEntry[]>([]),
  };
}

/** The agents before the file: every one offered, each launched by its own name on `PATH`. */
export function defaultAgentSettings(): Record<AgentKind, AgentSetting> {
  return {
    claude: builtinAgent("claude"),
    codex: builtinAgent("codex"),
    pi: builtinAgent("pi"),
    opencode: builtinAgent("opencode"),
    antigravity: builtinAgent("agy"),
    // `acp` is not one CLI: each configured `acpAgents` entry carries its own command and enabled
    // flag, and this row exists only so the settings table stays keyed by every kind.
    acp: builtinAgent(""),
  };
}

/** The naming defaults before the file: nothing to run, the standard timeout. */
export function defaultNamingSettings(): NamingSettings {
  return {
    profile: builtin<string | null>(null),
    agent: builtin<AgentKind | null>(null),
    model: builtin<string | null>(null),
    timeoutSeconds: builtin(DEFAULT_NAMING_TIMEOUT_SECONDS),
  };
}

/** The snooze menu before the file: the built-in presets. */
export function defaultSnoozeSettings(): SnoozeSettings {
  return { presets: builtin([...DEFAULT_SNOOZE_PRESETS]) };
}

/** Corral's default worktree root: `<data dir>/worktrees`, where the server keeps its data. */
export function defaultWorktreeRoot(dataDir: string): string {
  if (dataDir === "") return "";
  const separator = dataDir.includes("\\") && !dataDir.includes("/") ? "\\" : "/";
  const base = dataDir.endsWith(separator) ? dataDir.slice(0, -separator.length) : dataDir;
  return `${base}${separator}worktrees`;
}

/**
 * The raw `keys` overrides from `settings.json`, with open string maps: the client owns the action
 * names, defaults, chord syntax and conflict checks, so the server forwards these verbatim. A key
 * present with `null` is an explicit unbind; an absent key means the client default.
 */
export const RawKeysConfig = z.object({
  prefix: z.string().optional(),
  bindings: z.record(z.string(), z.string().nullable()),
  direct: z.record(z.string(), z.string().nullable()),
});
export type RawKeysConfig = z.infer<typeof RawKeysConfig>;

/**
 * The configuration before the file: empty raw key overrides and the built-in layer of every task
 * and naming value. This is the only definition of the server-owned defaults; the client owns key
 * defaults. The server passes its data dir, and a client that has no state yet passes `""`.
 */
export function defaultClientConfig(dataDir: string): ClientConfig {
  return {
    keys: { bindings: {}, direct: {} },
    tasks: {
      agent: builtin<AgentKind | null>(null),
      profile: builtin<string | null>(null),
      model: builtin<string | null>(null),
      workspace: builtin<WorkspaceMode>("main-worktree"),
      worktreeRoot: builtin(defaultWorktreeRoot(dataDir)),
      branchPrefix: builtin(""),
      slugMode: builtin<SlugMode>("title"),
    },
    naming: defaultNamingSettings(),
    snooze: defaultSnoozeSettings(),
    agents: defaultAgentSettings(),
    agentEnv: [],
    acpAgents: {},
    projects: {},
  };
}

/** The effective configuration: defaults with the file's valid entries applied. */
export const ClientConfig = z.object({
  /** Raw overrides only; the client resolves them over its own defaults. */
  keys: RawKeysConfig,
  /** The `tasks` values every project without an override gets. */
  tasks: ResolvedTaskSettings,
  naming: NamingSettings,
  /** `snooze`: the wake times the row menu offers, resolved once for every client. */
  snooze: SnoozeSettings,
  /** `agents.<kind>`: every agent's settings, with the layer each came from. */
  agents: z.record(AgentKind, AgentSetting),
  /** Shared server variable and stored secret references handed to every launched agent. */
  agentEnv: z.array(EnvEntry),
  /**
   * `acpAgents.<id>`: local ACP agents a task or a chat switch may launch. Each carries its own
   * label, executable, argv, environment references and enabled flag; `agents.acp` is not used.
   */
  acpAgents: z.record(z.string(), AcpAgentDefinition),
  /**
   * `projects["<absolute repository path>"]` resolved against `tasks`, keyed by the canonical
   * repository path: the real path when it exists (so a symlinked key matches `Project.path`),
   * else the key as written. A project without an entry uses `tasks`.
   */
  projects: z.record(z.string(), ResolvedTaskSettings),
});
export type ClientConfig = z.infer<typeof ClientConfig>;

/** The effective task settings for `path`: its own entry, else the global `tasks` values. */
export function taskSettingsFor(config: ClientConfig, path: string): ResolvedTaskSettings {
  return config.projects[path] ?? config.tasks;
}

/**
 * Something wrong in the file. Each problem drops only the entry it names; the rest of the
 * file still applies. `warning`s apply the entry anyway (e.g. a chord a browser keeps for itself).
 */
export const ConfigProblem = z.object({
  severity: z.enum(["error", "warning"]),
  /** Dotted path in the file, e.g. `keys.bindings.new-terminal`; empty for the whole file. */
  path: z.string(),
  message: z.string(),
});
export type ConfigProblem = z.infer<typeof ConfigProblem>;

/** SHA-256 of the empty byte sequence: the revision of a `settings.json` that does not exist. */
export const EMPTY_CONFIG_REVISION =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export const ConfigState = z.object({
  /** Absolute path of the file the server reads; it may not exist. */
  path: z.string(),
  /**
   * Whether the file exists: false when it is missing (ENOENT/ENOTDIR), true otherwise —
   * including a file that exists but cannot be read, which also reports a problem.
   */
  exists: z.boolean(),
  /** SHA-256 hex of the raw file bytes, or `EMPTY_CONFIG_REVISION` when the file is missing. */
  revision: z.string(),
  config: ClientConfig,
  /** The profiles whose every field is valid; an invalid profile is dropped whole. */
  profiles: z.array(LaunchProfile),
  /** What this host has for each agent: whether it is found, and whether it has a chat driver. */
  agents: z.array(AgentAvailability),
  problems: z.array(ConfigProblem),
});
export type ConfigState = z.infer<typeof ConfigState>;

export const AgentConfigPatch = z.object({
  enabled: z.boolean().nullable().optional(),
  command: z.string().nullable().optional(),
  displayName: z.string().nullable().optional(),
  accentColor: z.string().nullable().optional(),
  args: z.array(z.string()).nullable().optional(),
  env: z.array(z.record(z.string(), z.unknown())).nullable().optional(),
});

/**
 * A permissive record at the Zod boundary: extra keys such as `value` reach the config validator
 * and return `422 CONFIG_VALIDATION_FAILED`; a stricter schema would strip them or answer 400.
 */
export const ProfileEnvInput = z.record(z.string(), z.unknown());

export const ProfileInput = z.object({
  name: z.string(),
  agent: z.string(),
  model: z.string().nullable().optional(),
  provider: z.string().nullable().optional(),
  env: z.array(ProfileEnvInput).optional(),
  command: z.string().nullable().optional(),
  args: z.array(z.string()).optional(),
  enabled: z.boolean().optional(),
  accentColor: z.string().nullable().optional(),
});
export type ProfileInput = z.infer<typeof ProfileInput>;

export const TaskSettingsPatch = z.object({
  agent: z.string().nullable().optional(),
  profile: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
  workspace: z.string().nullable().optional(),
  worktreeRoot: z.string().nullable().optional(),
  branchPrefix: z.string().nullable().optional(),
  slugMode: z.string().nullable().optional(),
});

export const NamingPatch = z.object({
  profile: z.string().nullable().optional(),
  agent: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
  timeoutSeconds: z.number().nullable().optional(),
});

export const SnoozePatch = z.object({
  presets: z.array(z.string()).nullable().optional(),
});

export const EditorPatch = z.object({
  command: z.string().nullable().optional(),
});

/** One key's change: set a chord, write an explicit `null` unbind, or delete the override. */
export const KeyBindingPatch = z.union([
  z.object({ set: z.string() }),
  z.object({ unbind: z.literal(true) }),
  z.object({ reset: z.literal(true) }),
]);

export const RawKeysPatch = z.object({
  prefix: z.string().nullable().optional(),
  bindings: z.record(z.string(), KeyBindingPatch).nullable().optional(),
  direct: z.record(z.string(), KeyBindingPatch).nullable().optional(),
});

export const ConfigPatch = z.object({
  agents: z.record(z.string(), AgentConfigPatch.nullable()).nullable().optional(),
  agentEnv: z.array(ProfileEnvInput).nullable().optional(),
  profiles: z.record(z.string(), ProfileInput.nullable()).nullable().optional(),
  tasks: TaskSettingsPatch.nullable().optional(),
  projects: z.record(z.string(), TaskSettingsPatch.nullable()).nullable().optional(),
  naming: NamingPatch.nullable().optional(),
  snooze: SnoozePatch.nullable().optional(),
  editor: EditorPatch.nullable().optional(),
  keys: RawKeysPatch.nullable().optional(),
});
export type ConfigPatch = z.infer<typeof ConfigPatch>;

export const configContract = {
  /** Yields the state now and again whenever the file changes on disk. */
  watch: authenticated.output(eventIterator(ConfigState)),
  update: authenticated
    .errors({
      CONFIG_CHANGED: { status: 409 },
      CONFIG_INVALID: { status: 422, data: z.object({ message: z.string() }) },
      CONFIG_VALIDATION_FAILED: {
        status: 422,
        data: z.object({ problems: z.array(ConfigProblem) }),
      },
    })
    .input(z.object({ expectedRevision: z.string(), patch: ConfigPatch }))
    .output(ConfigState),
};
