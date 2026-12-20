import { agentCommand } from "@corral/protocol/config";
import { ModelCatalog as CatalogSchema } from "@corral/protocol/models";
import type { ModelCatalog, ModelCatalogInput } from "@corral/protocol/models";
import { modelKey, modelScopeKey } from "@corral/protocol/models";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import type { ClaudeSdk } from "../chat/claude-driver.ts";
import type { OpenCodeServers } from "../chat/opencode-server.ts";
import { instanceArgsProblem } from "../agents/instance-args.ts";
import { MissingSecretRefError } from "../agents/launch-env.ts";
import type { ConfigWatcher } from "../config/config-watcher.ts";
import type { ProjectStore } from "../projects/project-store.ts";
import type { TaskStore } from "../tasks/task-store.ts";
import { releasePreviousWriter } from "../chat/writer-claim.ts";
import { catalogEnvFingerprint, readNativeCatalog, type CatalogLaunch } from "./native-catalog.ts";

/** A list this recent is used without another native start; a manual refresh bypasses it. */
const TTL_MS = 5 * 60_000;
/** Failed probes back off briefly so reopening the picker does not retry a broken CLI every time. */
const ERROR_BACKOFF_MS = 30_000;
/** Isolate slow providers while keeping a bounded total probe count. */
const MAX_PER_KIND_CONCURRENCY = 2;
const MAX_GLOBAL_CONCURRENCY = 6;
const MAX_QUEUE_LENGTH = 24;
const PREWARM_KINDS = ["claude", "codex", "pi", "opencode", "antigravity"] as const;
/** Claude initialization can take longer than a lightweight pi or OpenCode metadata run. */
const DEFAULT_TIMEOUT_MS: Readonly<Record<string, number>> = {
  claude: 25_000,
  codex: 15_000,
  pi: 8_000,
  opencode: 8_000,
  antigravity: 15_000,
};
const PARTIAL_MESSAGE = "Incomplete startup snapshot. Refresh to look for more models.";
const EMPTY: ModelCatalog = { models: [], status: "error", fetchedAt: null, message: null };

type CachedCatalog = { catalog: ModelCatalog; checkedAt: number };

/** Profile/environment-scoped model inventory, shared across workspaces. Preferences never trim this cache. */
export class ModelCatalogService {
  readonly #config: ConfigWatcher;
  readonly #projects: ProjectStore;
  readonly #tasks: TaskStore;
  readonly #dir: string;
  readonly #cacheDir: string;
  readonly #timeoutMs: number | undefined;
  readonly #claudeSdk: ClaudeSdk | undefined;
  readonly #openCodeServers: OpenCodeServers | undefined;
  readonly #cache = new Map<string, CachedCatalog>();
  readonly #inflight = new Map<string, Promise<ModelCatalog>>();
  readonly #active = new Set<() => Promise<void>>();
  readonly #queue: { kind: string; resolve: (acquired: boolean) => void }[] = [];
  readonly #runningByKind = new Map<string, number>();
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
    this.#dir = join(options.dataDir, "model-catalog");
    // Last successful lists live beside, not inside, the writer-record directory.
    this.#cacheDir = join(options.dataDir, "model-catalog-cache");
    mkdirSync(this.#cacheDir, { recursive: true });
    this.#timeoutMs = options.timeoutMs;
    this.#claudeSdk = options.claudeSdk;
    this.#openCodeServers = options.openCodeServers;
    // A crashed server may leave native extension helpers. Records fence every later probe too.
    const paths = existsSync(this.#dir) ? readdirSync(this.#dir, { recursive: true }) : [];
    this.#recovery = Promise.all(
      paths
        .filter((p) => typeof p === "string" && p.endsWith(".json"))
        .map((p) => releasePreviousWriter(join(this.#dir, String(p)))),
    );
    void this.#recovery.catch(() => undefined);
  }
  #resolve(input: ModelCatalogInput): ModelCatalog | { key: string; launch: CatalogLaunch } {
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
      input.scope.kind !== "pi" &&
      input.scope.kind !== "opencode" &&
      input.scope.kind !== "codex" &&
      input.scope.kind !== "claude" &&
      input.scope.kind !== "antigravity"
    )
      return {
        ...EMPTY,
        status: "unsupported",
        message:
          "Pre-launch discovery is not supported for this agent yet. Running chats report their own models.",
      };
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
    // Model inventory is provider/profile-scoped rather than workspace-scoped, so startup prewarm
    // and disk cache entries are reused across projects, tasks and worktrees.
    const key = createHash("sha256")
      .update(
        JSON.stringify([
          modelScopeKey(input.scope),
          profile?.revision,
          command,
          args,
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

  async catalog(input: ModelCatalogInput): Promise<ModelCatalog> {
    const resolved = this.#resolve(input);
    if (!("key" in resolved)) return resolved;
    const { key, launch } = resolved;
    const cached = this.#cache.get(key);
    let pending = this.#inflight.get(key);
    // Even a fresh entry may have a manual check in flight. Its ordinary readers join it.
    if (!pending && !input.refresh && cached) {
      const ttl = cached.catalog.status === "error" ? ERROR_BACKOFF_MS : TTL_MS;
      if (Date.now() - cached.checkedAt < ttl) return cached.catalog;
    }
    const previous = cached?.catalog.fetchedAt != null ? cached.catalog : this.#readDisk(key);
    if (!pending) {
      pending = this.#read(key, launch, previous).finally(() => {
        this.#inflight.delete(key);
      });
      this.#inflight.set(key, pending);
    }
    if (input.interim && previous) return { ...previous, checking: true };
    return pending;
  }

  /** Listing delegation targets must never start a native process. */
  cached(input: ModelCatalogInput): ModelCatalog | undefined {
    const resolved = this.#resolve(input);
    if (!("key" in resolved)) return undefined;
    const memory = this.#cache.get(resolved.key);
    if (memory) return memory.catalog;
    const disk = this.#readDisk(resolved.key);
    return disk && { ...disk, status: "stale" };
  }
  /** Warms enabled and installed default and profile launch scopes without blocking startup. */
  prewarm(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    const state = this.#config.state();
    const targets: ModelCatalogInput[] = [];
    const readyKinds = new Set<string>();
    for (const kind of PREWARM_KINDS) {
      if (!state.config.agents[kind].enabled.value) continue;
      if (!state.agents.some((agent) => agent.kind === kind && agent.found)) continue;
      readyKinds.add(kind);
      targets.push({ scope: { kind, profileId: null }, context: {} });
    }
    for (const profile of state.profiles) {
      if (profile.enabled === false) continue;
      if (!readyKinds.has(profile.agent)) continue;
      targets.push({ scope: { kind: profile.agent, profileId: profile.id }, context: {} });
    }
    return Promise.allSettled(
      targets.map((input) =>
        this.catalog(input).catch((error: unknown) => {
          console.error(
            `model-catalog prewarm failed for ${modelScopeKey(input.scope)}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }),
      ),
    ).then(() => undefined);
  }

  #canStart(kind: string): boolean {
    return (
      this.#running < MAX_GLOBAL_CONCURRENCY &&
      (this.#runningByKind.get(kind) ?? 0) < MAX_PER_KIND_CONCURRENCY
    );
  }

  #reserve(kind: string): void {
    this.#running++;
    this.#runningByKind.set(kind, (this.#runningByKind.get(kind) ?? 0) + 1);
  }

  #release(kind: string): void {
    this.#running--;
    const left = (this.#runningByKind.get(kind) ?? 1) - 1;
    if (left <= 0) this.#runningByKind.delete(kind);
    else this.#runningByKind.set(kind, left);
    if (this.#closed) return;
    while (this.#running < MAX_GLOBAL_CONCURRENCY) {
      const idx = this.#queue.findIndex((waiter) => this.#canStart(waiter.kind));
      if (idx < 0) break;
      const [waiter] = this.#queue.splice(idx, 1);
      // Reserve synchronously before waking so a concurrent arrival cannot steal the slot.
      this.#reserve(waiter!.kind);
      waiter!.resolve(true);
    }
  }

  async #read(
    key: string,
    launch: CatalogLaunch,
    previous: ModelCatalog | undefined,
  ): Promise<ModelCatalog> {
    let acquired = false;
    let catalog: ModelCatalog;
    try {
      await this.#recovery;
      if (this.#closed) throw new Error("shutting down");
      if (this.#canStart(launch.kind)) {
        this.#reserve(launch.kind);
        acquired = true;
      } else {
        if (this.#queue.length >= MAX_QUEUE_LENGTH) throw new Error("metadata queue full");
        acquired = await new Promise<boolean>((resolve) =>
          this.#queue.push({ kind: launch.kind, resolve }),
        );
      }
      if (this.#closed) throw new Error("shutting down");
      const result = await readNativeCatalog(
        launch,
        this.#active,
        this.#claudeSdk,
        this.#openCodeServers,
      );
      const secrets = launch.sensitiveValues.toSorted((a, b) => b.length - a.length);
      const safeModels = result.models
        .filter(
          (model) =>
            !secrets.some(
              (secret) =>
                model.id.includes(secret) ||
                model.provider?.includes(secret) ||
                model.providerName?.includes(secret),
            ),
        )
        .map((model) => {
          const safe: (typeof result.models)[number] = {
            id: model.id,
            provider: model.provider,
            name: secrets.reduce(
              (name, secret) => name.replaceAll(secret, "[redacted]"),
              model.name,
            ),
            ...(model.providerName === undefined
              ? {}
              : {
                  providerName: secrets.reduce(
                    (name, secret) => name.replaceAll(secret, "[redacted]"),
                    model.providerName,
                  ),
                }),
          };
          if (
            model.reasoningLevels !== undefined &&
            !model.reasoningLevels.some((level) => secrets.some((secret) => level.includes(secret)))
          )
            safe.reasoningLevels = model.reasoningLevels;
          if (
            model.variants !== undefined &&
            !model.variants.some((variant) => secrets.some((secret) => variant.includes(secret)))
          )
            safe.variants = model.variants;
          return safe;
        });
      // A partial, smaller snapshot must not replace a previously useful inventory.
      const observed =
        result.partial && previous ? [...previous.models, ...safeModels] : safeModels;
      catalog = {
        models: [...new Map(observed.map((m) => [modelKey(m), m])).values()],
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
              "Could not read models. Check the executable, credentials and extensions, then retry.",
          };
    } finally {
      if (acquired) this.#release(launch.kind);
    }
    this.#cache.delete(key);
    this.#cache.set(key, { catalog, checkedAt: Date.now() });
    while (this.#cache.size > 64) this.#cache.delete(this.#cache.keys().next().value!);
    return catalog;
  }

  #diskPath(key: string): string {
    return join(this.#cacheDir, `${key}.json`);
  }

  #readDisk(key: string): ModelCatalog | undefined {
    try {
      const text = readFileSync(this.#diskPath(key), "utf8");
      const parsed = CatalogSchema.safeParse(JSON.parse(text));
      if (!parsed.success) return undefined;
      const { models, status, fetchedAt } = parsed.data;
      if (fetchedAt === null || (status !== "ready" && status !== "partial")) return undefined;
      return { models, status, fetchedAt, message: status === "partial" ? PARTIAL_MESSAGE : null };
    } catch {
      return undefined;
    }
  }

  #writeDisk(key: string, catalog: ModelCatalog): void {
    try {
      // Only model ids, names and capability lists: the same sanitized catalog RPC returns.
      writeFileSync(this.#diskPath(key), JSON.stringify({ ...catalog, message: null }), {
        mode: 0o600,
      });
    } catch {
      // A cache that cannot be written must not turn a successful discovery into a failure.
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const waiter of this.#queue.splice(0)) waiter.resolve(false);
    await Promise.all([...this.#active].map((stop) => stop()));
    await Promise.allSettled(this.#inflight.values());
  }
}
