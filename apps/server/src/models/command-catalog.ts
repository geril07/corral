import { agentCommand } from "@corral/protocol/config";
import type { AgentCommandItem, AgentSkillItem } from "@corral/protocol/chat";
import {
  CommandsCatalog as CommandsCatalogSchema,
  type CommandsCatalog,
  type CommandsCatalogInput,
  modelScopeKey,
} from "@corral/protocol/models";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ClaudeSdk } from "../chat/claude-driver.ts";
import type { OpenCodeServers } from "../chat/opencode-server.ts";
import { releasePreviousWriter } from "../chat/writer-claim.ts";
import { instanceArgsProblem } from "../agents/instance-args.ts";
import { MissingSecretRefError } from "../agents/launch-env.ts";
import type { ConfigWatcher } from "../config/config-watcher.ts";
import type { ProjectStore } from "../projects/project-store.ts";
import type { TaskStore } from "../tasks/task-store.ts";
import { catalogEnvFingerprint, type CatalogLaunch } from "./native-catalog.ts";
import { readNativeCommandsCatalog } from "./native-commands-catalog.ts";

const TTL_MS = 5 * 60_000;
const EMPTY_PARTIAL_TTL_MS = 5_000;
const DEFAULT_TIMEOUT_MS: Readonly<Record<string, number>> = {
  claude: 25_000,
  pi: 8_000,
  opencode: 15_000,
  antigravity: 15_000,
};

function isEmptyCatalog(catalog: Pick<CommandsCatalog, "commands" | "skills">): boolean {
  return catalog.commands.length === 0 && catalog.skills.length === 0;
}
const PARTIAL_MESSAGE = "Incomplete startup snapshot. Refresh to look for more commands.";
const EMPTY: CommandsCatalog = {
  commands: [],
  skills: [],
  status: "error",
  fetchedAt: null,
  message: null,
};

type CachedCatalog = { catalog: CommandsCatalog; checkedAt: number };

function redactText(value: string, secrets: readonly string[]): string {
  return secrets.reduce((text, secret) => text.replaceAll(secret, "[redacted]"), value);
}

function sanitizeCommands(
  commands: readonly AgentCommandItem[],
  secrets: readonly string[],
): AgentCommandItem[] {
  if (secrets.length === 0) return [...commands];
  return commands
    .filter((command) => !secrets.some((secret) => command.name.includes(secret)))
    .map((command) => ({
      name: command.name,
      ...(command.description === undefined
        ? {}
        : { description: redactText(command.description, secrets) }),
      ...(command.argumentHint === undefined
        ? {}
        : { argumentHint: redactText(command.argumentHint, secrets) }),
    }));
}

function sanitizeSkills(
  skills: readonly AgentSkillItem[],
  secrets: readonly string[],
): AgentSkillItem[] {
  if (secrets.length === 0) return [...skills];
  return skills
    .filter((skill) => !secrets.some((secret) => skill.name.includes(secret)))
    .map((skill) => ({
      name: skill.name,
      ...(skill.displayName === undefined
        ? {}
        : { displayName: redactText(skill.displayName, secrets) }),
      ...(skill.description === undefined
        ? {}
        : { description: redactText(skill.description, secrets) }),
      ...(skill.scope === undefined ? {} : { scope: skill.scope }),
      ...(skill.userInvocationOnly === undefined
        ? {}
        : { userInvocationOnly: skill.userInvocationOnly }),
    }));
}

/** Lazily requested, profile/cwd/environment-scoped slash-command and skill inventory. */
export class CommandCatalogService {
  readonly #config: ConfigWatcher;
  readonly #projects: ProjectStore;
  readonly #tasks: TaskStore;
  readonly #dir: string;
  readonly #cacheDir: string;
  readonly #timeoutMs: number | undefined;
  readonly #claudeSdk: ClaudeSdk | undefined;
  readonly #openCodeServers: OpenCodeServers | undefined;
  readonly #cache = new Map<string, CachedCatalog>();
  readonly #inflight = new Map<string, Promise<CommandsCatalog>>();
  readonly #active = new Set<() => Promise<void>>();
  readonly #queue: (() => void)[] = [];
  readonly #recovery: Promise<unknown>;
  #running = 0;
  #closed = false;

  constructor(options: {
    config: ConfigWatcher;
    projects: ProjectStore;
    tasks: TaskStore;
    dataDir: string;
    timeoutMs?: number;
    claudeSdk?: ClaudeSdk;
    openCodeServers?: OpenCodeServers;
  }) {
    this.#config = options.config;
    this.#projects = options.projects;
    this.#tasks = options.tasks;
    this.#dir = join(options.dataDir, "command-catalog");
    this.#cacheDir = join(options.dataDir, "command-catalog-cache");
    mkdirSync(this.#cacheDir, { recursive: true });
    this.#timeoutMs = options.timeoutMs;
    this.#claudeSdk = options.claudeSdk;
    this.#openCodeServers = options.openCodeServers;
    const paths = existsSync(this.#dir) ? readdirSync(this.#dir, { recursive: true }) : [];
    this.#recovery = Promise.all(
      paths
        .filter((p) => typeof p === "string" && p.endsWith(".json"))
        .map((p) => releasePreviousWriter(join(this.#dir, String(p)))),
    );
    void this.#recovery.catch(() => undefined);
  }

  #resolve(input: CommandsCatalogInput): CommandsCatalog | { key: string; launch: CatalogLaunch } {
    if (this.#closed) return { ...EMPTY, message: "The server is shutting down." };
    const state = this.#config.state();
    const profile =
      input.scope.profileId === null
        ? undefined
        : state.profiles.find(
            (p) => p.id === input.scope.profileId && p.agent === input.scope.kind,
          );
    if (input.scope.profileId !== null && !profile)
      return { ...EMPTY, message: "This profile is no longer available. Choose it again." };
    if (
      input.expectedProfileRevision !== undefined &&
      profile?.revision !== input.expectedProfileRevision
    )
      return { ...EMPTY, message: "The profile changed. Review it and choose it again." };
    if (!state.config.agents[input.scope.kind].enabled.value)
      return { ...EMPTY, message: "This agent is disabled in the config file." };
    if (profile?.enabled === false)
      return { ...EMPTY, message: "This instance is disabled in the config file." };
    if (
      input.scope.kind !== "claude" &&
      input.scope.kind !== "opencode" &&
      input.scope.kind !== "pi" &&
      input.scope.kind !== "antigravity"
    ) {
      return {
        ...EMPTY,
        status: "unsupported",
        message:
          "Pre-launch command discovery is not supported for this agent yet. Running chats report their own commands.",
      };
    }
    const task = input.context.taskId ? this.#tasks.get(input.context.taskId) : undefined;
    const project = input.context.projectId
      ? this.#projects.get(input.context.projectId)
      : undefined;
    const cwd = task?.workspacePath ?? project?.path ?? homedir();
    if (
      (input.context.taskId && !task) ||
      (input.context.projectId && !project) ||
      (task && project && task.projectId !== project.id) ||
      ((task || project) && !existsSync(cwd))
    )
      return { ...EMPTY, message: "The catalog's workspace no longer exists." };

    let env: Record<string, string>;
    let command: string;
    let args: string[];
    let sensitiveValues: string[];
    try {
      const instance = profile === undefined ? undefined : this.#config.resolveInstance(profile.id);
      if (
        profile !== undefined &&
        (instance === undefined || instance.agent !== profile.agent || !instance.enabled)
      )
        return { ...EMPTY, message: "This instance is no longer available. Choose it again." };
      const resolvedAgent =
        profile === undefined ? this.#config.resolveAgent?.(input.scope.kind) : undefined;
      args = instance?.args ??
        resolvedAgent?.args ?? [...(state.config.agents[input.scope.kind].args?.value ?? [])];
      const problem = instanceArgsProblem(input.scope.kind, args);
      if (problem !== undefined) return { ...EMPTY, message: problem };
      command =
        instance?.command ?? resolvedAgent?.command ?? agentCommand(state.config, input.scope.kind);
      sensitiveValues = instance?.sensitiveValues ?? resolvedAgent?.sensitiveValues ?? [];
      env = Object.fromEntries(
        Object.entries(instance?.env ?? resolvedAgent?.env ?? process.env).filter(
          (pair): pair is [string, string] =>
            pair[1] !== undefined && !pair[0].startsWith("CORRAL_"),
        ),
      );
    } catch (error) {
      return {
        ...EMPTY,
        message:
          error instanceof MissingSecretRefError
            ? "This profile's stored secret is no longer available. Choose it again."
            : "The profile's environment references could not be resolved. Check the server configuration.",
      };
    }

    const configuredEnvNames = [
      ...(state.config.agentEnv ?? []).map((entry) => entry.targetName),
      ...(state.config.agents[input.scope.kind].env?.value ?? []).map((entry) => entry.targetName),
      ...(profile?.env ?? []).map((entry) => entry.targetName),
    ];
    const key = createHash("sha256")
      .update(
        JSON.stringify([
          modelScopeKey(input.scope),
          input.acpAgentId ?? null,
          profile?.revision,
          command,
          args,
          cwd,
          catalogEnvFingerprint(env, configuredEnvNames),
        ]),
      )
      .digest("hex");

    const launch: CatalogLaunch = {
      kind: input.scope.kind,
      command,
      args,
      cwd,
      env,
      model: profile?.model ?? null,
      provider: profile?.provider ?? null,
      recordDir: join(this.#dir, key),
      timeoutMs: this.#timeoutMs ?? DEFAULT_TIMEOUT_MS[input.scope.kind] ?? 8_000,
      sensitiveValues,
    };
    return { key, launch };
  }

  async catalog(input: CommandsCatalogInput): Promise<CommandsCatalog> {
    const resolved = this.#resolve(input);
    if (!("key" in resolved)) return resolved;
    const { key, launch } = resolved;
    const cached = this.#cache.get(key);
    let pending = this.#inflight.get(key);
    const ttl =
      cached && cached.catalog.status === "partial" && isEmptyCatalog(cached.catalog)
        ? EMPTY_PARTIAL_TTL_MS
        : TTL_MS;
    if (
      !pending &&
      !input.refresh &&
      cached &&
      cached.catalog.status !== "error" &&
      Date.now() - cached.checkedAt < ttl
    ) {
      return cached.catalog;
    }
    const previous =
      cached?.catalog.fetchedAt != null && !isEmptyCatalog(cached.catalog)
        ? cached.catalog
        : this.#readDisk(key);
    if (!pending) {
      pending = this.#read(key, launch, previous).finally(() => {
        this.#inflight.delete(key);
      });
      this.#inflight.set(key, pending);
    }
    if (input.interim && previous) return { ...previous, checking: true };
    return pending;
  }

  async #read(
    key: string,
    launch: CatalogLaunch,
    previous: CommandsCatalog | undefined,
  ): Promise<CommandsCatalog> {
    let acquired = false;
    let catalog: CommandsCatalog;
    try {
      await this.#recovery;
      if (this.#running >= 2) {
        if (this.#queue.length >= 24) throw new Error("commands metadata queue full");
        await new Promise<void>((resolve) => this.#queue.push(resolve));
      }
      if (this.#closed) throw new Error("shutting down");
      this.#running += 1;
      acquired = true;
      const result = await readNativeCommandsCatalog(
        launch,
        this.#active,
        this.#claudeSdk,
        this.#openCodeServers,
      );
      const secrets = launch.sensitiveValues.toSorted((a, b) => b.length - a.length);
      const commands = sanitizeCommands(result.commands, secrets);
      const skills = sanitizeSkills(result.skills, secrets);
      catalog = {
        commands,
        skills,
        status: result.partial ? "partial" : "ready",
        fetchedAt: Date.now(),
        message: result.partial ? PARTIAL_MESSAGE : null,
      };
      this.#writeDisk(key, catalog);
    } catch {
      catalog = previous
        ? {
            ...previous,
            status: "stale",
            message:
              "Refresh failed; showing the previous catalog. Check the executable, credentials and extensions, then retry.",
          }
        : {
            ...EMPTY,
            message:
              "Could not read commands. Check the executable, credentials and extensions, then retry.",
          };
    } finally {
      if (acquired) {
        this.#running -= 1;
        this.#queue.shift()?.();
      }
    }
    this.#cache.delete(key);
    this.#cache.set(key, { catalog, checkedAt: Date.now() });
    while (this.#cache.size > 64) this.#cache.delete(this.#cache.keys().next().value!);
    return catalog;
  }

  #diskPath(key: string): string {
    return join(this.#cacheDir, `${key}.json`);
  }

  #readDisk(key: string): CommandsCatalog | undefined {
    try {
      const text = readFileSync(this.#diskPath(key), "utf8");
      const parsed = CommandsCatalogSchema.safeParse(JSON.parse(text));
      if (!parsed.success) return undefined;
      const { commands, skills, status, fetchedAt } = parsed.data;
      if (fetchedAt === null || (status !== "ready" && status !== "partial")) return undefined;
      if (isEmptyCatalog({ commands, skills })) return undefined;
      return {
        commands,
        skills,
        status,
        fetchedAt,
        message: status === "partial" ? PARTIAL_MESSAGE : null,
      };
    } catch {
      return undefined;
    }
  }

  #writeDisk(key: string, catalog: CommandsCatalog): void {
    if (isEmptyCatalog(catalog)) return;
    try {
      writeFileSync(this.#diskPath(key), JSON.stringify({ ...catalog, message: null }), {
        mode: 0o600,
      });
    } catch {
      // A cache that cannot be written must not turn a successful discovery into a failure.
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const release of this.#queue.splice(0)) release();
    await Promise.all([...this.#active].map((stop) => stop()));
    await Promise.allSettled(this.#inflight.values());
  }
}
