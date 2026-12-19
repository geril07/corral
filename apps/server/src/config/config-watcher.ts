import { execFile } from "node:child_process";
import { existsSync, readFileSync, watch, type FSWatcher, type WatchEventType } from "node:fs";
import { basename, dirname, relative, sep } from "node:path";
import { homedir } from "node:os";
import {
  AgentKind,
  EMPTY_CONFIG_REVISION,
  defaultClientConfig,
  mergeEnvEntries,
  type AgentAvailability,
  type ClientConfig,
  type ConfigPatch,
  type ConfigState,
} from "@corral/protocol/config";
import { isExecutable } from "../agents/executable-lookup.ts";
import { applyLaunchEnv, resolveLaunchEnv } from "../agents/launch-env.ts";
import { hasChatDriver } from "../chat/chat-drivers.ts";
import { ChangeFeed } from "../changes/change-feed.ts";
import type { SecretReader } from "../secrets/secret-store.ts";
import { writeFileAtomic } from "../storage/atomic-write.ts";
import { parseConfigFile, type PrivateProfile } from "./config-file.ts";
import { applyConfigUpdate, configRevision, ConfigInvalidError } from "./config-update.ts";

/** Editors write a file in several steps; one read after the last step is enough. */
const DEBOUNCE_MS = 50;
/** After a failed or lost watch (the directory was removed, permissions): try again. */
const REARM_MS = 1000;
/** Version probes run asynchronously in the background and never block config reads. */
const VERSION_PROBE_TIMEOUT_MS = 2500;
const SEMVER_RE = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/;

function parseCliVersion(output: string): string | undefined {
  const match = SEMVER_RE.exec(output);
  return match?.[1];
}

/** A watcher built without a store treats every `secretRef` as missing rather than ambient. */
const NO_SECRETS: SecretReader = { get: () => undefined, sha256: () => undefined };

export interface ConfigWatcher {
  /** The latest state read from disk, including the profiles a new session may choose. */
  state(): ConfigState;
  /** The server-only `editor.command`; `""` when unset. Never part of the client config. */
  editorCommand(): string;
  /** Private, current launch settings; never part of state or the RPC feed. */
  resolveInstance(
    id: string,
    source?: NodeJS.ProcessEnv,
    home?: string,
  ): ResolvedInstance | undefined;
  /** Private, current launch settings for a built-in agent (merging shared `agentEnv` + agent `env`). */
  resolveAgent?(kind: AgentKind, source?: NodeJS.ProcessEnv, home?: string): ResolvedAgent;
  /** The state now and after every change on disk; unchanged reads push nothing. */
  watch(signal: AbortSignal | undefined): AsyncGenerator<ConfigState>;
  /** Applies one patch against `expectedRevision`, serialized with every other write. */
  update(expectedRevision: string, patch: ConfigPatch): Promise<ConfigState>;
  /** Re-read the file and push a state change when it differs; a secret mutation may alter a profile. */
  refresh(): void;
  close(): void;
}

export interface ResolvedInstance extends Omit<PrivateProfile, "env" | "command"> {
  command: string;
  env: NodeJS.ProcessEnv;
  /** Values explicitly supplied by this instance, for redacting native metadata. */
  sensitiveValues: string[];
}

export interface ResolvedAgent {
  kind: AgentKind;
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  sensitiveValues: string[];
}

/**
 * Reads `filePath` and keeps watching it. The watch sits on the directory, not the file: a
 * directory event covers a file created later, an editor's atomic rename over it and an
 * in-place write alike. While that directory does not exist, the nearest existing ancestor is
 * watched instead, so a config file created together with its directory is not missed.
 * `dataDir` only supplies the default worktree root.
 */
export function watchConfigFile(
  filePath: string,
  options: { dataDir: string; secrets?: SecretReader; probeVersions?: boolean },
): ConfigWatcher {
  const changes = new ChangeFeed();
  const secrets = options.secrets ?? NO_SECRETS;
  const shouldProbeVersions = options.probeVersions === true;
  const versions = new Map<string, string | null>();
  const inflightVersions = new Set<string>();
  let current = readConfigFile(filePath, options.dataDir, secrets, versions);
  let state = current.state;
  let watcher: FSWatcher | undefined;
  let watchedDir: string | undefined;
  let refreshTimer: NodeJS.Timeout | undefined;
  let rearmTimer: NodeJS.Timeout | undefined;
  let closed = false;
  // Writes are read-modify-write against a revision, so two concurrent updates must not both
  // validate the same bytes and overwrite each other's result.
  let writeQueue: Promise<unknown> = Promise.resolve();

  function probeVersions(config: ClientConfig) {
    if (!shouldProbeVersions) return;
    const pathEnv = process.env["PATH"] ?? "";
    for (const kind of AgentKind.options) {
      if (kind === "acp") continue;
      const command = config.agents[kind].command.value;
      if (!isExecutable(command, pathEnv)) continue;
      const key = `${command}\0${pathEnv}`;
      if (versions.has(key) || inflightVersions.has(key)) continue;
      inflightVersions.add(key);
      const child = execFile(
        command,
        ["--version"],
        { timeout: VERSION_PROBE_TIMEOUT_MS, windowsHide: true },
        (error, stdout, stderr) => {
          inflightVersions.delete(key);
          const version = error ? undefined : parseCliVersion(`${stdout}\n${stderr}`);
          versions.set(key, version ?? null);
          if (version !== undefined && !closed) {
            state = withAvailability(state, versions);
            changes.notify();
          }
        },
      );
      child.unref();
    }
  }

  function refresh() {
    const next = readConfigFile(filePath, options.dataDir, secrets, versions);
    current = next;
    probeVersions(next.state.config);
    if (sameState(next.state, state)) return;
    state = next.state;
    changes.notify();
  }

  function scheduleRefresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      if (!closed) refresh();
    }, DEBOUNCE_MS);
    refreshTimer.unref();
  }

  function scheduleRearm() {
    watcher?.close();
    watcher = undefined;
    watchedDir = undefined;
    clearTimeout(rearmTimer);
    rearmTimer = setTimeout(() => {
      rearmTimer = undefined;
      if (!closed) arm();
    }, REARM_MS);
    rearmTimer.unref();
  }

  /** The deepest existing directory above the file; the file and its own directory may be absent. */
  function watchTarget(): string | undefined {
    let dir = dirname(filePath);
    for (;;) {
      if (existsSync(dir)) return dir;
      const parent = dirname(dir);
      if (parent === dir) return undefined;
      dir = parent;
    }
  }

  /** The first path segment from `dir` towards the file: the only entry of `dir` we care about. */
  function childOf(dir: string): string {
    return relative(dir, filePath).split(sep)[0] ?? basename(filePath);
  }

  function arm() {
    if (closed) return;
    const target = watchTarget();
    if (target === undefined || (target === watchedDir && watcher !== undefined)) return;
    watcher?.close();
    watcher = undefined;
    watchedDir = undefined;
    try {
      watcher = watch(target, (event, filename) => onEvent(target, event, filename));
      watcher.on("error", scheduleRearm);
      watchedDir = target;
    } catch {
      // An unwatchable directory (permissions, no inotify slots) must not take the server down.
      scheduleRearm();
    }
  }

  function onEvent(target: string, event: WatchEventType, filename: string | null) {
    if (closed || target !== watchedDir) return;
    if (event === "rename") {
      // The watched directory or an entry in it appeared, went away or was replaced: the watch
      // may have to move down (the config directory now exists) and the file may differ.
      arm();
      scheduleRefresh();
      return;
    }
    if (filename !== null && filename !== childOf(target)) return;
    scheduleRefresh();
  }

  function enqueue<T>(task: () => Promise<T> | T): Promise<T> {
    const run = writeQueue.then(task, task);
    writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Reads the bytes the update's revision check and the `ConfigInvalidError` guard both need. */
  function readBytes(): Buffer | undefined {
    try {
      return readFileSync(filePath);
    } catch (error) {
      const code = errnoCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") return undefined;
      throw new ConfigInvalidError("settings.json cannot be read");
    }
  }

  arm();
  probeVersions(state.config);

  return {
    state: () => state,
    editorCommand: () => current.editorCommand,
    resolveInstance(id, source = process.env, home = homedir()) {
      const profile = current.privateProfiles.find((item) => item.id === id);
      if (profile === undefined) return undefined;
      const mergedEnv = mergeEnvEntries(
        state.config.agentEnv,
        state.config.agents[profile.agent].env.value,
        profile.env,
      );
      const resolved = resolveLaunchEnv(mergedEnv, source, secrets, id, home);
      return {
        ...profile,
        args: [...profile.args],
        command: profile.command ?? state.config.agents[profile.agent].command.value,
        env: applyLaunchEnv(source, resolved).env,
        sensitiveValues: resolved.sensitiveValues,
      };
    },
    resolveAgent(kind, source = process.env, home = homedir()) {
      const setting = state.config.agents[kind];
      const mergedEnv = mergeEnvEntries(state.config.agentEnv, setting.env.value);
      const resolved = resolveLaunchEnv(mergedEnv, source, secrets, null, home);
      return {
        kind,
        command: setting.command.value,
        args: [...setting.args.value],
        env: applyLaunchEnv(source, resolved).env,
        sensitiveValues: resolved.sensitiveValues,
      };
    },
    watch: (signal) =>
      changes.watch(() => {
        // "found" is a fact about the machine, not the file: ask the filesystem on every new
        // subscription (four `accessSync` calls), so installing an agent shows up when Settings
        // opens instead of waiting for the next save.
        state = withAvailability(state, versions);
        probeVersions(state.config);
        return state;
      }, signal),
    update: (expectedRevision, patch) =>
      enqueue(() => {
        const result = applyConfigUpdate({
          bytes: readBytes(),
          expectedRevision,
          patch,
          dataDir: options.dataDir,
          secrets,
        });
        writeFileAtomic(filePath, result.text, { mode: 0o600, dirMode: 0o700 });
        // The write may have created the config directory while the watch still sat on an
        // ancestor, so move onto the file's own directory before resolving rather than waiting
        // for an ancestor event or a pending re-arm.
        arm();
        const next = readConfigFile(filePath, options.dataDir, secrets, versions);
        current = next;
        probeVersions(next.state.config);
        if (!sameState(next.state, state)) {
          state = next.state;
          changes.notify();
        } else {
          state = next.state;
        }
        return state;
      }),
    refresh,
    close() {
      closed = true;
      clearTimeout(refreshTimer);
      clearTimeout(rearmTimer);
      watcher?.close();
      watcher = undefined;
      watchedDir = undefined;
    },
  };
}

function readConfigFile(
  filePath: string,
  dataDir: string,
  secrets: SecretReader,
  versions: ReadonlyMap<string, string | null>,
): { state: ConfigState; privateProfiles: PrivateProfile[]; editorCommand: string } {
  let bytes: Buffer;
  try {
    bytes = readFileSync(filePath);
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      const config = defaultClientConfig(dataDir);
      return {
        privateProfiles: [],
        editorCommand: "",
        state: {
          path: filePath,
          exists: false,
          revision: EMPTY_CONFIG_REVISION,
          config,
          profiles: [],
          agents: agentAvailability(config, versions),
          problems: [],
        },
      };
    }
    const config = defaultClientConfig(dataDir);
    return {
      privateProfiles: [],
      editorCommand: "",
      state: {
        path: filePath,
        exists: true,
        revision: configRevision(undefined),
        config,
        profiles: [],
        agents: agentAvailability(config, versions),
        problems: [
          {
            severity: "error",
            path: "",
            message: `cannot read the file: ${error instanceof Error ? error.message : String(error)}`,
          },
        ],
      },
    };
  }
  const privateProfiles: PrivateProfile[] = [];
  const parsed = parseConfigFile(
    bytes.toString("utf8"),
    dataDir,
    undefined,
    privateProfiles,
    secrets,
  );
  return {
    privateProfiles,
    editorCommand: parsed.editorCommand,
    state: {
      path: filePath,
      exists: true,
      revision: configRevision(bytes),
      config: parsed.config,
      profiles: parsed.profiles,
      problems: parsed.problems,
      agents: agentAvailability(parsed.config, versions),
    },
  };
}

/** The state with its availability re-read; a subscription uses it so `found` is a live fact. */
function withAvailability(
  state: ConfigState,
  versions: ReadonlyMap<string, string | null>,
): ConfigState {
  return { ...state, agents: agentAvailability(state.config, versions) };
}

/**
 * What this host has for each agent, read on every file change and on every new subscription:
 * whether the effective command is executable (with the same lookup a launch uses) and whether
 * this build can show it as chat. Settings renders it; nothing else needs it.
 *
 * `acp` is reported once per configured entry, because each names its own executable; a host with
 * no `acpAgents` rows reports no `acp` row at all.
 */
function agentAvailability(
  config: ClientConfig,
  versions: ReadonlyMap<string, string | null>,
): AgentAvailability[] {
  const pathEnv = process.env["PATH"] ?? "";
  const builtins = AgentKind.options
    .filter((kind) => kind !== "acp")
    .map((kind): AgentAvailability => {
      const command = config.agents[kind].command.value;
      const found = isExecutable(command, pathEnv);
      const version = found ? (versions.get(`${command}\0${pathEnv}`) ?? undefined) : undefined;
      return {
        kind,
        found,
        chatDriver: hasChatDriver(kind),
        ...(version === undefined ? {} : { version }),
      };
    });
  const acp = Object.entries(config.acpAgents).map(([acpAgentId, agent]) => ({
    kind: "acp" as const,
    acpAgentId,
    found: isExecutable(agent.command, pathEnv),
    chatDriver: hasChatDriver("acp"),
  }));
  return [...builtins, ...acp];
}

/** Both states come from the same code, so key order is stable and JSON equality is state equality. */
function sameState(left: ConfigState, right: ConfigState): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}
