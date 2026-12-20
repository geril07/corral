import type {
  ChatAnswer,
  ChatItem,
  ChatModel,
  ChatModelRef,
  ChatSessionState,
  ChatSubagentDescriptor,
  ChatVariantChoice,
} from "@corral/protocol/chat";
import { AgentKind, agentCommand, type EnvEntry } from "@corral/protocol/config";
import { modelVisible, orderModels } from "@corral/protocol/models";
import type { ChatRespondOutput } from "@corral/protocol/rpc";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { AGENTS } from "../agents/agents.ts";
import { isExecutable } from "../agents/executable-lookup.ts";
import { applyLaunchEnv, resolveLaunchEnv } from "../agents/launch-env.ts";
import type { ConfigWatcher } from "../config/config-watcher.ts";
import { gitRead } from "../git/git.ts";
import {
  addWorktreeOnExistingBranch,
  createBranch,
  deleteBranch,
  pruneWorktrees,
  removeWorktree,
} from "../git/repository.ts";
import type { ModelCatalogService } from "../models/model-catalog.ts";
import type { ModelPreferencesStore } from "../models/model-preferences.ts";
import type { ProjectStore } from "../projects/project-store.ts";
import type { SecretReader } from "../secrets/secret-store.ts";
import { instanceLaunchArgsProblem } from "../sessions/private-launch.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { newId } from "../storage/ids.ts";
import type { TaskSettings } from "../tasks/task-settings.ts";
import type { TaskStore } from "../tasks/task-store.ts";
import type { ChatDriver, ChatWriterClaim } from "./chat-driver.ts";
import { ChatRequestUnknownError, ChatUnavailableError, messageOf } from "./chat-errors.ts";
import { redactHandoffText } from "./chat-handoff.ts";
import type { ChatService } from "./chat-service.ts";
import { active, appendResult, resultPreview } from "./subagent-host.ts";
import { ChatTimeline } from "./timeline.ts";
import type { OpenCodeServers } from "./opencode-server.ts";
import type {
  ChatSubagentRunRecord,
  ChatSubagentRunStore,
  SubagentLaunchSpec,
} from "./subagent-runs.ts";
import { recordWriter, releasePreviousWriter, releaseWriter, writerPath } from "./writer-claim.ts";

/** Hard UTF-8 byte ceiling for subagent replies and completion envelopes. */
export const MAX_SUBAGENT_REPLY_BYTES = 16 * 1024;

/** Default quiet window for coalescing multiple child completions into one parent wake-up. */
export const DEFAULT_COALESCE_WINDOW_MS = 1500;

export class DelegationError extends Error {}

export interface DelegateInput {
  prompt: string;
  title?: string | undefined;
  kind: AgentKind;
  profileId?: string | undefined;
  acpAgentId?: string | undefined;
  model?: string | undefined;
  level?: string | undefined;
  variant?: string | undefined;
  isolation?: "shared" | "worktree" | undefined;
  notifyOnFinish?: boolean | undefined;
}

export interface DelegateResult {
  subagentId: string;
  status: "running";
  cwd: string;
  branch: string | null;
}

export interface SubagentStatusResult {
  subagentId: string;
  status: ChatSubagentDescriptor["status"];
  cwd: string;
  branch: string | null;
  reply: string | null;
}

export interface DelegatableAgentEntry {
  kind: AgentKind;
  profileId: string | null;
  acpAgentId: string | null;
  label: string;
  models: Array<{
    id: string;
    provider: string | null;
    name: string;
    reasoningLevels?: string[];
    variants?: string[];
  }>;
}

export interface SubagentToolRegistrar {
  begin(
    registrationKey: string,
    taskId: string,
    launchCwd: string,
    options?: { delegationAllowed?: boolean },
  ): { env: Record<string, string>; claudeArgs: string[] };
  revoke(registrationKey: string): void;
}

export interface DelegationManagerOptions {
  chat: ChatService;
  runs: ChatSubagentRunStore;
  sessions: SessionStore;
  tasks: TaskStore;
  projects: ProjectStore;
  config: Pick<ConfigWatcher, "state" | "resolveInstance">;
  secrets: SecretReader;
  home: string;
  openCodeServers: OpenCodeServers;
  taskSettings: Pick<TaskSettings, "worktreeRoot">;
  modelCatalog?: Pick<ModelCatalogService, "cached"> | undefined;
  modelPreferences?: Pick<ModelPreferencesStore, "get"> | undefined;
  tools?: SubagentToolRegistrar | undefined;
  /** Test seam: quiet window before auto-waking an idle parent (default 1500 ms). */
  coalesceWindowMs?: number | undefined;
  /** Injectable clock for deterministic tests. */
  now?: (() => number) | undefined;
  /** Notifies SessionService/Runtime whenever a child starts, finishes, or changes blocked state. */
  onSessionActivity?: ((sessionId: string) => void) | undefined;
}

interface LiveSubagent {
  readonly subagentId: string;
  readonly sessionId: string;
  readonly driver: ChatDriver;
  readonly openCodeOwner: string | null;
  readonly toolKey: string | null;
  readonly unsubscribeItems: () => void;
  readonly unsubscribeState: () => void;
  activeTurn: boolean;
  sawWorking: boolean;
  canceling: boolean;
  cascadeStopped: boolean;
  promptDispatched: boolean;
  pendingRequestCount: number;
  /** When the latest ask joined a still-open wait, so a snooze can tell an existing ask from a new one. */
  pendingRequestAt: number | null;
  finalizedForTurn: boolean;
  replyId: string | null;
}

interface PendingCompletion {
  readonly subagentId: string;
  readonly title: string | null;
  readonly status: ChatSubagentDescriptor["status"];
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly reply: string | null;
}

interface CompletionBatch {
  items: PendingCompletion[];
  timer: ReturnType<typeof setTimeout> | undefined;
}

const UTF8 = new TextEncoder();

/** Redacts secret patterns and truncates cleanly at a UTF-8 byte ceiling. */
export function boundSubagentText(
  text: string,
  maxBytes: number = MAX_SUBAGENT_REPLY_BYTES,
): string {
  const redacted = redactHandoffText(text);
  if (UTF8.encode(redacted).length <= maxBytes) return redacted;
  const suffix = "… [truncated]";
  const suffixBytes = UTF8.encode(suffix).length;
  const limit = Math.max(0, maxBytes - suffixBytes);
  // Binary-search character index so multi-byte UTF-8 characters are never split.
  let lo = 0;
  let hi = redacted.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (UTF8.encode(redacted.slice(0, mid)).length <= limit) lo = mid;
    else hi = mid - 1;
  }
  return `${redacted.slice(0, lo)}${suffix}`;
}

/**
 * Orchestrates Corral-managed cross-provider subagents: target validation, optional Git worktree
 * isolation, depth=1 child driver execution, lifecycle/cascade stop, completion coalescing, and
 * interactive drill-in commands (`chat.send`/`chat.abort`/`chat.respond` with `subagentId`).
 */
export class DelegationManager {
  readonly #chat: ChatService;
  readonly #runs: ChatSubagentRunStore;
  readonly #sessions: SessionStore;
  readonly #tasks: TaskStore;
  readonly #projects: ProjectStore;
  readonly #config: Pick<ConfigWatcher, "state" | "resolveInstance">;
  readonly #secrets: SecretReader;
  readonly #home: string;
  readonly #openCodeServers: OpenCodeServers;
  readonly #taskSettings: Pick<TaskSettings, "worktreeRoot">;
  readonly #modelCatalog: Pick<ModelCatalogService, "cached"> | undefined;
  readonly #modelPreferences: Pick<ModelPreferencesStore, "get"> | undefined;
  readonly #tools: SubagentToolRegistrar | undefined;
  readonly #coalesceWindowMs: number;
  readonly #now: () => number;
  #onSessionActivity: ((sessionId: string) => void) | undefined;

  readonly #live = new Map<string, LiveSubagent>();
  readonly #batches = new Map<string, CompletionBatch>();

  constructor(options: DelegationManagerOptions) {
    this.#chat = options.chat;
    this.#runs = options.runs;
    this.#sessions = options.sessions;
    this.#tasks = options.tasks;
    this.#projects = options.projects;
    this.#config = options.config;
    this.#secrets = options.secrets;
    this.#home = options.home;
    this.#openCodeServers = options.openCodeServers;
    this.#taskSettings = options.taskSettings;
    this.#modelCatalog = options.modelCatalog;
    this.#modelPreferences = options.modelPreferences;
    this.#tools = options.tools;
    this.#coalesceWindowMs = Math.max(0, options.coalesceWindowMs ?? DEFAULT_COALESCE_WINDOW_MS);
    this.#now = options.now ?? Date.now;
    this.#onSessionActivity = options.onSessionActivity;
  }

  setSessionActivityHandler(handler: (sessionId: string) => void): void {
    this.#onSessionActivity = handler;
  }

  /**
   * Lists configured chat-capable built-in providers, profiles, custom local ACP agents, and their
   * visible models (respecting `models.json` and cached catalog discovery).
   */
  listAgents(sessionId: string): { agents: DelegatableAgentEntry[] } {
    const stored = this.#sessions.get(sessionId);
    const taskId = stored?.taskId;
    const state = this.#config.state();
    const agents: DelegatableAgentEntry[] = [];

    for (const kind of AgentKind.options) {
      if (kind === "acp") continue;
      if (!this.#chat.hasDriver(kind)) continue;
      if (!state.config.agents[kind].enabled.value) continue;

      const models = this.#visibleModels(kind, null, taskId);
      agents.push({
        kind,
        profileId: null,
        acpAgentId: null,
        label: kind,
        models,
      });

      for (const profile of state.profiles) {
        if (profile.agent !== kind || profile.enabled === false) continue;
        const resolved = this.#config.resolveInstance(profile.id);
        if (resolved === undefined || !resolved.enabled) continue;
        agents.push({
          kind,
          profileId: profile.id,
          acpAgentId: null,
          label: profile.name,
          models: this.#visibleModels(kind, profile.id, taskId),
        });
      }
    }

    if (this.#chat.hasDriver("acp")) {
      for (const [id, definition] of Object.entries(state.config.acpAgents)) {
        if (!definition.enabled) continue;
        agents.push({
          kind: "acp",
          profileId: null,
          acpAgentId: id,
          label: definition.label,
          models: [],
        });
      }
    }

    return { agents };
  }

  /**
   * Validates the target, creates `chat_scopes` (`origin = 'corral_managed'`) + `chat_subagent_runs`,
   * prepares an isolated worktree when requested, starts the child chat driver asynchronously, and
   * returns immediately.
   */
  async delegate(sessionId: string, input: DelegateInput): Promise<DelegateResult> {
    const parent = this.#sessions.get(sessionId);
    if (parent === undefined) {
      throw new DelegationError("Delegation is only available for live structured chat sessions.");
    }
    const task = this.#tasks.get(parent.taskId);
    if (task === undefined) {
      throw new DelegationError("The parent session's task no longer exists.");
    }
    const prompt = input.prompt.trim();
    if (prompt === "") {
      throw new DelegationError("A non-empty prompt is required.");
    }

    const resolvedTarget = this.#resolveTarget(input);
    const subagentId = newId();
    const isolation = input.isolation ?? "shared";
    let cwd = task.workspacePath;
    let worktreePath: string | null = null;
    let branch: string | null = null;

    if (isolation === "worktree") {
      const prepared = await this.#prepareWorktree(task.projectId, task.workspacePath, subagentId);
      cwd = prepared.worktreePath;
      worktreePath = prepared.worktreePath;
      branch = prepared.branch;
    }

    const title = input.title?.trim() || null;
    const now = this.#now();
    const notifyOnFinish = input.notifyOnFinish !== false;

    const run = this.#runs.create({
      subagentId,
      sessionId,
      kind: resolvedTarget.kind,
      profileId: resolvedTarget.profileId,
      acpAgentId: resolvedTarget.acpAgentId,
      model: resolvedTarget.model,
      provider: resolvedTarget.provider,
      agentSessionId: AGENTS[resolvedTarget.kind].newSessionId(),
      launchSpec: resolvedTarget.launchSpec,
      cwd,
      worktreePath,
      branch,
      notifyOnFinish,
      createdAt: now,
    });

    const host = this.#chat.subagentHost(sessionId);
    const descriptor: ChatSubagentDescriptor = {
      id: subagentId,
      parentSubagentId: null,
      origin: "corral_managed",
      kind: run.kind,
      runId: this.#chat.runs.active(sessionId)?.id ?? null,
      toolCallId: null,
      title,
      subtitle: branch,
      model: run.model,
      startedAt: run.createdAt,
      endedAt: null,
      stoppable: false,
      resultPreview: null,
      status: "running",
      cwd: run.cwd,
      branch: run.branch,
      pendingRequestCount: 0,
      createdAt: now,
      updatedAt: now,
    };

    if (host !== undefined) {
      host.open({
        id: descriptor.id,
        parentSubagentId: null,
        origin: "corral_managed",
        kind: descriptor.kind,
        model: run.model,
        startedAt: run.createdAt,
        runId: descriptor.runId,
        toolCallId: null,
        title: descriptor.title,
        subtitle: descriptor.subtitle,
        status: "running",
        cwd: run.cwd,
        branch: run.branch,
        pendingRequestCount: 0,
        createdAt: now,
      });
    } else {
      this.#chat.timelines.getOrCreateChildScope(
        sessionId,
        subagentId,
        "corral_managed",
        JSON.stringify(descriptor),
      );
    }

    this.#onSessionActivity?.(sessionId);

    // Start the child asynchronously so `corral_delegate` returns immediately without blocking.
    void this.#startChildDriver(run, task.id, {
      how: "start",
      prompt,
      mode: "prompt",
      level: input.level,
      variant: input.variant,
    }).catch((error) => {
      this.#failSubagent(sessionId, subagentId, messageOf(error));
    });

    return {
      subagentId,
      status: "running",
      cwd: run.cwd,
      branch: run.branch,
    };
  }

  /** Returns the current status, workspace metadata, and latest bounded redacted reply. */
  status(sessionId: string, subagentId: string): SubagentStatusResult {
    const run = this.#ownedRun(sessionId, subagentId);
    const descriptor = this.#descriptorOf(sessionId, subagentId);
    const live = this.#live.get(subagentId);
    if (live !== undefined && !live.driver.closed) live.driver.timeline.flush();
    return {
      subagentId: run.subagentId,
      status: descriptor?.status ?? (run.endedAt === null ? "running" : "completed"),
      cwd: run.cwd,
      branch: run.branch,
      reply: this.#latestReply(sessionId, subagentId),
    };
  }

  /**
   * Sends a follow-up prompt to an existing Corral-managed subagent (resuming its native session
   * if stopped). Used by both `corral_subagent_message` (MCP) and `chat.send({ subagentId })`.
   */
  async message(
    sessionId: string,
    subagentId: string,
    prompt: string,
    options: { mode?: "prompt" | "steer" | "follow-up"; requireIdle?: boolean } = {},
  ): Promise<string> {
    const run = this.#ownedRunForRpc(sessionId, subagentId);
    const trimmed = prompt.trim();
    if (trimmed === "") throw new DelegationError("A non-empty prompt is required.");

    const existing = this.#live.get(subagentId);
    // Subagents have no server-side follow-up queue; a follow-up is sent as the next prompt.
    const mode: "prompt" | "steer" = options.mode === "steer" ? "steer" : "prompt";

    if (existing !== undefined && !existing.driver.closed) {
      if (options.requireIdle === true && existing.activeTurn) {
        throw new DelegationError(
          "Subagent is currently running; wait for it to finish or cancel it first.",
        );
      }
      const continuing = !existing.activeTurn;
      if (continuing) existing.replyId = null;
      existing.activeTurn = true;
      existing.sawWorking = false;
      existing.finalizedForTurn = false;
      existing.canceling = false;
      this.#runs.markActive(subagentId);
      if (continuing)
        this.#updateDescriptor(sessionId, subagentId, {
          status: "running",
          startedAt: this.#now(),
          endedAt: null,
          resultPreview: null,
          stoppable: true,
        });
      this.#chat.subagentHost(sessionId)?.setWaited(subagentId, run.notifyOnFinish);
      this.#onSessionActivity?.(sessionId);
      const receipt = existing.driver.send(trimmed, mode);
      void receipt.outcome.then((error) => {
        if (error !== null && !existing.finalizedForTurn) {
          this.#failSubagent(sessionId, subagentId, error.message);
        }
      });
      return receipt.id;
    }

    const parent = this.#sessions.get(sessionId);
    if (parent === undefined) {
      throw new ChatUnavailableError("parent session not found", "exited");
    }

    this.#runs.markActive(subagentId);
    this.#updateDescriptor(sessionId, subagentId, {
      status: "running",
      startedAt: this.#now(),
      endedAt: null,
      resultPreview: null,
      stoppable: false,
    });
    this.#onSessionActivity?.(sessionId);

    const itemId = await this.#startChildDriver(run, parent.taskId, {
      how: "resume",
      prompt: trimmed,
      mode,
    }).catch((error) => {
      this.#failSubagent(sessionId, subagentId, messageOf(error));
      throw error;
    });
    return itemId ?? `subagent:${subagentId}:${this.#now()}`;
  }

  /**
   * Cancels/stops a running Corral-managed subagent cleanly. Used by `corral_subagent_cancel` and
   * `chat.abort({ subagentId })`.
   */
  async cancel(
    sessionId: string,
    subagentId: string,
    options?: { notify?: boolean },
  ): Promise<void> {
    this.#ownedRunForRpc(sessionId, subagentId);
    const live = this.#live.get(subagentId);
    if (live !== undefined) {
      live.canceling = true;
      if (options?.notify === false) live.cascadeStopped = true;
      await Promise.race([
        live.driver.abort().catch(() => undefined),
        delay(this.#chat.timeouts.exitGraceMs),
      ]);
      await live.driver.stop().catch(() => undefined);
    }
    const descriptor = this.#descriptorOf(sessionId, subagentId);
    if (descriptor && active(descriptor)) {
      this.#finishSubagent(sessionId, subagentId, "canceled", options?.notify !== false);
    }
  }

  /** Answers a pending `user-request` on a live Corral-managed subagent (`chat.respond`). */
  respond(
    sessionId: string,
    subagentId: string,
    requestId: string,
    value: ChatAnswer,
  ): ChatRespondOutput {
    this.#ownedRunForRpc(sessionId, subagentId);
    const live = this.#live.get(subagentId);
    if (live === undefined || live.driver.closed) {
      throw new ChatUnavailableError("subagent is not running", "exited");
    }
    try {
      live.driver.respond(requestId, value);
      // Re-sync pending count immediately in case the driver mutates synchronously.
      this.#syncPendingRequests(live);
      const status = value === null ? "dismissed" : "answered";
      return { status, currentStatus: status };
    } catch (error) {
      if (!(error instanceof ChatRequestUnknownError)) throw error;
      const item = live.driver.timeline.item(requestId);
      if (item?.kind === "user-request") {
        if (item.status === "expired") {
          return { status: "expired", currentStatus: "expired" };
        }
        if (item.status === "answered" || item.status === "dismissed") {
          return { status: "already-resolved", currentStatus: item.status };
        }
        return { status: "not-found", currentStatus: item.status };
      }
      return { status: "not-found" };
    }
  }

  /**
   * Stops every running Corral-managed subagent of `sessionId` (parent stop, abort, exit, or
   * removal). Clears any pending completion batch so a stopped parent is never woken.
   */
  async stopAllForSession(sessionId: string): Promise<void> {
    this.#clearBatch(sessionId);
    const children = [...this.#live.values()].filter((entry) => entry.sessionId === sessionId);
    let changed = children.length > 0;
    await Promise.all(
      children.map(async (child) => {
        child.cascadeStopped = true;
        child.canceling = true;
        await Promise.race([
          child.driver.abort().catch(() => undefined),
          delay(this.#chat.timeouts.exitGraceMs),
        ]);
        await child.driver.stop().catch(() => undefined);
      }),
    );
    // Mark any remaining running descriptors as canceled without waking the parent.
    for (const run of this.#runs.list(sessionId)) {
      const descriptor = this.#descriptorOf(sessionId, run.subagentId);
      if (descriptor && active(descriptor)) {
        changed = true;
        this.#finishSubagent(sessionId, run.subagentId, "canceled", false);
      }
    }
    if (changed) this.#onSessionActivity?.(sessionId);
  }

  /**
   * Deletes all isolated subagent worktree directories owned by `sessionId` while preserving their
   * Git branches. Call before deleting the `sessions` row so `chat_subagent_runs` is still readable.
   */
  async cleanupWorktreesForSession(sessionId: string): Promise<void> {
    const runs = this.#runs.list(sessionId);
    const isolated = runs.filter((run) => run.worktreePath !== null);
    if (isolated.length === 0) return;

    const session = this.#sessions.get(sessionId);
    const task = session === undefined ? undefined : this.#tasks.get(session.taskId);
    const project =
      task?.projectId === null || task?.projectId === undefined
        ? undefined
        : this.#projects.get(task.projectId);

    for (const run of isolated) {
      const worktreePath = run.worktreePath!;
      if (project !== undefined) {
        // oxlint-disable-next-line no-await-in-loop -- git worktree operations serialize per repo
        await removeWorktree(project.path, worktreePath, true).catch(() => undefined);
      }
      // oxlint-disable-next-line no-await-in-loop -- sequential cleanup of each subagent directory
      await rm(worktreePath, { recursive: true, force: true }).catch(() => undefined);
    }
    if (project !== undefined) {
      await pruneWorktrees(project.path).catch(() => undefined);
    }
  }

  /** Whether any Corral-managed child of this parent session is still working. */
  hasRunningForSession(sessionId: string): boolean {
    const activity = this.sessionActivity(sessionId);
    return activity.runningCount > 0 || activity.pendingRequestCount > 0;
  }

  /** Aggregated live state of Corral-managed subagents for a parent session's status/sidebar. */
  sessionActivity(sessionId: string): {
    runningCount: number;
    pendingRequestCount: number;
    pendingRequestAt: number | null;
  } {
    let runningCount = 0;
    let pendingRequestCount = 0;
    let pendingRequestAt: number | null = null;
    for (const child of this.#live.values()) {
      if (child.sessionId !== sessionId || child.driver.closed) continue;
      if (child.activeTurn) runningCount += 1;
      pendingRequestCount += child.pendingRequestCount;
      if (
        child.pendingRequestAt !== null &&
        (pendingRequestAt === null || child.pendingRequestAt > pendingRequestAt)
      )
        pendingRequestAt = child.pendingRequestAt;
    }
    return { runningCount, pendingRequestCount, pendingRequestAt };
  }

  /** Stops all running subagents and clears all timers during server shutdown. */
  async closeAll(): Promise<void> {
    for (const sessionId of this.#batches.keys()) this.#clearBatch(sessionId);
    const all = [...this.#live.values()];
    await Promise.all(
      all.map(async (child) => {
        child.cascadeStopped = true;
        await child.driver.stop().catch(() => undefined);
      }),
    );
  }

  #ownedRun(sessionId: string, subagentId: string): ChatSubagentRunRecord {
    const run = this.#runs.get(subagentId);
    if (run === undefined || run.sessionId !== sessionId) {
      throw new DelegationError("Subagent not found.");
    }
    return run;
  }

  #ownedRunForRpc(sessionId: string, subagentId: string): ChatSubagentRunRecord {
    const scope = this.#chat.timelines.getScope(sessionId, subagentId);
    if (scope !== undefined && scope.origin === "provider_native") {
      throw new ChatUnavailableError("provider-native subagents are read-only", "no-driver");
    }
    const run = this.#runs.get(subagentId);
    if (run === undefined || run.sessionId !== sessionId) {
      throw new ChatUnavailableError("Subagent not found.", "exited");
    }
    return run;
  }

  #descriptorOf(sessionId: string, subagentId: string): ChatSubagentDescriptor | undefined {
    const host = this.#chat.subagentHost(sessionId);
    if (host !== undefined) return host.descriptor(subagentId);
    return this.#chat.timelines.listSubagents(sessionId).find((entry) => entry.id === subagentId);
  }

  #updateDescriptor(
    sessionId: string,
    subagentId: string,
    patch: Partial<ChatSubagentDescriptor>,
  ): void {
    const host = this.#chat.subagentHost(sessionId);
    if (host !== undefined) {
      host.update(subagentId, patch);
      return;
    }
    const scope = this.#chat.timelines.getScope(sessionId, subagentId);
    const existing = this.#descriptorOf(sessionId, subagentId);
    if (scope === undefined || existing === undefined) return;
    const updated: ChatSubagentDescriptor = {
      ...existing,
      ...patch,
      id: subagentId,
      updatedAt: this.#now(),
    };
    const store = this.#chat.timelines;
    store.updateScopeDescriptor(scope.id, updated.origin, JSON.stringify(updated));
    const root = store.getScope(sessionId);
    if (root && active(existing) && !active(updated)) {
      const timeline = new ChatTimeline({
        scopeId: root.id,
        epoch: root.epoch,
        store,
        runId: updated.runId,
      });
      appendResult(timeline, updated);
      timeline.close();
    }
  }

  #visibleModels(
    kind: AgentKind,
    profileId: string | null,
    taskId: string | undefined,
  ): DelegatableAgentEntry["models"] {
    const cached = this.#modelCatalog?.cached({
      scope: { kind, profileId },
      context: taskId === undefined ? {} : { taskId },
    });
    if (cached === undefined || cached.models.length === 0) return [];
    const policy = this.#modelPreferences?.get({ kind, profileId }).policy;
    const filtered: ChatModel[] =
      policy === undefined
        ? cached.models
        : orderModels(
            policy,
            cached.models.filter((model) => modelVisible(policy, model)),
          );
    return filtered.map((model) => ({
      id: model.id,
      provider: model.provider,
      name: model.name,
      ...(model.reasoningLevels === undefined ? {} : { reasoningLevels: model.reasoningLevels }),
      ...(model.variants === undefined ? {} : { variants: model.variants }),
    }));
  }

  #resolveTarget(input: DelegateInput): {
    kind: AgentKind;
    profileId: string | null;
    acpAgentId: string | null;
    model: string | null;
    provider: string | null;
    launchSpec: SubagentLaunchSpec;
  } {
    const kind = input.kind;
    if (!this.#chat.hasDriver(kind)) {
      throw new DelegationError(`The ${kind} agent has no chat driver in this build.`);
    }
    const state = this.#config.state();

    if (kind === "acp") {
      if (input.profileId !== undefined) {
        throw new DelegationError("Custom ACP agents cannot be combined with a profileId.");
      }
      if (input.acpAgentId === undefined) {
        throw new DelegationError("acpAgentId is required when kind is 'acp'.");
      }
      const definition = state.config.acpAgents[input.acpAgentId];
      if (definition === undefined) {
        throw new DelegationError(`Unknown ACP agent '${input.acpAgentId}'.`);
      }
      if (!definition.enabled) {
        throw new DelegationError(`ACP agent '${input.acpAgentId}' is disabled.`);
      }
      const envEntries: EnvEntry[] = [...definition.env];
      // Resolve env now to fail fast on missing secret/env refs without persisting secret values.
      resolveLaunchEnv(envEntries, process.env, this.#secrets, null, this.#home);
      const launchSpec: SubagentLaunchSpec = {
        instanceId: null,
        command: definition.command,
        args: [...definition.args],
        env: envEntries,
      };
      return {
        kind,
        profileId: null,
        acpAgentId: input.acpAgentId,
        model: input.model ?? null,
        provider: null,
        launchSpec,
      };
    }

    if (input.acpAgentId !== undefined) {
      throw new DelegationError(`acpAgentId is only valid when kind is 'acp', not '${kind}'.`);
    }
    if (!state.config.agents[kind].enabled.value) {
      throw new DelegationError(`The ${kind} agent is disabled.`);
    }

    let command: string;
    let args: string[] = [];
    let envEntries: EnvEntry[] = [];
    let model: string | null = input.model ?? null;
    let provider: string | null = null;
    let profileId: string | null = null;

    if (input.profileId !== undefined) {
      const profile = state.profiles.find((candidate) => candidate.id === input.profileId);
      if (profile === undefined) {
        throw new DelegationError(`Unknown profile '${input.profileId}'.`);
      }
      if (profile.agent !== kind) {
        throw new DelegationError(
          `Profile '${profile.id}' belongs to '${profile.agent}', not '${kind}'.`,
        );
      }
      if (profile.enabled === false) {
        throw new DelegationError(`Profile '${profile.id}' is disabled.`);
      }
      const resolved = this.#config.resolveInstance(profile.id);
      if (resolved === undefined || !resolved.enabled) {
        throw new DelegationError(`Profile '${profile.id}' is unavailable.`);
      }
      command = resolved.command;
      args = [...resolved.args];
      envEntries = [...profile.env];
      model = input.model ?? profile.model ?? null;
      provider = profile.provider ?? null;
      profileId = profile.id;
    } else {
      command = agentCommand(state.config, kind);
    }

    const problem = instanceLaunchArgsProblem(kind, args);
    if (problem !== undefined) {
      throw new DelegationError(problem);
    }

    // Validate env references before creating any DB rows or worktrees.
    resolveLaunchEnv(envEntries, process.env, this.#secrets, profileId, this.#home);

    return {
      kind,
      profileId,
      acpAgentId: null,
      model,
      provider,
      launchSpec: {
        instanceId: profileId,
        command,
        args,
        env: envEntries,
      },
    };
  }

  async #prepareWorktree(
    projectId: string | null,
    taskWorkspacePath: string,
    subagentId: string,
  ): Promise<{ worktreePath: string; branch: string }> {
    if (projectId === null) {
      throw new DelegationError("Worktree isolation requires a Git repository task.");
    }
    const project = this.#projects.get(projectId);
    if (project === undefined) {
      throw new DelegationError("The task's Git project no longer exists.");
    }
    // Branch from the task workspace's current HEAD commit so uncommitted parent edits stay out.
    const headSha = (
      await gitRead(taskWorkspacePath, ["rev-parse", "--verify", "HEAD^{commit}"])
    ).trim();
    if (headSha === "") {
      throw new DelegationError("Could not resolve HEAD commit for worktree isolation.");
    }
    const branch = `corral/subagent/${subagentId}`;
    const worktreePath = join(this.#taskSettings.worktreeRoot(project), "subagents", subagentId);
    await mkdir(join(worktreePath, ".."), { recursive: true });

    let createdBranch = false;
    try {
      await createBranch(project.path, { branch, base: headSha });
      createdBranch = true;
      await addWorktreeOnExistingBranch(project.path, { path: worktreePath, branch });
    } catch (error) {
      await removeWorktree(project.path, worktreePath, true).catch(() => undefined);
      await rm(worktreePath, { recursive: true, force: true }).catch(() => undefined);
      await pruneWorktrees(project.path).catch(() => undefined);
      if (createdBranch) await deleteBranch(project.path, branch).catch(() => undefined);
      throw error;
    }
    return { worktreePath, branch };
  }

  async #startChildDriver(
    run: ChatSubagentRunRecord,
    taskId: string,
    launch: {
      how: "start" | "resume";
      prompt: string | null;
      mode: "prompt" | "steer";
      level?: string | undefined;
      variant?: string | undefined;
    },
  ): Promise<string | undefined> {
    const registration = this.#chat.driverRegistration(run.kind);
    if (registration === undefined) {
      throw new DelegationError(`The ${run.kind} agent has no chat driver.`);
    }

    const host = this.#chat.subagentHost(run.sessionId);
    const descriptor = this.#descriptorOf(run.sessionId, run.subagentId);
    const timeline =
      host?.open({
        id: run.subagentId,
        origin: "corral_managed",
        kind: run.kind,
        title: descriptor?.title ?? null,
        subtitle: run.branch,
        status: "running",
        cwd: run.cwd,
        branch: run.branch,
        pendingRequestCount: 0,
      }) ?? undefined;

    if (timeline === undefined) {
      throw new ChatUnavailableError("parent chat frontend is not live", "exited");
    }
    host?.setWaited(run.subagentId, run.notifyOnFinish);

    const resolvedEnv = resolveLaunchEnv(
      run.launchSpec.env,
      process.env,
      this.#secrets,
      run.profileId,
      this.#home,
    );
    const { env } = applyLaunchEnv(process.env, resolvedEnv);
    env["CORRAL_SESSION_ID"] = run.sessionId;
    env["CORRAL_TASK_ID"] = taskId;
    env["CORRAL_SUBAGENT_ID"] = run.subagentId;

    // Depth = 1: child MCP token is scoped to this child and NEVER receives delegation tools.
    const toolKey =
      run.kind === "claude" ||
      run.kind === "codex" ||
      run.kind === "antigravity" ||
      run.kind === "acp"
        ? `${run.sessionId}:subagent:${run.subagentId}`
        : null;
    if (toolKey !== null && this.#tools !== undefined) {
      const toolAccess = this.#tools.begin(toolKey, taskId, run.cwd, { delegationAllowed: false });
      Object.assign(env, toolAccess.env);
    }

    const command = run.launchSpec.command;
    if (!isExecutable(command, env["PATH"])) {
      if (toolKey !== null) this.#tools?.revoke(toolKey);
      throw new DelegationError(`Agent executable not found: ${command}`);
    }

    const ocOwner = run.kind === "opencode" ? `subagent:${run.subagentId}` : null;
    let server: { url: string; password: string } | undefined;
    if (ocOwner !== null) {
      try {
        server = await this.#openCodeServers.acquire(ocOwner, { command, cwd: run.cwd, env });
      } catch (error) {
        if (toolKey !== null) this.#tools?.revoke(toolKey);
        throw error;
      }
    }

    const claimPath = writerPath(this.#chat.chatDir, `subagent-${run.subagentId}`);
    await releasePreviousWriter(claimPath, { waitMs: 3000 });
    const writer: ChatWriterClaim = {
      record: (pid) => recordWriter(claimPath, pid),
      release: () => releaseWriter(claimPath),
    };

    const hasPersistedHistory = this.#chat.timelines.hasPersistedItems(
      run.sessionId,
      run.subagentId,
    );

    let liveEntry: LiveSubagent | undefined;

    const cleanup = () => {
      if (liveEntry !== undefined && this.#live.get(run.subagentId) === liveEntry) {
        this.#live.delete(run.subagentId);
      }
      liveEntry?.unsubscribeItems();
      liveEntry?.unsubscribeState();
      if (toolKey !== null) this.#tools?.revoke(toolKey);
      if (ocOwner !== null) void this.#openCodeServers.release(ocOwner);
    };

    // Cancellation can win while the provider server or previous writer is releasing.
    if (this.#runs.get(run.subagentId)?.endedAt !== null || timeline.closed) {
      cleanup();
      return undefined;
    }
    const driver = registration.create({
      sessionId: run.subagentId,
      ...(run.acpAgentId === null ? {} : { acpAgentId: run.acpAgentId }),
      timeline,
      command,
      args: [
        ...run.launchSpec.args,
        ...registration.args({
          model: run.model,
          provider: run.provider,
          agentSessionId: run.agentSessionId,
          how: launch.how,
        }),
      ],
      cwd: run.cwd,
      env,
      how: launch.how,
      hasPersistedHistory,
      prompt: launch.how === "start" ? launch.prompt : null,
      sendInitialPrompt: (text) => {
        if (liveEntry === undefined || liveEntry.promptDispatched || text === null) return;
        liveEntry.promptDispatched = true;
        void this.#dispatchChildPrompt(liveEntry, text, launch.mode, launch.level, launch.variant);
      },
      model: run.model,
      agentSessionId: run.agentSessionId,
      onAgentSessionId: (agentSessionId) => {
        this.#runs.updateAgentSessionId(run.subagentId, agentSessionId);
      },
      ...(server === undefined ? {} : { server }),
      // Depth = 1: children never receive a ChatSubagentHost.
      subagents: undefined,
      writer,
      ...this.#chat.timeouts,
      onStatus: () => undefined,
      onExit: (reason) => {
        const entry = liveEntry;
        cleanup();
        if (entry === undefined) return;
        if (entry.pendingRequestCount > 0) {
          entry.pendingRequestCount = 0;
          entry.pendingRequestAt = null;
          this.#updateDescriptor(run.sessionId, run.subagentId, { pendingRequestCount: 0 });
        }
        if (!entry.finalizedForTurn && entry.activeTurn) {
          entry.activeTurn = false;
          if (entry.canceling || entry.cascadeStopped) {
            this.#finishSubagent(run.sessionId, run.subagentId, "canceled", !entry.cascadeStopped);
          } else if (reason !== null) {
            this.#failSubagent(run.sessionId, run.subagentId, reason);
          } else {
            this.#finishSubagent(run.sessionId, run.subagentId, "completed", true);
          }
        } else {
          this.#onSessionActivity?.(run.sessionId);
        }
      },
    });

    const unsubscribeItems = timeline.observeItems((item) => {
      if (liveEntry?.activeTurn && (item.kind === "assistant-message" || item.kind === "error"))
        liveEntry.replyId = item.id;
      if (liveEntry !== undefined && item.kind === "user-request") {
        this.#syncPendingRequests(liveEntry);
      }
    });

    const unsubscribeState = timeline.observeState((state) => {
      if (liveEntry !== undefined) this.#onChildState(liveEntry, state);
    });

    liveEntry = {
      subagentId: run.subagentId,
      sessionId: run.sessionId,
      driver,
      openCodeOwner: ocOwner,
      toolKey,
      unsubscribeItems,
      unsubscribeState,
      activeTurn: true,
      sawWorking: false,
      canceling: false,
      cascadeStopped: false,
      promptDispatched: false,
      pendingRequestCount: 0,
      pendingRequestAt: null,
      finalizedForTurn: false,
      replyId: null,
    };
    this.#live.set(run.subagentId, liveEntry);
    host?.update(run.subagentId, { stoppable: true });

    try {
      driver.start();
    } catch (error) {
      cleanup();
      throw error;
    }

    if (driver.whenReady !== undefined) {
      await driver.whenReady();
    }

    if (
      launch.prompt !== null &&
      !liveEntry.promptDispatched &&
      !driver.closed &&
      !liveEntry.canceling &&
      !liveEntry.cascadeStopped
    ) {
      liveEntry.promptDispatched = true;
      return this.#dispatchChildPrompt(
        liveEntry,
        launch.prompt,
        launch.mode,
        launch.level,
        launch.variant,
      );
    }
    return undefined;
  }

  async #dispatchChildPrompt(
    entry: LiveSubagent,
    text: string,
    mode: "prompt" | "steer",
    level?: string,
    variant?: string,
  ): Promise<string | undefined> {
    if (entry.driver.closed || entry.canceling || entry.cascadeStopped) return undefined;
    try {
      if (level !== undefined) {
        await entry.driver.setReasoning(level).catch(() => undefined);
      }
      const selection =
        variant !== undefined && entry.driver.state.model !== null
          ? {
              model: {
                provider: entry.driver.state.model.provider,
                id: entry.driver.state.model.id,
              } satisfies ChatModelRef,
              level: level ?? null,
              variant: (variant === "Default"
                ? { kind: "default" }
                : { kind: "named", name: variant }) satisfies ChatVariantChoice,
            }
          : undefined;
      const receipt = entry.driver.send(text, mode, selection);
      void receipt.outcome.then((error) => {
        if (error !== null && !entry.finalizedForTurn) {
          this.#failSubagent(entry.sessionId, entry.subagentId, error.message);
        }
      });
      return receipt.id;
    } catch (error) {
      if (!entry.finalizedForTurn) {
        this.#failSubagent(entry.sessionId, entry.subagentId, messageOf(error));
      }
      return undefined;
    }
  }

  #onChildState(entry: LiveSubagent, state: ChatSessionState): void {
    if (!entry.activeTurn || entry.finalizedForTurn) return;
    if (state.turn === "working") {
      if (!entry.sawWorking && state.model)
        this.#updateDescriptor(entry.sessionId, entry.subagentId, { model: state.model.id });
      entry.sawWorking = true;
      return;
    }
    if (state.turn === "settled" || (entry.sawWorking && state.turn === "idle")) {
      entry.activeTurn = false;
      entry.finalizedForTurn = true;
      this.#finishSubagent(entry.sessionId, entry.subagentId, "completed", !entry.cascadeStopped);
      return;
    }
    if (state.turn === "error") {
      entry.activeTurn = false;
      entry.finalizedForTurn = true;
      this.#finishSubagent(entry.sessionId, entry.subagentId, "failed", !entry.cascadeStopped);
      return;
    }
    if (state.turn === "aborted") {
      entry.activeTurn = false;
      entry.finalizedForTurn = true;
      this.#finishSubagent(entry.sessionId, entry.subagentId, "canceled", !entry.cascadeStopped);
    }
  }

  #syncPendingRequests(entry: LiveSubagent): void {
    const items = entry.driver.timeline.snapshot().items;
    const count = items.filter(
      (entryItem) => entryItem.item.kind === "user-request" && entryItem.item.status === "pending",
    ).length;
    if (count === entry.pendingRequestCount) return;
    if (count > entry.pendingRequestCount) entry.pendingRequestAt = this.#now();
    if (count === 0) entry.pendingRequestAt = null;
    entry.pendingRequestCount = count;
    this.#updateDescriptor(entry.sessionId, entry.subagentId, { pendingRequestCount: count });
    this.#onSessionActivity?.(entry.sessionId);
  }

  #failSubagent(sessionId: string, subagentId: string, reason: string): void {
    const host = this.#chat.subagentHost(sessionId);
    const timeline = host?.timeline(subagentId);
    if (timeline !== undefined && !timeline.closed) {
      timeline.put({
        kind: "error",
        id: `subagent-error:${subagentId}:${this.#now()}`,
        text: reason,
      });
    } else {
      const scope = this.#chat.timelines.getScope(sessionId, subagentId);
      if (scope !== undefined) {
        this.#chat.timelines.putItem(scope.id, {
          kind: "error",
          id: `subagent-error:${subagentId}:${this.#now()}`,
          text: reason,
        });
      }
    }
    this.#finishSubagent(sessionId, subagentId, "failed", true);
  }

  #finishSubagent(
    sessionId: string,
    subagentId: string,
    status: Exclude<ChatSubagentDescriptor["status"], "running" | "waiting">,
    allowNotify: boolean,
  ): void {
    const live = this.#live.get(subagentId);
    if (live !== undefined) {
      live.activeTurn = false;
      live.pendingRequestCount = 0;
      live.pendingRequestAt = null;
      live.finalizedForTurn = true;
      if (!live.driver.closed) live.driver.timeline.flush();
    }
    const current = this.#descriptorOf(sessionId, subagentId);
    if (!current || !active(current)) return;
    const endedAt = this.#now();
    const reply =
      live?.replyId === null ? null : this.#latestReply(sessionId, subagentId, live?.replyId);
    this.#runs.markEnded(subagentId, endedAt);
    this.#updateDescriptor(sessionId, subagentId, {
      status,
      endedAt,
      resultPreview: resultPreview(reply),
      stoppable: false,
      pendingRequestCount: 0,
    });
    this.#onSessionActivity?.(sessionId);

    if (!allowNotify) return;
    const run = this.#runs.get(subagentId);
    if (run === undefined || !run.notifyOnFinish) return;
    const descriptor = this.#descriptorOf(sessionId, subagentId);
    const completion: PendingCompletion = {
      subagentId,
      title: descriptor?.title ?? null,
      status,
      worktreePath: run.worktreePath,
      branch: run.branch,
      reply,
    };
    this.#scheduleCompletionDelivery(sessionId, completion);
  }

  #latestReply(sessionId: string, subagentId: string, replyId?: string): string | null {
    const history = this.#chat.timelines.history(sessionId, { subagentId, limit: 100 });
    for (let i = history.items.length - 1; i >= 0; i -= 1) {
      const item: ChatItem = history.items[i]!.item;
      if (replyId !== undefined && replyId !== item.id) continue;
      if (item.kind === "user-message") break;
      if (item.kind === "assistant-message" && item.text.trim() !== "") {
        return boundSubagentText(item.text.trim());
      }
      if (item.kind === "error" && item.text.trim() !== "") {
        return boundSubagentText(`Error: ${item.text.trim()}`);
      }
    }
    return null;
  }

  #scheduleCompletionDelivery(sessionId: string, completion: PendingCompletion): void {
    if (!this.#chat.hasLiveFrontend(sessionId)) return;

    let batch = this.#batches.get(sessionId);
    if (batch === undefined) {
      batch = { items: [], timer: undefined };
      this.#batches.set(sessionId, batch);
    }
    batch.items.push(completion);

    // If the parent is currently working, enqueue immediately into `chat_queue` so it runs at the
    // next turn boundary without adding an extra quiet-window delay.
    if (this.#chat.liveTurn(sessionId) === "working") {
      if (batch.timer !== undefined) {
        clearTimeout(batch.timer);
        batch.timer = undefined;
      }
      void this.#flushCompletionBatch(sessionId);
      return;
    }

    // Idle/settled parent: coalesce completions arriving within the quiet window into one wake-up.
    if (batch.timer !== undefined) clearTimeout(batch.timer);
    if (this.#coalesceWindowMs === 0) {
      void this.#flushCompletionBatch(sessionId);
      return;
    }
    batch.timer = setTimeout(() => {
      batch.timer = undefined;
      void this.#flushCompletionBatch(sessionId);
    }, this.#coalesceWindowMs);
    batch.timer.unref();
  }

  async #flushCompletionBatch(sessionId: string): Promise<void> {
    const batch = this.#batches.get(sessionId);
    if (batch === undefined || batch.items.length === 0) return;
    if (batch.timer !== undefined) {
      clearTimeout(batch.timer);
      batch.timer = undefined;
    }
    const items = batch.items.splice(0);
    this.#batches.delete(sessionId);

    const envelope = formatCompletionEnvelope(items);
    await this.#chat.enqueueSubagentCompletion(sessionId, envelope).catch(() => undefined);
  }

  #clearBatch(sessionId: string): void {
    const batch = this.#batches.get(sessionId);
    if (batch === undefined) return;
    if (batch.timer !== undefined) clearTimeout(batch.timer);
    this.#batches.delete(sessionId);
  }
}

/** Formats one or more subagent completions into a concise, redacted, 16 KiB-bounded envelope. */
export function formatCompletionEnvelope(completions: readonly PendingCompletion[]): string {
  const blocks = completions.map((entry) => {
    const attrs = [
      `id="${entry.subagentId}"`,
      ...(entry.title !== null ? [`title=${JSON.stringify(entry.title)}`] : []),
      `status="${entry.status}"`,
      ...(entry.worktreePath !== null
        ? [`worktreePath=${JSON.stringify(entry.worktreePath)}`]
        : []),
      ...(entry.branch !== null ? [`branch=${JSON.stringify(entry.branch)}`] : []),
    ].join(" ");
    const body = entry.reply ?? "(no reply)";
    return `<subagent-completion ${attrs}>\n${body}\n</subagent-completion>`;
  });
  return boundSubagentText(blocks.join("\n\n"), MAX_SUBAGENT_REPLY_BYTES);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(1, ms)).unref());
}
