import type { Session, SessionKind, Task } from "@corral/protocol/rpc";
import type { StoredSession } from "../sessions/session-store.ts";
import type {
  ImportCandidatesInput,
  ImportCandidatesOutput,
  ImportCandidate,
  ImportSource,
  ImportSessionInput,
  ImportSessionOutput,
} from "@corral/protocol/rpc";
import { randomBytes } from "node:crypto";
import { realpath } from "node:fs/promises";
import { relative } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { AgentKind } from "@corral/protocol/config";
import { codexHasRollout, codexHome } from "../agents/codex-sessions.ts";
import type { ClaudeSdk } from "../chat/claude-driver.ts";
import type { ChatRunStore } from "../chat/chat-runs.ts";
import { gitRead } from "../git/git.ts";
import type { OpenCodeServers } from "../chat/opencode-server.ts";
import type { ProjectStore } from "../projects/project-store.ts";
import type { SerialQueue } from "../tasks/serial-queue.ts";
import type { TaskStore } from "../tasks/task-store.ts";
import { ChatNativeSessionNotFoundError } from "../chat/chat-errors.ts";
import {
  AcpAgentDisabledError,
  AcpAgentUnknownError,
  AgentDisabledError,
  NativeSessionNotFoundError,
} from "../sessions/errors.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { SessionService } from "../sessions/session-service.ts";
import type { TaskService } from "../tasks/task-service.ts";
import { ProjectNotFoundError } from "../projects/errors.ts";
import { newId } from "../storage/ids.ts";
import { CandidateKeys } from "./candidate-key.ts";
import { ImportBindingStore, type ImportBinding, type ImportIdentity } from "./binding-store.ts";
import {
  ImportCandidateStaleError,
  ImportHistoryUnreadableError,
  ImportSessionUnresumableError,
  ImportSourceBusyError,
  ImportSourceReadError,
  ImportUnsupportedError,
  ImportWorktreeInUseError,
} from "./errors.ts";
import {
  discoverSource,
  resolveSessionTitle,
  revalidateSource,
  storeIdentity,
  type RawSession,
  type SourceContext,
} from "./sources.ts";
import {
  checkoutRootOf,
  projectCheckout,
  validateLaunchDirectory,
  type ProjectCheckout,
} from "./workspace.ts";

const DEFAULT_PAGE = 50;
const MAX_PAGE = 200;
const WAIT_FOR_IMPORT_MS = 60_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Error &&
    /UNIQUE constraint failed: import_bindings\.source/i.test(error.message)
  );
}

function sanitizedTitle(value: string, fallback: string): string {
  const title = value
    // oxlint-disable-next-line no-control-regex -- titles come from arbitrary native titles
    .replace(/[\u0000-\u001f\u007f]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 200);
  return title === "" ? fallback : title;
}

async function branchOf(checkoutRoot: string): Promise<string | null> {
  const branch = (await gitRead(checkoutRoot, ["branch", "--show-current"])).trim();
  return branch === "" ? null : branch;
}

/** A candidate before its title is read, so a page pays for titles only after slicing. */
interface RankedRow {
  raw: RawSession;
  workspacePath: string;
  branch: string | null;
  availability: ImportCandidate["availability"];
  title?: string;
}

interface HistoricalOwner {
  taskId: string;
  sessionId: string;
}

export interface ImportServiceOptions {
  db: DatabaseSync;
  projects: ProjectStore;
  tasks: TaskStore;
  taskService: TaskService;
  sessions: SessionStore;
  sessionService: SessionService;
  runs: ChatRunStore;
  workspaces: SerialQueue;
  openCodeServers: OpenCodeServers;
  claudeSdk?: ClaudeSdk | undefined;
}

/**
 * Discovery and one-shot import of native conversations. It owns the source reservation, the
 * private preparation rows and their publication; provider readers live in `sources.ts`.
 */
export class ImportService {
  readonly #db: DatabaseSync;
  readonly #projects: ProjectStore;
  readonly #tasks: TaskStore;
  readonly #taskService: TaskService;
  readonly #sessionStore: SessionStore;
  readonly #sessionService: SessionService;
  readonly #runs: ChatRunStore;
  readonly #workspaces: SerialQueue;
  readonly #openCodeServers: OpenCodeServers;
  readonly #claudeSdk: ClaudeSdk | undefined;
  readonly #bindings: ImportBindingStore;
  readonly #keys = new CandidateKeys(randomBytes(32));

  constructor(options: ImportServiceOptions) {
    this.#db = options.db;
    this.#projects = options.projects;
    this.#tasks = options.tasks;
    this.#taskService = options.taskService;
    this.#sessionStore = options.sessions;
    this.#sessionService = options.sessionService;
    this.#runs = options.runs;
    this.#workspaces = options.workspaces;
    this.#openCodeServers = options.openCodeServers;
    this.#claudeSdk = options.claudeSdk;
    this.#bindings = new ImportBindingStore(options.db);
    this.#sessionService.setImportedSessionSource(
      (sessionId) => this.#bindings.bySession(sessionId) !== undefined,
    );
    this.#sessionService.setImportedSourceGuard((sessionId) => this.assertSessionSource(sessionId));
  }

  /** Drops private rows left by an interrupted import; the cascade removes their binding. */
  recover(): void {
    this.#tasks.discardPendingImports();
  }

  async listCandidates(input: ImportCandidatesInput): Promise<ImportCandidatesOutput> {
    const project = this.#project(input.projectId);
    const checkout = await projectCheckout(project.path);
    const context = this.#context(project.path, input.source);
    const discovery = await discoverSource(context);
    const cursor = input.cursor === undefined ? undefined : this.#keys.readCursor(input.cursor);
    if (input.cursor !== undefined) {
      if (
        cursor === undefined ||
        cursor.projectId !== project.id ||
        cursor.kind !== context.kind ||
        cursor.acpAgentId !== (context.acpAgentId ?? "") ||
        cursor.profileId !== (context.profileId ?? null) ||
        cursor.storeKey !== context.storeKey ||
        cursor.query !== (input.query ?? "")
      )
        throw new ImportCandidateStaleError("This candidate page expired; search again.");
    }
    const limit = Math.min(MAX_PAGE, Math.max(1, input.limit ?? DEFAULT_PAGE));
    const offset = cursor?.offset ?? 0;
    const rows: RankedRow[] = [];
    const branchCache = new Map<string, Promise<string | null>>();
    for (const raw of discovery.sessions) {
      // oxlint-disable-next-line no-await-in-loop -- membership needs the canonical cwd
      const root = await this.#checkoutRootInProject(checkout, raw.cwd);
      if (root === undefined) continue;
      let branch = branchCache.get(root);
      if (branch === undefined) {
        branch = branchOf(root);
        branchCache.set(root, branch);
      }
      // oxlint-disable-next-line no-await-in-loop -- one row needs the branch of its checkout
      const availability = await this.#availability(context, raw, root, checkout.main);
      // oxlint-disable-next-line no-await-in-loop -- the branch belongs to the checkout that accepted the row
      rows.push({ raw, workspacePath: root, branch: await branch, availability });
    }
    const query = (input.query ?? "").toLocaleLowerCase();
    let filtered: RankedRow[];
    if (query === "") {
      filtered = rows;
    } else {
      filtered = [];
      for (const row of rows) {
        // A title search has to read every candidate, so its cost follows the query, not the page.
        // oxlint-disable-next-line no-await-in-loop -- matching needs one native title per row
        const title = await this.#sessionTitle(context, row.raw);
        const values = [
          title,
          row.branch ?? "",
          row.raw.cwd,
          row.workspacePath,
          row.raw.agentSessionId,
        ];
        if (values.some((value) => value.toLocaleLowerCase().includes(query)))
          filtered.push({ ...row, title });
      }
    }
    filtered.sort((left, right) => {
      const a = left.raw.updatedAt ?? -1;
      const b = right.raw.updatedAt ?? -1;
      if (a !== b) return b - a;
      return left.raw.agentSessionId.localeCompare(right.raw.agentSessionId);
    });
    const page = filtered.slice(offset, offset + limit);
    const more = offset + limit < filtered.length;
    return {
      candidates: await Promise.all(
        page.map(async (row) => ({
          candidateKey: this.#keys.candidate({
            projectId: project.id,
            kind: context.kind,
            acpAgentId: context.acpAgentId ?? "",
            profileId: context.profileId,
            storeKey: context.storeKey,
            agentSessionId: row.raw.agentSessionId,
            launchCwd: row.raw.cwd,
            view: row.raw.view,
          }),
          agentSessionId: row.raw.agentSessionId,
          // Only the returned page pays for title reads; browsing a huge store stays bounded.
          title: row.title ?? (await this.#sessionTitle(context, row.raw)),
          launchCwd: row.raw.cwd,
          workspacePath: row.workspacePath,
          branch: row.branch,
          updatedAt: row.raw.updatedAt,
          view: row.raw.view,
          availability: row.availability,
        })),
      ),
      nextCursor: more
        ? this.#keys.cursor({
            projectId: project.id,
            kind: context.kind,
            acpAgentId: context.acpAgentId ?? "",
            profileId: context.profileId,
            storeKey: context.storeKey,
            query: input.query ?? "",
            offset: offset + limit,
          })
        : null,
      truncated: discovery.truncated,
    };
  }

  async importSession(input: ImportSessionInput): Promise<ImportSessionOutput> {
    const project = this.#project(input.projectId);
    const decoded = this.#keys.readCandidate(input.candidateKey);
    if (decoded === undefined)
      throw new ImportCandidateStaleError("This candidate expired; search again.");
    const sourceKind = input.source.kind;
    const sourceAcp = input.source.kind === "acp" ? input.source.acpAgentId : "";
    if (
      decoded.projectId !== project.id ||
      decoded.kind !== sourceKind ||
      decoded.acpAgentId !== sourceAcp ||
      decoded.profileId !== (input.source.kind === "acp" ? null : (input.source.profileId ?? null))
    )
      throw new ImportCandidateStaleError("This candidate belongs to another project or source.");
    const context = this.#context(project.path, input.source);
    if (decoded.storeKey !== context.storeKey)
      throw new ImportCandidateStaleError("The source store changed; search again.");
    const raw = await revalidateSource(context, decoded.agentSessionId);
    if (raw === undefined) throw new NativeSessionNotFoundError(context.kind);
    if (raw.busy === true) throw new ImportSourceBusyError(context.kind);
    if (raw.cwd !== decoded.launchCwd)
      throw new ImportCandidateStaleError(
        "The conversation's working directory changed; search again.",
      );
    const checkout = await projectCheckout(project.path);
    const validated = await validateLaunchDirectory(checkout, raw.cwd).catch(() => undefined);
    if (validated === undefined)
      throw new ImportSessionUnresumableError(
        context.kind,
        "The conversation is not in a checkout of this project anymore.",
      );
    const identity: ImportIdentity = {
      kind: context.kind,
      acpAgentId: context.acpAgentId ?? "",
      storeKey: context.storeKey,
      agentSessionId: raw.agentSessionId,
    };
    const existing = await this.#resolveExisting(identity);
    if (existing !== undefined) return existing;

    return this.#workspaces.run(async () => {
      await this.#assertAvailable(context.kind, validated.checkoutRoot, checkout.main);
      const title = await this.#sessionTitle(context, raw);
      const attempt = this.#reserve(
        project.id,
        context,
        raw,
        validated.checkoutRoot,
        validated.launchCwd,
        validated.branch,
        title,
      );
      if (attempt.existing !== undefined) return attempt.existing;
      try {
        if (raw.view === "chat") this.#sessionService.beginImportScope(attempt.session.id);
        if (raw.view === "chat") await this.#sessionService.importChat(attempt.session.id);
        else this.#assertTerminalSource(context, raw.agentSessionId);
      } catch (error) {
        await this.#cleanup(attempt);
        if (error instanceof ImportSessionUnresumableError) throw error;
        if (error instanceof NativeSessionNotFoundError) throw error;
        if (error instanceof ChatNativeSessionNotFoundError)
          throw new NativeSessionNotFoundError(error.kind);
        throw new ImportHistoryUnreadableError(
          context.kind,
          error instanceof Error ? error.message : String(error),
        );
      }
      try {
        return await this.#publish(attempt, checkout.main);
      } catch (error) {
        await this.#cleanup(attempt);
        throw error;
      }
    });
  }

  #project(projectId: string) {
    const project = this.#projects.get(projectId);
    if (project === undefined) throw new ProjectNotFoundError(projectId);
    return project;
  }

  async #sessionTitle(context: SourceContext, raw: RawSession): Promise<string> {
    return sanitizedTitle(
      await resolveSessionTitle(context, raw),
      `${context.kind} · ${raw.agentSessionId.slice(0, 8)}`,
    );
  }

  #context(projectPath: string, source: ImportSource): SourceContext {
    const kind = AgentKind.parse(source.kind);
    let resolved: ReturnType<SessionService["resolveImportLaunch"]>;
    try {
      resolved = this.#sessionService.resolveImportLaunch({
        kind,
        ...(source.kind === "acp"
          ? { acpAgentId: source.acpAgentId }
          : source.profileId === undefined
            ? {}
            : { profileId: source.profileId }),
      });
    } catch (error) {
      if (
        error instanceof AgentDisabledError ||
        error instanceof AcpAgentDisabledError ||
        error instanceof AcpAgentUnknownError
      )
        throw new ImportUnsupportedError(kind, error.message);
      throw error;
    }
    const args = kind === "antigravity" ? [...resolved.spec.args, "acp"] : resolved.spec.args;
    return {
      kind,
      acpAgentId: resolved.acpAgentId,
      profileId: resolved.profileId,
      storeKey: storeIdentity({
        kind,
        acpAgentId: resolved.acpAgentId,
        command: resolved.spec.command,
        args,
        env: resolved.env,
      }),
      command: resolved.spec.command,
      args,
      env: resolved.env,
      projectPath,
      ...(this.#claudeSdk === undefined ? {} : { claudeSdk: this.#claudeSdk }),
      openCodeServers: this.#openCodeServers,
    };
  }

  async #checkoutRootInProject(
    checkout: ProjectCheckout,
    cwd: string,
  ): Promise<string | undefined> {
    const path = await realpath(cwd).catch(() => undefined);
    if (path === undefined) return undefined;
    for (const root of checkout.roots) {
      const inside = relative(root, path);
      if (inside !== "" && (inside.startsWith("..") || inside.startsWith("/"))) continue;
      // A nested foreign repository is not part of this checkout, even though its path is.
      return (await checkoutRootOf(path)) === root ? root : undefined;
    }
    return undefined;
  }

  async #availability(
    context: SourceContext,
    raw: RawSession,
    root: string,
    main: string,
  ): Promise<ImportCandidate["availability"]> {
    const identity: ImportIdentity = {
      kind: context.kind,
      acpAgentId: context.acpAgentId ?? "",
      storeKey: context.storeKey,
      agentSessionId: raw.agentSessionId,
    };
    const binding = this.#bindings.find(identity);
    if (binding !== undefined) {
      const pending = this.#db
        .prepare("SELECT pending_import FROM tasks WHERE id = ?")
        .get(binding.taskId);
      if (pending === undefined || Number(pending["pending_import"]) !== 0)
        return { status: "busy" };
      const title = this.#tasks.get(binding.taskId)?.title ?? "Imported task";
      return { status: "existing", taskId: binding.taskId, taskTitle: title };
    }
    const historical = this.#historical(identity);
    if (historical !== undefined) {
      return {
        status: "existing",
        taskId: historical.taskId,
        taskTitle: this.#tasks.get(historical.taskId)?.title ?? "Imported task",
      };
    }
    if (raw.busy === true) return { status: "busy" };
    if (root !== main) {
      const owner = await this.#worktreeOwner(root);
      if (owner !== undefined) {
        return { status: "worktree-in-use", taskId: owner.id, taskTitle: owner.title };
      }
    }
    return { status: "available" };
  }

  #historical(identity: ImportIdentity): HistoricalOwner | undefined {
    const rows = this.#db
      .prepare(
        `SELECT s.task_id AS task_id, s.id AS session_id
           FROM sessions s
          WHERE s.kind = ? AND COALESCE(s.acp_agent_id, '') = ? AND s.agent_session_id = ?
         UNION
         SELECT s.task_id AS task_id, s.id AS session_id
           FROM chat_runs r JOIN sessions s ON s.id = r.session_id
          WHERE r.kind = ? AND COALESCE(r.acp_agent_id, '') = ? AND r.agent_session_id = ?
         UNION
         SELECT s.task_id AS task_id, s.id AS session_id
           FROM chat_subagent_runs r JOIN sessions s ON s.id = r.session_id
          WHERE r.kind = ? AND COALESCE(r.acp_agent_id, '') = ? AND r.agent_session_id = ?`,
      )
      .all(
        identity.kind,
        identity.acpAgentId,
        identity.agentSessionId,
        identity.kind,
        identity.acpAgentId,
        identity.agentSessionId,
        identity.kind,
        identity.acpAgentId,
        identity.agentSessionId,
      ) as Array<{ task_id: unknown; session_id: unknown }>;
    const distinct = new Map<string, string>();
    let unresolved = false;
    for (const row of rows) {
      if (typeof row.task_id !== "string" || typeof row.session_id !== "string") continue;
      let facts;
      try {
        facts = this.#sessionService.importSourceFacts(row.session_id);
      } catch {
        facts = undefined;
      }
      if (facts === undefined) {
        // A legacy row cannot prove its store. Guessing would attach a different conversation.
        unresolved = true;
        continue;
      }
      const key = storeIdentity({
        kind: facts.kind,
        acpAgentId: facts.acpAgentId,
        command: facts.command,
        args: facts.args,
        env: facts.env,
      });
      if (key === identity.storeKey) distinct.set(row.task_id, row.session_id);
    }
    if (unresolved && distinct.size === 0)
      throw new ImportCandidateStaleError(
        "This conversation matches a row whose store cannot be identified. Choose the profile that created it.",
      );
    if (distinct.size > 1)
      throw new ImportSourceBusyError(identity.kind as Exclude<SessionKind, "shell">);
    const first = distinct.entries().next().value;
    return first === undefined ? undefined : { taskId: first[0], sessionId: first[1] };
  }

  /** Revalidates an imported binding's native source before a stopped session resumes. */
  async assertSessionSource(sessionId: string): Promise<void> {
    const binding = this.#bindings.bySession(sessionId);
    if (binding === undefined) return;
    const session = this.#sessionService.session(sessionId);
    if (session === undefined) return;
    // A switch, rewind or fork creates a new run and no longer resumes the imported binding.
    if (session.view === "chat" && !this.#sessionService.activeRunImported(sessionId)) return;
    const facts = this.#sessionService.importSourceFacts(sessionId);
    if (facts === undefined) throw new NativeSessionNotFoundError(binding.kind as AgentKind);
    const context: SourceContext = {
      kind: binding.kind as AgentKind,
      acpAgentId: facts.acpAgentId,
      profileId: facts.profileId,
      storeKey: storeIdentity({
        kind: facts.kind,
        acpAgentId: facts.acpAgentId,
        command: facts.command,
        args: facts.args,
        env: facts.env,
      }),
      command: facts.command,
      args: facts.args,
      env: facts.env,
      projectPath: binding.launchCwd,
      ...(this.#claudeSdk === undefined ? {} : { claudeSdk: this.#claudeSdk }),
      openCodeServers: this.#openCodeServers,
    };
    if (context.storeKey !== binding.storeKey)
      throw new NativeSessionNotFoundError(binding.kind as AgentKind);
    let raw;
    try {
      raw = await revalidateSource(context, binding.agentSessionId);
    } catch (error) {
      if (error instanceof ImportSourceReadError) throw error;
      throw new ImportSourceReadError(
        context.kind,
        `the ${context.kind} store could not be read: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (raw === undefined) throw new NativeSessionNotFoundError(binding.kind as AgentKind);
    const actualCwd = await realpath(raw.cwd).catch(() => raw.cwd);
    if (actualCwd !== binding.launchCwd)
      throw new NativeSessionNotFoundError(binding.kind as AgentKind);
  }

  async #worktreeOwner(root: string): Promise<Task | undefined> {
    const real = await realpath(root).catch(() => root);
    for (const task of this.#tasks.list()) {
      const path = await realpath(task.workspacePath).catch(() => task.workspacePath);
      if (path === real) return task;
    }
    return undefined;
  }

  async #assertAvailable(kind: AgentKind, root: string, main: string): Promise<void> {
    if (root === main) return;
    const owner = await this.#worktreeOwner(root);
    if (owner !== undefined) throw new ImportWorktreeInUseError(owner.id, owner.title);
  }

  #assertTerminalSource(context: SourceContext, agentSessionId: string): void {
    if (context.kind !== "codex")
      throw new ImportSessionUnresumableError(
        context.kind,
        `the ${context.kind} agent has no chat driver and no terminal import`,
      );
    if (!codexHasRollout(codexHome(context.env), agentSessionId))
      throw new NativeSessionNotFoundError("codex");
  }

  #reserve(
    projectId: string,
    context: SourceContext,
    raw: RawSession,
    checkoutRoot: string,
    launchCwd: string,
    branch: string | null,
    title: string,
  ): { existing?: ImportSessionOutput; task: Task; session: Session; runId: string | null } {
    const taskId = newId();
    const sessionId = newId();
    const task: Task = {
      id: taskId,
      projectId,
      title,
      titleSource: "generated",
      prompt: null,
      primarySessionId: null,
      branch,
      workspacePath: checkoutRoot,
      workspaceRevision: 0,
      ownsWorktree: false,
      state: "active",
      seenAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      createdAt: Date.now(),
    };
    const launch = this.#sessionService.resolveImportLaunch({
      kind: context.kind,
      ...(context.profileId === null ? {} : { profileId: context.profileId }),
      ...(context.acpAgentId === null ? {} : { acpAgentId: context.acpAgentId }),
      model: raw.model,
    });
    const stored: StoredSession = {
      id: sessionId,
      taskId,
      launchCwd,
      kind: context.kind,
      view: raw.view,
      agentSessionId: raw.agentSessionId,
      state: "stopped",
      label: null,
      createdAt: Date.now(),
      launch: launch.launch,
      acpAgentId: launch.acpAgentId,
    };
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#tasks.insert(task);
      this.#tasks.markPendingImport(taskId);
      this.#sessionStore.insert(stored, launch.spec);
      this.#sessionStore.markPendingImport(sessionId);
      this.#tasks.setPrimarySession(taskId, sessionId);
      const run =
        raw.view === "chat"
          ? this.#runs.create({
              sessionId,
              kind: context.kind,
              profileId: context.profileId,
              acpAgentId: context.acpAgentId,
              model: launch.launch.model,
              provider: launch.launch.provider,
              agentSessionId: raw.agentSessionId,
              launchSpec: launch.spec,
              imported: true,
            })
          : undefined;
      this.#bindings.insert({
        taskId,
        sessionId,
        runId: run?.id ?? null,
        projectId,
        kind: context.kind,
        acpAgentId: context.acpAgentId ?? "",
        storeKey: context.storeKey,
        agentSessionId: raw.agentSessionId,
        launchCwd,
        workspacePath: checkoutRoot,
        view: raw.view,
        createdAt: Date.now(),
      });
      this.#db.exec("COMMIT");
      return {
        task: this.#tasks.get(taskId)!,
        session: this.#sessionService.session(sessionId)!,
        runId: run?.id ?? null,
      };
    } catch (error) {
      this.#db.exec("ROLLBACK");
      if (!isUniqueViolation(error)) throw error;
    }
    const binding = this.#bindings.find({
      kind: context.kind,
      acpAgentId: context.acpAgentId ?? "",
      storeKey: context.storeKey,
      agentSessionId: raw.agentSessionId,
    });
    const existing = binding === undefined ? undefined : this.#existingFromBinding(binding);
    const pending =
      binding === undefined
        ? undefined
        : this.#db.prepare("SELECT pending_import FROM tasks WHERE id = ?").get(binding.taskId);
    if (existing === undefined || pending === undefined || Number(pending["pending_import"]) !== 0)
      throw new ImportSourceBusyError(context.kind);
    return { task, session: existing.session, runId: null, existing };
  }

  #existingFromBinding(binding: ImportBinding): ImportSessionOutput | undefined {
    const task = this.#tasks.get(binding.taskId);
    const session = this.#sessionService.session(binding.sessionId);
    if (task === undefined || session === undefined) return undefined;
    return { status: "existing", task, session };
  }

  async #resolveExisting(identity: ImportIdentity): Promise<ImportSessionOutput | undefined> {
    const binding = this.#bindings.find(identity);
    if (binding !== undefined) {
      const deadline = Date.now() + WAIT_FOR_IMPORT_MS;
      while (Date.now() < deadline) {
        const pending = this.#db
          .prepare("SELECT pending_import FROM tasks WHERE id = ?")
          .get(binding.taskId);
        if (pending === undefined) return undefined;
        if (Number(pending["pending_import"]) === 0) {
          const existing = this.#existingFromBinding(binding);
          if (existing !== undefined) return existing;
          return undefined;
        }
        // oxlint-disable-next-line no-await-in-loop -- another client is publishing this source
        await delay(50);
      }
      throw new ImportSourceBusyError(identity.kind as Exclude<SessionKind, "shell">);
    }
    const historical = this.#historical(identity);
    if (historical === undefined) return undefined;
    const task = this.#tasks.get(historical.taskId);
    const session = this.#sessionService.session(historical.sessionId);
    if (task === undefined || session === undefined) return undefined;
    return { status: "existing", task, session };
  }

  async #publish(
    attempt: { task: Task; session: Session; runId: string | null },
    main: string,
  ): Promise<ImportSessionOutput> {
    await this.#assertAvailable(
      attempt.session.kind as AgentKind,
      attempt.task.workspacePath,
      main,
    );
    this.#sessionService.publishImport(attempt.session.id, false);
    this.#taskService.publishImport(attempt.task.id, false);
    this.#sessionService.notifyChange();
    this.#taskService.notifyChange();
    return {
      status: "created",
      task: this.#taskService.get(attempt.task.id),
      session: this.#sessionService.session(attempt.session.id)!,
    };
  }

  async #cleanup(attempt: { task: Task; session: Session }): Promise<void> {
    await this.#sessionService.discardImport(attempt.session.id).catch(() => undefined);
    this.#bindings.deleteBySession(attempt.session.id);
    this.#taskService.discardImport(attempt.task.id);
  }
}
