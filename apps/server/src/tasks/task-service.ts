import type {
  CreateTaskInput,
  Project,
  Session,
  SessionView,
  Task,
  TaskAgent,
} from "@corral/protocol/rpc";
import { existsSync } from "node:fs";
import { mkdir, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { ChangeFeed } from "../changes/change-feed.ts";
import { workspaceExists } from "../files/file-access.ts";
import { GitError } from "../git/git.ts";
import { directoryName, slugifyTitle, uniqueName } from "../git/names.ts";
import {
  addWorktreeOnExistingBranch,
  checkedOutBranches,
  createBranch,
  createTrackingBranch,
  currentBranch,
  deleteBranch,
  isValidBranchName,
  listBranches,
  pruneWorktrees,
  removeWorktree,
  requireCommit,
  uncommittedPaths,
} from "../git/repository.ts";
import { HasLiveTerminalsError, ProjectNotFoundError } from "../projects/errors.ts";
import type { ProjectTasks } from "../projects/project-service.ts";
import type { ProjectStore } from "../projects/project-store.ts";
import { logNamingProblem, namingPlan, requestName } from "../naming/naming.ts";
import type { NamingPlan, NamingSettingsSource } from "../naming/naming.ts";
import { sanitizeGeneratedSlug } from "../naming/naming-output.ts";
import type { NamingName } from "../naming/naming-output.ts";
import { newId } from "../storage/ids.ts";
import { allocatedTaskTitle, generatedTaskName } from "./generated-name.ts";
import {
  BlankTaskTitleError,
  SettledTaskSnoozeError,
  SnoozeTimeError,
  type SnoozeBlocker,
  TaskAttachmentsUnsupportedError,
  TaskNeedsUserError,
  TaskNotFoundError,
  WorktreeDirtyError,
  WorkspaceChangedError,
} from "./errors.ts";
import { attachedWorktree } from "./attached-worktree.ts";
import { SerialQueue } from "./serial-queue.ts";
import { seedTitle } from "./seed-title.ts";
import type { TaskSettings } from "./task-settings.ts";
import type { TaskStore } from "./task-store.ts";
import {
  isPlanFailure,
  normalizedBranchPrefix,
  planWorktree,
  type WorktreePlan,
} from "./worktree-plan.ts";

type BranchCreatingPlan = Extract<WorktreePlan, { kind: "new-branch" | "track-remote" }>;

/** The task's binding after a runtime worktree write; the caller's own cwd is not part of it. */
export interface WorktreeBinding {
  workspacePath: string;
  branch: string | null;
  changed: boolean;
  ownsWorktree: boolean;
}

/**
 * An agent may ask for the branch and its base, never for a path: a Corral-created worktree always
 * lives under the configured root, where task removal can find and remove it.
 */
export interface CreateWorktreeInput {
  branch?: string;
  base?: string;
}

export interface WorktreeOperations {
  /** Creates the branch the plan needs; rejects when another process already created it. */
  createBranch(repo: string, plan: BranchCreatingPlan): Promise<void>;
  /** Adds the worktree for the plan's branch, which this attempt owns by then. */
  addWorktree(repo: string, path: string, plan: WorktreePlan): Promise<void>;
}

/** The real git operations; a test replaces one of them to fail between planning and undo. */
const gitWorktrees: WorktreeOperations = {
  createBranch(repo, plan) {
    return plan.kind === "new-branch"
      ? createBranch(repo, { branch: plan.branch, base: plan.base })
      : createTrackingBranch(repo, { branch: plan.branch, remoteBranch: plan.remoteBranch });
  },
  addWorktree(repo, path, plan) {
    return addWorktreeOnExistingBranch(repo, { path, branch: plan.branch });
  },
};

/** What tasks need from the sessions that run in them. */
export interface TaskSessions {
  hasRunningIn(taskIds: ReadonlySet<string>): boolean;
  /** Which wait still refuses a snooze for any session of the tasks; a question does not. */
  snoozeBlockerIn(taskIds: ReadonlySet<string>): SnoozeBlocker | null;
  /** Stops and forgets every session of the tasks; resolves once the processes are gone. */
  removeAllIn(taskIds: ReadonlySet<string>): Promise<void>;
  /**
   * Closes every terminal whose cwd is `workspacePath` or inside it — a loose terminal is not a
   * session — and resolves once each process is gone. A close that rejects stops the sweep.
   */
  closeTerminalsIn(workspacePath: string): Promise<void>;
  /**
   * Starts a task's primary agent session with the task's prompt. A launch that fails does not
   * throw: it leaves the session `stopped` with its launch error, so the task keeps it and the
   * user can start it again.
   */
  startPrimary(
    taskId: string,
    agent: TaskAgent,
    prompt: string | null,
    attachments?: { ownerId: string; ids: readonly string[] },
  ): Promise<Session>;
  /** Whether this build has a chat driver for the agent, so a configured `chat` view can apply. */
  hasChatDriver(kind: TaskAgent["kind"]): boolean;
}

/** Staged uploads a create may claim after it writes the task. */
export interface TaskAttachments {
  /** Validates ownership whether the upload is still staged or already claimed. */
  assertOwner(ownerId: string, ids: readonly string[]): void;
  staged(
    ownerId: string,
    ids: readonly string[],
  ): readonly { filename?: string | null | undefined }[];
}

export class TaskService implements ProjectTasks {
  readonly #store: TaskStore;
  readonly #projects: ProjectStore;
  readonly #sessions: TaskSessions;
  readonly #attachments: TaskAttachments | undefined;
  readonly #settings: TaskSettings;
  readonly #naming: NamingSettingsSource;
  readonly #worktree: WorktreeOperations;
  readonly #dataDir: string;
  readonly #changes = new ChangeFeed();
  // Branch and directory names are picked, then used, with git calls in between.
  readonly #mutations = new SerialQueue();
  readonly #workspaces: SerialQueue;
  readonly #workspaceChanged: ((taskId: string) => void) | undefined;

  constructor(options: {
    dataDir: string;
    store: TaskStore;
    projects: ProjectStore;
    sessions: TaskSessions;
    settings: TaskSettings;
    naming: NamingSettingsSource;
    /** Staged uploads a create claims; absent refuses `attachmentIds`. */
    attachments?: TaskAttachments;
    /** Test seam; production runs git. */
    worktree?: Partial<WorktreeOperations>;
    workspaces?: SerialQueue;
    workspaceChanged?: (taskId: string) => void;
  }) {
    this.#store = options.store;
    this.#dataDir = options.dataDir;
    this.#projects = options.projects;
    this.#sessions = options.sessions;
    this.#attachments = options.attachments;
    this.#settings = options.settings;
    this.#naming = options.naming;
    this.#worktree = { ...gitWorktrees, ...options.worktree };
    this.#workspaces = options.workspaces ?? new SerialQueue();
    this.#workspaceChanged = options.workspaceChanged;
  }

  list(): Task[] {
    return this.#store.list();
  }

  get(id: string): Task {
    const task = this.#store.get(id);
    if (!task) throw new TaskNotFoundError(id);
    return task;
  }

  watch(signal: AbortSignal | undefined): AsyncGenerator<Task[]> {
    return this.#changes.watch(() => this.list(), signal);
  }

  create(input: CreateTaskInput, ownerId?: string): Promise<Task> {
    return this.#create(input, ownerId);
  }

  setState(id: string, state: Task["state"]): Promise<Task> {
    return this.#mutations.run(() => this.#setState(id, state));
  }

  /**
   * Leaves the active list until `snoozedUntil` without touching the state: the sessions keep
   * running. A permission or sign-in wait is refused because the wake rule returns it at once; a
   * question is deferred, and only a newer one wakes the task. A past time is refused because it
   * would leave the row in the active list while claiming a snooze.
   */
  snooze(id: string, snoozedUntil: number): Promise<Task> {
    return this.#mutations.run(async () => {
      const task = this.get(id);
      if (task.state === "settled") throw new SettledTaskSnoozeError();
      if (!Number.isSafeInteger(snoozedUntil) || snoozedUntil <= Date.now())
        throw new SnoozeTimeError(snoozedUntil);
      const blocker = this.#sessions.snoozeBlockerIn(new Set([id]));
      if (blocker !== null) throw new TaskNeedsUserError(blocker);
      this.#store.setSnooze(id, snoozedUntil, Date.now());
      this.#changes.notify();
      return this.get(id);
    });
  }

  /** Ends a snooze now; a task that is not snoozed is returned without a write. */
  unsnooze(id: string): Promise<Task> {
    return this.#mutations.run(async () => {
      const task = this.get(id);
      if (task.snoozedUntil === null && task.snoozedAt === null) return task;
      this.#store.clearSnooze(id);
      this.#changes.notify();
      return this.get(id);
    });
  }

  rename(id: string, title: string): Promise<Task> {
    // Queued like every other task mutation: a removal that is stopping sessions must finish
    // first, so a rename never writes into a task that is going away. A4's generated title has to
    // write through this queue too, and only when `title_source <> 'user'`.
    return this.#mutations.run(async () => {
      // The wire schema refuses a blank title before the handler; a direct caller gets the same
      // refusal instead of a row whose title cannot be parsed back.
      const trimmed = title.trim();
      if (trimmed === "") throw new BlankTaskTitleError();
      this.get(id);
      this.#store.rename(id, trimmed);
      this.#changes.notify();
      return this.get(id);
    });
  }

  /** Records that the user has seen the task's current agent update; the server stamps the time. */
  markSeen(id: string): Task {
    this.get(id);
    this.#store.setSeenAt(id, Date.now());
    this.#changes.notify();
    return this.get(id);
  }

  remove(id: string, force: boolean, workspaceRevision: number): Promise<void> {
    return this.#mutations.run(() =>
      this.#workspaces.run(() => this.#remove(id, force, workspaceRevision)),
    );
  }

  /**
   * Creates a Corral-owned worktree for a task still in the project's main checkout. Plans and
   * creates through the same pipeline as task creation, so a failure undoes only the branch and
   * directory this attempt made.
   */
  createWorktree(
    caller: { taskId: string; launchCwd: string; authorized(): boolean },
    input: CreateWorktreeInput,
  ): Promise<WorktreeBinding> {
    return this.#workspaces.run(async () => {
      if (!caller.authorized()) throw new GitError("the calling agent session is no longer active");
      const task = this.get(caller.taskId);
      if (task.projectId === null) throw new GitError("the task has no Git project");
      const project = this.#project(task.projectId);
      if (!(await this.#onMainCheckout(task, project)))
        throw new GitError("the task already has a worktree");
      const workspace = {
        type: "new-branch" as const,
        ...(input.branch === undefined ? {} : { branch: input.branch }),
        ...(input.base === undefined ? {} : { baseBranch: input.base }),
      };
      const plan = await this.#planWorktree(workspace, project, task.title, undefined);
      const path = this.#freeWorktreePath(project, plan.directory);
      await mkdir(join(path, ".."), { recursive: true });
      // The row does not own the pair until it is written: a failed create or a revoked credential
      // leaves neither the branch nor the worktree behind.
      let createdBranch = false;
      try {
        if (plan.kind !== "existing-branch") {
          await this.#worktree.createBranch(project.path, plan);
          createdBranch = true;
        }
        await this.#worktree.addWorktree(project.path, path, plan);
        if (!caller.authorized())
          throw new GitError("the calling agent session is no longer active");
        if (!this.#store.bindWorktree(task.id, path, plan.branch, true))
          throw new TaskNotFoundError(task.id);
      } catch (error) {
        await undoWorktree(project.path, path, plan, createdBranch);
        throw error;
      }
      this.#changes.notify();
      this.#workspaceChanged?.(task.id);
      return { workspacePath: path, branch: plan.branch, changed: true, ownsWorktree: true };
    });
  }

  attachWorktree(
    caller: { taskId: string; launchCwd: string; authorized(): boolean },
    path: string,
    home: string,
  ): Promise<WorktreeBinding> {
    return this.#workspaces.run(async () => {
      if (!caller.authorized()) throw new GitError("the calling agent session is no longer active");
      const task = this.get(caller.taskId);
      if (task.projectId === null) throw new GitError("the task has no Git project");
      const project = this.#project(task.projectId);
      const worktree = await attachedWorktree(project.path, caller.launchCwd, path, home);
      const previous = await realpath(task.workspacePath).catch(() => undefined);
      if (!caller.authorized()) throw new GitError("the calling agent session is no longer active");
      // Re-attaching the task's own workspace leaves the row alone, so its ownership is the
      // row's, not a guess: a task that owns its worktree still owns it after the no-op.
      if (previous === worktree.path)
        return {
          workspacePath: task.workspacePath,
          branch: task.branch,
          changed: false,
          ownsWorktree: task.ownsWorktree,
        };
      if (!(await this.#onMainCheckout(task, project)))
        throw new GitError("the task already has a worktree");

      // A worktree belongs to one task whether Corral made it or the user attached it earlier.
      const otherPaths = await Promise.all(
        this.#store
          .list()
          .filter((other) => other.id !== task.id)
          .map(({ workspacePath }) => realpath(workspacePath).catch(() => undefined)),
      );
      if (otherPaths.includes(worktree.path))
        throw new GitError("another task already uses that worktree");
      if (!caller.authorized()) throw new GitError("the calling agent session is no longer active");
      if (!this.#store.bindWorktree(task.id, worktree.path, worktree.branch, false))
        throw new TaskNotFoundError(task.id);
      this.#changes.notify();
      this.#workspaceChanged?.(task.id);
      // An attach always binds an external worktree, which is never owned by the task.
      return {
        workspacePath: worktree.path,
        branch: worktree.branch,
        changed: true,
        ownsWorktree: false,
      };
    });
  }

  /**
   * Whether a project can be removed is answered on the task mutation queue, together with the
   * terminal close and the row deletion: a create holds that queue from its worktree until its
   * task and primary session are recorded, so a project removed during a launch now waits and is
   * then refused, instead of cascading the task and leaving the just-started terminal behind.
   */
  async removeProject(projectId: string): Promise<void> {
    return this.#mutations.run(() =>
      this.#workspaces.run(async () => {
        this.#project(projectId);
        const ids = new Set(this.#store.idsOfProject(projectId));
        if (this.#sessions.hasRunningIn(ids)) throw new HasLiveTerminalsError();
        await this.#sessions.removeAllIn(ids);
        this.#projects.delete(projectId);
        this.#changes.notify();
      }),
    );
  }

  /** A task lost its primary session outside this service; clients get the list without the id. */
  primarySessionRemoved(): void {
    this.#changes.notify();
  }

  /** Publishes one fully prepared import; nothing else changes the task row. */
  publishImport(taskId: string, notify = true): Task {
    this.#store.publishImport(taskId);
    if (notify) this.#changes.notify();
    return this.get(taskId);
  }

  notifyChange(): void {
    this.#changes.notify();
  }

  /** Removes a private import task that never published; its sessions cascade with it. */
  discardImport(taskId: string): void {
    this.#store.delete(taskId);
    this.#changes.notify();
  }

  /**
   * A start, restart, prompt or a resolved blocked hand makes the task active and ends a snooze.
   * This is deliberately not `setState`: it runs inside a session-queue job, and a one-field write
   * whose ordering against the other task mutations is not at stake should not wait on that queue
   * while the session transition is open. A settle racing this write is last-write-wins, and a
   * start that fails after it leaves the task active.
   */
  taskActivated(taskId: string): void {
    this.#store.setState(taskId, "active");
    // New work in a snoozed task is the user coming back to it; a hidden row would lose the session.
    this.#store.clearSnooze(taskId);
    this.#changes.notify();
  }

  /**
   * Stores a fork's task row before its session exists. The session's foreign key needs the task,
   * and the caller publishes with `taskActivated` only once the session and its primary reference
   * are in place, so a fork never appears as a chatless task.
   */
  taskForked(task: Task): void {
    this.#store.insert(task);
  }

  async #create(input: CreateTaskInput, ownerId?: string): Promise<Task> {
    const { workspace } = input;
    // A blank prompt is the same as none; the wire schema trimmed it already.
    const prompt = input.prompt === undefined || input.prompt === "" ? null : input.prompt;
    const attachmentIds = input.attachmentIds;
    const attachments =
      attachmentIds === undefined
        ? undefined
        : { ownerId: ownerId ?? "", ids: attachmentIds as readonly string[] };
    if (attachments !== undefined) {
      if (this.#attachments === undefined) throw new TaskAttachmentsUnsupportedError();
      // Ownership is checked before idempotency: a wrong owner must never receive another
      // principal's recorded task.
      this.#attachments.assertOwner(attachments.ownerId, attachments.ids);
      const project = input.projectId === null ? null : this.#project(input.projectId);
      if (input.agent === undefined || this.#viewFor(project, input.agent) !== "chat")
        throw new TaskAttachmentsUnsupportedError();
    }
    const creationKey =
      attachmentIds === undefined ? undefined : attachmentCreationKey(attachmentIds);
    if (creationKey !== undefined) {
      // A create whose answer was lost may be retried with the same staged files. The first
      // attempt's task is the answer; the files are already claimed by its session.
      const existing = this.#store.findByCreationKey(creationKey);
      if (existing !== undefined) return existing;
    }
    const staged =
      attachments === undefined
        ? undefined
        : this.#attachments!.staged(attachments.ownerId, attachments.ids);
    const firstAttachmentName = staged?.find((record) => record.filename !== null)?.filename;
    // An explicit title and an issue's title are the user's: the first was typed, the second seen
    // and accepted. Only a prompt-only task gets the seed; a file-only task is named by its file.
    const named = input.title ?? input.source?.title;
    const title =
      named ?? (prompt !== null ? seedTitle(prompt) : (firstAttachmentName ?? undefined));
    const explicitTerminal = input.agent?.view === "terminal";
    // The contract requires one of the three, or an explicit terminal launch; this guard keeps
    // direct callers honest too.
    if (title === undefined && !explicitTerminal)
      throw new Error(
        "a title is required unless the task comes from an issue source, a prompt, attachments or an explicit terminal launch",
      );
    const titleSource: Task["titleSource"] = named === undefined ? "seed" : "user";
    if (workspace.type === "scratch") {
      if (input.projectId !== null) throw new Error("scratch cannot have a project");
      return this.#mutations.run(async () => {
        const existing =
          creationKey === undefined ? undefined : this.#store.findByCreationKey(creationKey);
        if (existing !== undefined) return existing;
        const allocated = title ?? this.#allocateTitle();
        const id = newId();
        const date = new Date().toISOString().slice(0, 10);
        const path = join(
          this.#dataDir,
          "scratch",
          `${date}-${slugifyTitle(allocated)}-${id.replaceAll("-", "").slice(0, 12)}`,
        );
        await mkdir(join(this.#dataDir, "scratch"), { recursive: true });
        // Exclusive creation refuses a collision instead of ever reusing another task's files.
        await mkdir(path);
        const task: Task = {
          id,
          projectId: null,
          title: allocated,
          titleSource: title === undefined ? "generated" : titleSource,
          prompt,
          primarySessionId: null,
          branch: null,
          workspacePath: path,
          workspaceRevision: 0,
          ownsWorktree: false,
          state: "active",
          seenAt: null,
          snoozedUntil: null,
          snoozedAt: null,
          createdAt: Date.now(),
          ...(input.source === undefined ? {} : { source: input.source }),
        };
        // Even an uncommitted failed create leaves the directory intact: files may have appeared
        // there between creation and failure, and are never ours to destroy.
        return this.#record(task, input.agent, attachments, creationKey);
      });
    }
    if (input.projectId === null) throw new Error("project workspace requires a project");
    const project = this.#project(input.projectId);
    // Only a new branch the user did not name can take a generated slug; an existing branch keeps
    // its name, and the worktree directory follows it.
    const generatedSlug =
      workspace.type === "new-branch" &&
      workspace.branch === undefined &&
      this.#settings.slugMode(project) === "generated";
    // Naming runs only for a prompt-only task with a configured runner.
    let naming: { plan: NamingPlan; prompt: string } | undefined;
    if (named === undefined && prompt !== null) {
      const plan = namingPlan(this.#naming, { generatedSlug });
      if (plan !== undefined) naming = { plan, prompt };
    }
    // A prompt-free worktree gets one local readable base when neither branch nor directory names
    // it. Allocation happens on the mutation queue below, after the actual plan, so title,
    // branch and directory come from what git accepted, not from a proposal.
    const automaticSlug =
      explicitTerminal &&
      prompt === null &&
      input.source === undefined &&
      workspace.type === "new-branch" &&
      workspace.branch === undefined &&
      workspace.directory === undefined
        ? generatedTaskName()
        : undefined;

    if (workspace.type === "main-worktree") {
      return this.#mutations.run(async () => {
        const existing =
          creationKey === undefined ? undefined : this.#store.findByCreationKey(creationKey);
        if (existing !== undefined) return existing;
        const allocated = title ?? this.#allocateTitle();
        const task = this.#newTask(input, project, {
          title: allocated,
          titleSource: title === undefined ? "generated" : titleSource,
          prompt,
        });
        task.branch = (await currentBranch(project.path)) ?? "HEAD";
        const recorded = await this.#record(task, input.agent, attachments, creationKey);
        // The task is visible with its seed title now; a slow naming call must not hold the
        // response or the mutation queue. Its write is queued and never replaces a user's title.
        if (naming !== undefined)
          void this.#nameLater(recorded.id, naming.plan, naming.prompt, project.name);
        return recorded;
      });
    }

    const name =
      naming === undefined
        ? undefined
        : await requestName(naming.plan, { prompt: naming.prompt, projectName: project.name });
    return this.#mutations.run(() =>
      this.#createInWorktree(input, workspace, project, {
        title: name?.title ?? title,
        titleSource: name === undefined ? titleSource : "generated",
        prompt,
        name,
        generatedSlug: naming?.plan.generatedSlug === true,
        automaticSlug,
        attachments,
        creationKey,
      }),
    );
  }

  /** A generated title no stored task already uses; read and allocated on the mutation queue. */
  #allocateTitle(): string {
    const taken = new Set(this.#store.list().map((task) => task.title.toLocaleLowerCase()));
    return allocatedTaskTitle((candidate) => taken.has(candidate.toLocaleLowerCase()));
  }

  #newTask(
    input: CreateTaskInput,
    project: Project,
    fields: { title: string; titleSource: Task["titleSource"]; prompt: string | null },
  ): Task {
    return {
      id: newId(),
      projectId: project.id,
      title: fields.title,
      titleSource: fields.titleSource,
      ...(input.source === undefined ? {} : { source: input.source }),
      prompt: fields.prompt,
      primarySessionId: null,
      branch: "",
      workspacePath: project.path,
      workspaceRevision: 0,
      ownsWorktree: false,
      state: "active",
      seenAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      createdAt: Date.now(),
    };
  }

  async #createInWorktree(
    input: CreateTaskInput,
    workspace: Exclude<CreateTaskInput["workspace"], { type: "main-worktree" | "scratch" }>,
    project: Project,
    fields: {
      title: string | undefined;
      titleSource: Task["titleSource"];
      prompt: string | null;
      name: NamingName | undefined;
      generatedSlug: boolean;
      automaticSlug: string | undefined;
      attachments: { ownerId: string; ids: readonly string[] } | undefined;
      creationKey: string | undefined;
    },
  ): Promise<Task> {
    const existing =
      fields.creationKey === undefined
        ? undefined
        : this.#store.findByCreationKey(fields.creationKey);
    if (existing !== undefined) return existing;
    const branchPrefix = this.#settings.branchPrefix(project);
    const slug =
      fields.generatedSlug && fields.name !== undefined
        ? this.#generatedSlugOf(fields.name, branchPrefix)
        : fields.automaticSlug;
    const plan = await this.#planWorktree(
      workspace,
      project,
      fields.title ?? fields.automaticSlug ?? "task",
      slug,
    );
    // An unnamed prompt-free task is labeled by the branch git actually allocated, not by the
    // proposed base; collision suffixes therefore appear in the title too.
    const task = this.#newTask(input, project, {
      title: fields.title ?? plan.branch,
      titleSource: fields.title === undefined ? "generated" : fields.titleSource,
      prompt: fields.prompt,
    });
    // The picker's list is a snapshot; the worktree list is read again immediately before the
    // branch is checked out, so a branch taken since then is named instead of echoing git stderr.
    if (plan.kind !== "new-branch") {
      const held = (await checkedOutBranches(project.path)).get(plan.branch);
      if (held !== undefined)
        throw new GitError(
          `branch '${plan.branch}' is already checked out at ${held}; choose another branch`,
        );
    }
    const path = this.#freeWorktreePath(project, plan.directory);
    await mkdir(join(path, ".."), { recursive: true });
    // The branch is created first, in one atomic git call: if another process already made it,
    // `createdBranch` stays false and undo leaves that branch alone. The row is the owner of the
    // worktree and the branch: while it does not exist, the attempt's branch and worktree are
    // unowned and go together; once it exists, a launch that fails keeps everything.
    const recordedProject = await this.#workspaces.run(async () => {
      let createdBranch = false;
      try {
        if (plan.kind !== "existing-branch") {
          await this.#worktree.createBranch(project.path, plan);
          createdBranch = true;
        }
        await this.#worktree.addWorktree(project.path, path, plan);
        task.branch = plan.branch;
        task.workspacePath = path;
        task.ownsWorktree = true;
        const result = this.#recordTask(task, fields.creationKey);
        if (!result.inserted) {
          await undoWorktree(project.path, path, plan, createdBranch);
          return { ...result, task: undefined };
        }
        return { ...result, task };
      } catch (error) {
        await undoWorktree(project.path, path, plan, createdBranch);
        throw error;
      }
    });
    if (recordedProject.task === undefined) {
      const recorded =
        fields.creationKey === undefined
          ? undefined
          : this.#store.findByCreationKey(fields.creationKey);
      if (recorded !== undefined) return recorded;
      throw new Error("the task could not be recorded");
    }
    return this.#startPrimary(task, input.agent, recordedProject.project, fields.attachments);
  }

  /**
   * The generated slug both the branch and the worktree directory are named after. The branch the
   * agent returned may carry the configured prefix; it must sanitize to the same slug as the
   * worktree, or the pair is not one name and the title's slug is used instead.
   */
  #generatedSlugOf(name: NamingName, branchPrefix: string): string | undefined {
    const prefix = normalizedBranchPrefix(branchPrefix);
    const branch = name.branch ?? "";
    const branchText =
      prefix !== "" && branch.startsWith(prefix) ? branch.slice(prefix.length) : branch;
    const worktree = sanitizeGeneratedSlug(name.worktree ?? "");
    const branchSlug = sanitizeGeneratedSlug(branchText);
    if (worktree === "" || branchSlug === "") {
      logNamingProblem(
        "the generated branch or worktree has no usable slug; using the title's slug",
      );
      return undefined;
    }
    if (worktree !== branchSlug) {
      logNamingProblem("the generated branch and worktree disagree; using the title's slug");
      return undefined;
    }
    return worktree;
  }

  async #planWorktree(
    workspace: Exclude<CreateTaskInput["workspace"], { type: "main-worktree" | "scratch" }>,
    project: Project,
    title: string,
    generatedSlug: string | undefined,
  ): Promise<WorktreePlan> {
    const context = {
      title,
      branchPrefix: this.#settings.branchPrefix(project),
      defaultBaseBranch: project.defaultBaseBranch,
      branches: await listBranches(project.path),
    };
    const planned = (slug: string | undefined) =>
      planWorktree(workspace, slug === undefined ? context : { ...context, generatedSlug: slug });
    let plan = planned(generatedSlug);
    if (isPlanFailure(plan)) throw new GitError(plan.problem);
    if (plan.kind === "new-branch" && !(await isValidBranchName(project.path, plan.branch))) {
      // Only a generated name can fall back; a branch the user chose is theirs to fix.
      if (generatedSlug === undefined || workspace.branch !== undefined)
        throw new GitError(`'${plan.branch}' is not a valid branch name`);
      logNamingProblem(
        `the generated branch '${plan.branch}' is not a valid branch name; using the title's slug`,
      );
      plan = planned(undefined);
      if (isPlanFailure(plan)) throw new GitError(plan.problem);
      if (plan.kind === "new-branch" && !(await isValidBranchName(project.path, plan.branch)))
        throw new GitError(`'${plan.branch}' is not a valid branch name`);
    }
    if (plan.kind === "new-branch") await requireCommit(project.path, plan.base);
    return plan;
  }

  /**
   * A runtime binding starts from the project's main checkout only: a task already on a worktree
   * (owned or attached) cannot be moved to a second one, because its earlier binding would be lost.
   */
  async #onMainCheckout(task: Task, project: Project): Promise<boolean> {
    if (task.ownsWorktree) return false;
    const [workspace, main] = await Promise.all([
      realpath(task.workspacePath).catch(() => undefined),
      realpath(project.path).catch(() => undefined),
    ]);
    return workspace !== undefined && workspace === main;
  }

  /**
   * Names a task after it was already recorded (the main working tree): the generated title is
   * written through the mutation queue, and only while the title is not the user's.
   */
  async #nameLater(
    taskId: string,
    plan: NamingPlan,
    prompt: string,
    projectName: string,
  ): Promise<void> {
    try {
      const name = await requestName(plan, { prompt, projectName });
      if (name === undefined) return;
      await this.#mutations.run(async () => {
        if (this.#store.setGeneratedTitle(taskId, name.title)) {
          this.#changes.notify();
          return;
        }
        if (this.#store.get(taskId)?.titleSource === "user")
          logNamingProblem(
            "the task was renamed while its title was generated; keeping the user's title",
          );
      });
    } catch (error) {
      logNamingProblem(error instanceof Error ? error.message : String(error));
    }
  }

  #project(id: string) {
    const project = this.#projects.get(id);
    if (!project) throw new ProjectNotFoundError(id);
    return project;
  }

  /**
   * Stores the task and, when the composer named an agent, starts its primary session with the
   * prompt. One notification covers both, so a client never sees a task without the session it
   * was created with.
   */
  async #record(
    task: Task,
    agent: TaskAgent | undefined,
    attachments: { ownerId: string; ids: readonly string[] } | undefined,
    creationKey: string | undefined,
  ): Promise<Task> {
    const { project, inserted } = this.#recordTask(task, creationKey);
    if (!inserted) {
      const existing =
        creationKey === undefined ? undefined : this.#store.findByCreationKey(creationKey);
      if (existing !== undefined) return existing;
      throw new Error("the task could not be recorded");
    }
    return this.#startPrimary(task, agent, project, attachments);
  }

  #recordTask(task: Task, creationKey?: string): { project: Project | null; inserted: boolean } {
    // A create names the project before a network call and the worktree, and `projects.remove` is
    // not on this queue: re-read it immediately before the insert, with no await between, so the
    // project-removal race is the contract's PROJECT_NOT_FOUND rather than a foreign-key error.
    const project = task.projectId === null ? null : this.#project(task.projectId);
    let inserted = true;
    if (creationKey === undefined) this.#store.insert(task);
    else inserted = this.#store.insertIfAbsent(task, creationKey);
    return { project, inserted };
  }

  async #startPrimary(
    task: Task,
    agent: TaskAgent | undefined,
    project: Project | null,
    attachments: { ownerId: string; ids: readonly string[] } | undefined,
  ): Promise<Task> {
    try {
      if (agent !== undefined) {
        const session = await this.#sessions.startPrimary(
          task.id,
          { ...agent, view: this.#viewFor(project, agent) },
          task.prompt,
          attachments,
        );
        this.#store.setPrimarySession(task.id, session.id);
      }
      this.#changes.notify();
      return this.get(task.id);
    } catch (error) {
      // The row is the user's once it exists, so a failure here keeps it; still announce it, or a
      // client would hold a task the feed never named.
      if (this.#store.get(task.id) !== undefined) this.#changes.notify();
      throw error;
    }
  }

  /**
   * The view a task's primary session opens in when the request names none: the project's
   * configured view. A `chat` view needs a driver in this build, so for any other agent it opens
   * in the terminal — the config file already warned when it named that agent itself.
   */
  #viewFor(project: Project | null, agent: TaskAgent): SessionView {
    if (agent.view !== undefined) return agent.view;
    // A local ACP agent has no terminal leg, so the configured default view cannot replace chat.
    if (agent.kind === "acp") return "chat";
    const configured = this.#settings.view(project);
    return configured === "chat" && !this.#sessions.hasChatDriver(agent.kind)
      ? "terminal"
      : configured;
  }

  /** `<worktree root>/<repo>/<slug>`, in a directory that does not exist yet. */
  #freeWorktreePath(project: Project, basename: string): string {
    const projectDir = join(this.#settings.worktreeRoot(project), directoryName(project.name));
    return join(
      projectDir,
      uniqueName(basename, (name) => existsSync(join(projectDir, name))),
    );
  }

  async #setState(id: string, state: Task["state"]): Promise<Task> {
    const task = this.get(id);
    if (task.state === state) return task;
    // Settling is a shelf state and nothing else: the task's sessions keep running, and un-settling
    // starts nothing. A start or prompt in a settled task makes it active on its own.
    this.#store.setState(id, state);
    // Settle wins over snooze: two hidden states would need a rule for which one the shelf shows.
    if (state === "settled") this.#store.clearSnooze(id);
    this.#changes.notify();
    return this.get(id);
  }

  async #remove(id: string, force: boolean, workspaceRevision: number): Promise<void> {
    const task = this.get(id);
    if (task.workspaceRevision !== workspaceRevision) throw new WorkspaceChangedError();
    const project = task.projectId === null ? null : this.#project(task.projectId);
    const worktreeOnDisk = task.ownsWorktree && (await workspaceExists(task.workspacePath));

    if (worktreeOnDisk && !force) {
      const files = await uncommittedPaths(task.workspacePath);
      if (files.length > 0) throw new WorktreeDirtyError(files);
    }
    // The directory is already gone, so pruning only touches git metadata and no live process is
    // in its way. It runs before the teardown: a prune that fails must refuse the removal without
    // having stopped the task's sessions or closed their terminals first.
    if (!worktreeOnDisk && task.ownsWorktree && project !== null) {
      await pruneWorktrees(project.path);
    }
    await this.#sessions.removeAllIn(new Set([id]));
    // The session terminals are gone; a loose terminal in the workspace is not a session and would
    // otherwise keep a deleted cwd. Sweep even when the directory is already gone: its process may
    // still hold it. A main-worktree task owns nothing, so the project's own terminals stay.
    if (task.ownsWorktree || task.projectId === null)
      await this.#sessions.closeTerminalsIn(task.workspacePath);
    if (worktreeOnDisk && project !== null) {
      await removeWorktree(project.path, task.workspacePath, force);
    }
    this.#store.delete(id);
    this.#changes.notify();
  }
}

/** Stable per staged file set, so a retried create reaches the task the first attempt recorded. */
function attachmentCreationKey(ids: readonly string[]): string {
  return `attachments:${[...ids].toSorted().join(",")}`;
}

/** Leaves the repository as it was before the attempt; a branch this attempt created goes too. */
async function undoWorktree(
  repo: string,
  path: string,
  plan: WorktreePlan,
  createdBranch: boolean,
): Promise<void> {
  await removeWorktree(repo, path, true).catch(() => undefined);
  await rm(path, { recursive: true, force: true });
  await pruneWorktrees(repo).catch(() => undefined);
  if (createdBranch) await deleteBranch(repo, plan.branch).catch(() => undefined);
}
