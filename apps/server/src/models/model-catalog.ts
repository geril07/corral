import { agentCommand } from "@corral/protocol/config";
import { ModelCatalog as CatalogSchema } from "@corral/protocol/models";
import type { ModelCatalog, ModelCatalogInput } from "@corral/protocol/models";
import { modelKey, modelScopeKey } from "@corral/protocol/models";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import type { ClaudeSdk } from "../chat/claude-driver.ts";
import { instanceArgsProblem } from "../agents/instance-args.ts";
import { MissingSecretRefError } from "../agents/launch-env.ts";
import type { ConfigWatcher } from "../config/config-watcher.ts";
import type { ProjectStore } from "../projects/project-store.ts";
import type { TaskStore } from "../tasks/task-store.ts";
import { releasePreviousWriter } from "../chat/writer-claim.ts";
import { readNativeCatalog, type CatalogLaunch } from "./native-catalog.ts";

/** A list this recent is used without another native start; a manual refresh bypasses it. */
const TTL_MS = 5 * 60_000;
/** Claude initialization can take longer than a lightweight pi or OpenCode metadata run. */
const DEFAULT_TIMEOUT_MS: Readonly<Record<string, number>> = {
  claude: 25_000,
  codex: 15_000,
  pi: 8_000,
  opencode: 8_000,
  antigravity: 15_000,
};
const EMPTY: ModelCatalog = { models: [], status: "error", fetchedAt: null, message: null };

type CachedCatalog = { catalog: ModelCatalog; checkedAt: number };

/** Lazily requested, profile/cwd/environment-scoped inventory. Preferences never trim this cache. */
export class ModelCatalogService {
  readonly #config: ConfigWatcher;
  readonly #projects: ProjectStore;
  readonly #tasks: TaskStore;
  readonly #dir: string;
  readonly #cacheDir: string;
  readonly #timeoutMs: number | undefined;
  readonly #claudeSdk: ClaudeSdk | undefined;
  readonly #cache = new Map<string, CachedCatalog>();
  readonly #inflight = new Map<string, Promise<ModelCatalog>>();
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
    // A crashed server may leave native extension helpers. Records fence every later probe too.
    const paths = existsSync(this.#dir) ? readdirSync(this.#dir, { recursive: true }) : [];
    this.#recovery = Promise.all(
      paths
        .filter((p) => typeof p === "string" && p.endsWith(".json"))
        .map((p) => releasePreviousWriter(join(this.#dir, String(p)))),
    );
    void this.#recovery.catch(() => undefined);
  }
  async catalog(input: ModelCatalogInput): Promise<ModelCatalog> {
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
    if ((input.context.taskId && !task) || (input.context.projectId && !project))
      return { ...EMPTY, message: "The catalog's workspace no longer exists." };
    const cwd = task?.workspacePath ?? project?.path ?? homedir();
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
      args = instance?.args ?? [];
      const problem = instanceArgsProblem(input.scope.kind, args);
      if (problem !== undefined) return { ...EMPTY, message: problem };
      command = instance?.command ?? agentCommand(state.config, input.scope.kind);
      sensitiveValues = instance?.sensitiveValues ?? [];
      env = Object.fromEntries(
        Object.entries(instance?.env ?? process.env).filter(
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
    const key = createHash("sha256")
      .update(
        JSON.stringify([
          modelScopeKey(input.scope),
          profile?.revision,
          command,
          args,
          cwd,
          Object.entries(env).toSorted(([a], [b]) => a.localeCompare(b)),
        ]),
      )
      .digest("hex");
    const cached = this.#cache.get(key);
    // A failure is not a result to serve for five minutes: the next open may try again.
    if (
      !input.refresh &&
      cached &&
      cached.catalog.status !== "error" &&
      Date.now() - cached.checkedAt < TTL_MS
    )
      return cached.catalog;
    const pending = this.#inflight.get(key);
    if (pending) return pending;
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
    const previous = cached?.catalog.fetchedAt != null ? cached.catalog : undefined;
    const request = this.#read(key, launch, previous);
    this.#inflight.set(key, request);
    try {
      return await request;
    } finally {
      this.#inflight.delete(key);
    }
  }

  /**
   * Returns the in-memory or disk-cached catalog for `input` without spawning a discovery probe.
   * Used by `corral_list_agents` so listing available targets never blocks on native CLIs.
   */
  cached(input: ModelCatalogInput): ModelCatalog | undefined {
    if (this.#closed) return undefined;
    const state = this.#config.state();
    const profile =
      input.scope.profileId === null
        ? undefined
        : state.profiles.find(
            (p) => p.id === input.scope.profileId && p.agent === input.scope.kind,
          );
    if (input.scope.profileId !== null && !profile) return undefined;
    if (!state.config.agents[input.scope.kind].enabled.value) return undefined;
    if (profile?.enabled === false) return undefined;
    const task = input.context.taskId ? this.#tasks.get(input.context.taskId) : undefined;
    const project = input.context.projectId
      ? this.#projects.get(input.context.projectId)
      : undefined;
    if ((input.context.taskId && !task) || (input.context.projectId && !project)) return undefined;
    const cwd = task?.workspacePath ?? project?.path ?? homedir();
    let env: Record<string, string>;
    let command: string;
    let args: string[];
    try {
      const instance = profile === undefined ? undefined : this.#config.resolveInstance(profile.id);
      if (
        profile !== undefined &&
        (instance === undefined || instance.agent !== profile.agent || !instance.enabled)
      )
        return undefined;
      args = instance?.args ?? [];
      command = instance?.command ?? agentCommand(state.config, input.scope.kind);
      env = Object.fromEntries(
        Object.entries(instance?.env ?? process.env).filter(
          (pair): pair is [string, string] =>
            pair[1] !== undefined && !pair[0].startsWith("CORRAL_"),
        ),
      );
    } catch {
      return undefined;
    }
    const key = createHash("sha256")
      .update(
        JSON.stringify([
          modelScopeKey(input.scope),
          profile?.revision,
          command,
          args,
          cwd,
          Object.entries(env).toSorted(([a], [b]) => a.localeCompare(b)),
        ]),
      )
      .digest("hex");
    return this.#cache.get(key)?.catalog ?? this.#readDisk(key);
  }
  async #read(
    key: string,
    launch: CatalogLaunch,
    cached: ModelCatalog | undefined,
  ): Promise<ModelCatalog> {
    let acquired = false;
    let catalog: ModelCatalog;
    try {
      await this.#recovery;
      if (this.#running >= 2) {
        if (this.#queue.length >= 24) throw new Error("metadata queue full");
        await new Promise<void>((resolve) => this.#queue.push(resolve));
      }
      if (this.#closed) throw new Error("shutting down");
      this.#running++;
      acquired = true;
      const result = await readNativeCatalog(launch, this.#active, this.#claudeSdk);
      const secrets = launch.sensitiveValues.toSorted((a, b) => b.length - a.length);
      const safeModels = result.models
        .filter(
          (model) =>
            !secrets.some(
              (secret) => model.id.includes(secret) || model.provider?.includes(secret),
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
      const models = [...new Map(safeModels.map((m) => [modelKey(m), m])).values()];
      // A partial, smaller snapshot must not replace a previously useful inventory.
      const retained =
        result.partial && cached
          ? [...new Map([...cached.models, ...models].map((m) => [modelKey(m), m])).values()]
          : models;
      catalog = {
        models: retained,
        status: result.partial ? "partial" : "ready",
        fetchedAt: Date.now(),
        message: result.partial
          ? "Incomplete startup snapshot. Refresh to look for more models."
          : null,
      };
      this.#writeDisk(key, catalog);
    } catch {
      const previous = cached ?? this.#readDisk(key);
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
      if (acquired) {
        this.#running--;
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

  #readDisk(key: string): ModelCatalog | undefined {
    try {
      const text = readFileSync(this.#diskPath(key), "utf8");
      const parsed = CatalogSchema.safeParse(JSON.parse(text));
      if (!parsed.success) return undefined;
      return { ...parsed.data, status: "stale" };
    } catch {
      return undefined;
    }
  }

  #writeDisk(key: string, catalog: ModelCatalog): void {
    try {
      // Only model ids, names and capability lists: the same sanitized catalog RPC returns.
      writeFileSync(
        this.#diskPath(key),
        JSON.stringify({ ...catalog, status: "ready", message: null }),
        { mode: 0o600 },
      );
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
