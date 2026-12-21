import { eventIterator } from "@orpc/contract";
import { z } from "zod";
import { authenticated, PrincipalInfo } from "./auth.ts";
import {
  ChatAnswer,
  ChatAttachmentRef,
  ChatDriverCapabilities,
  ChatItemId,
  ChatModelRef,
  ChatModelSelection,
  ChatPendingFirstTurn,
  ChatQueuedMessage,
  ChatQueueStatus,
  ChatRememberedChoice,
  ChatRequestStatus,
  ChatSequencedItem,
  ChatStreamMessage,
  ChatSubagentDescriptor,
  ChatSwitchTarget,
  ChatVariantChoice,
} from "./chat.ts";
import { ReviewCommentsList } from "./composer-context.ts";
import { AcpAgentId, AgentKind, EnvEntry, configContract } from "./config.ts";
import { Label } from "./label.ts";
import { CommandsCatalog, CommandsCatalogInput, modelsContract } from "./models.ts";
import { secretsContract } from "./secrets.ts";

/** Control channel, served at `RPC_PATH` over WebSocket with oRPC. Terminal bytes go elsewhere. */
export const RPC_PATH = "/rpc";

/** Authenticated attachment upload (`POST`) and download (`GET /:id`) on the client HTTP listener. */
export const CHAT_ATTACHMENTS_PATH = "/chat/attachments";

export function chatAttachmentDownloadPath(attachmentId: string): string {
  return `${CHAT_ATTACHMENTS_PATH}/${encodeURIComponent(attachmentId)}`;
}

export const TerminalId = z.string().min(1);

export const TerminalSize = z.object({
  cols: z.number().int().min(1).max(1000),
  rows: z.number().int().min(1).max(1000),
});
export type TerminalSize = z.infer<typeof TerminalSize>;

export const TerminalExit = z.object({
  exitCode: z.number().int(),
  signal: z.number().int().optional(),
});
export type TerminalExit = z.infer<typeof TerminalExit>;

export const ProjectId = z.string().min(1);
export const TaskId = z.string().min(1);

export const SessionId = z.string().min(1);
export type SessionId = z.infer<typeof SessionId>;

export const TerminalInfo = z.object({
  id: TerminalId,
  /** The task the terminal works in; `null` for a standalone terminal outside any task. */
  taskId: TaskId.nullable(),
  /** Executable and arguments the PTY runs. */
  command: z.string(),
  args: z.array(z.string()),
  cwd: z.string(),
  size: TerminalSize,
  /** Set once the process exits. Task terminals are cleaned up automatically on exit. */
  exit: TerminalExit.nullable(),
  /**
   * The user's name for the terminal, shown instead of the one derived from the command;
   * `null` means none. Kept for as long as the terminal lives: terminals do not survive a
   * server restart.
   */
  label: Label.nullable(),
});
export type TerminalInfo = z.infer<typeof TerminalInfo>;

/** Creates an in-memory PTY, either owned by a task or standalone outside any task. */
export const CreateTerminalInput = z.object({
  /** When set, associates the terminal with this task and defaults `cwd` to its workspace. */
  taskId: TaskId.optional(),
  /** Defaults to the user's login shell (`$SHELL`). */
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  /** Defaults to the task's workspace when `taskId` is set, else the user's home directory. */
  cwd: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  size: TerminalSize,
});
export type CreateTerminalInput = z.infer<typeof CreateTerminalInput>;

/** A git repository the user works in. */
export const Project = z.object({
  id: ProjectId,
  /** Directory name of the repository, unless renamed later. */
  name: z.string(),
  /** Absolute path of the main working tree. */
  path: z.string(),
  /** Branch new tasks start from unless told otherwise: `origin/HEAD`'s branch, else the current branch. */
  defaultBaseBranch: z.string(),
  /**
   * Epoch milliseconds of the pin, or `null` when unpinned. The pin is a project field: it goes
   * with the project and is never kept anywhere a removed project leaves behind.
   */
  pinnedAt: z.number().int().nullable(),
});
export type Project = z.infer<typeof Project>;

/**
 * What a new worktree may start from, and what the project's main tree has checked out. Local
 * and remote-tracking refs are separate because `main` and `origin/main` are different starting
 * points; the checkout is a read of the main worktree, not the base stored when it was added.
 */
export const ProjectBaseRefs = z.object({
  /** `main`, `feature/x`; a branch another worktree holds is still a valid base. */
  local: z.array(z.string()),
  /** `origin/main`; the symbolic `origin/HEAD` is left out. */
  remote: z.array(z.string()),
  /** The main worktree's checked-out branch, or `null` when HEAD is detached. */
  currentBranch: z.string().nullable(),
});
export type ProjectBaseRefs = z.infer<typeof ProjectBaseRefs>;

/** Where a task's issue came from. */
export const IssueProvider = z.enum(["github", "gitlab"]);
export type IssueProvider = z.infer<typeof IssueProvider>;

/**
 * A snapshot of the GitHub or GitLab issue a task was imported from. The local task title may
 * change; this record keeps the issue's title, text and URL as they were fetched.
 */
export const TaskSource = z.object({
  provider: IssueProvider,
  /** Host the issue lives on, including its port when the URL had one. */
  host: z.string().min(1).max(300),
  /** `OWNER/REPO` for GitHub, `GROUP/PROJECT` (nested groups included) for GitLab. */
  repository: z.string().min(1).max(512),
  number: z.number().int().positive(),
  /** The canonical issue URL; the only URL the server hands to a CLI. */
  url: z.string().min(1).max(2048),
  /** The issue's title as fetched, which is the default task title. */
  title: z.string().min(1).max(1024),
  /** The issue's text as fetched. Task context, never a shell argument. */
  body: z.string().max(1024 * 1024),
  /** Epoch milliseconds of the read-only fetch. */
  fetchedAt: z.number().int(),
});
export type TaskSource = z.infer<typeof TaskSource>;

/**
 * Where a task's current title came from: the prompt-derived seed, a generated name (the naming
 * request or a server-allocated readable base), or the user. Kept so generation never overwrites
 * a title the user chose.
 */
export const TaskTitleSource = z.enum(["seed", "generated", "user"]);
export type TaskTitleSource = z.infer<typeof TaskTitleSource>;

/**
 * A unit of work. Its workspace is a project checkout, a linked worktree, or a scratch directory.
 */
const WorkspaceRevision = z.number().int().nonnegative();

export const Task = z.object({
  id: TaskId,
  projectId: ProjectId.nullable(),
  title: z.string().min(1),
  /** What the title came from; a rename always makes it `user`. */
  titleSource: TaskTitleSource,
  /** Set when the task was created from an issue URL; absent for tasks made by hand. */
  source: TaskSource.optional(),
  /**
   * What the task's primary agent was started with, and what its first launch passes to the agent
   * (`promptArgs`); `null` for a task made without one. Kept so a restart that has no conversation
   * to resume can hand it over again.
   */
  prompt: z.string().nullable(),
  /**
   * The primary agent session started with the task; `null` until a task has one, and again when
   * that session is removed.
   */
  primarySessionId: SessionId.nullable(),
  /** Branch checked out in the workspace; for a task in the main working tree, whatever is checked out there at creation. */
  branch: z.string().nullable(),
  /** Absolute path for task-level changes and new sessions. */
  workspacePath: z.string(),
  /** Changes whenever the task binds another checkout, including a return to a previous one. */
  workspaceRevision: WorkspaceRevision,
  /** True when the workspace is a worktree this task created and owns. */
  ownsWorktree: z.boolean(),
  /**
   * Set by the user. `settled`: the work is done and the task sits on the shelf; it keeps its
   * worktree, branch and running sessions, because the shelf is organizational only. New work in
   * a settled task makes it active.
   */
  state: z.enum(["active", "settled"]),
  /**
   * Epoch milliseconds when the user last looked at this task's agent updates, `null` until then.
   * The server owns it so every client agrees on which completions are unseen: a `done` status
   * newer than this is completed and unseen (`tasks.markSeen`).
   */
  seenAt: z.number().nullable(),
  /**
   * Epoch milliseconds the task returns to the active list at, `null` when it is not snoozed. A
   * snooze keeps `state` as it was: the task keeps its worktree, branch and running sessions and
   * returns on its own, earlier if it needs the user. Settling clears it.
   */
  snoozedUntil: z.number().nullable(),
  /**
   * Epoch milliseconds the user set the snooze, `null` when there is none. A wake reads it: a
   * failure, a permission or sign-in request, or a question newer than this ends the snooze early.
   */
  snoozedAt: z.number().nullable(),
  /** Epoch milliseconds. */
  createdAt: z.number(),
});
export type Task = z.infer<typeof Task>;

/**
 * How a changed file differs from the task's base: modified, added, deleted or renamed. A copy and
 * a type change are reported as an addition and a modification; the summary row has one letter per
 * file.
 */
export const ChangeStatus = z.enum(["M", "A", "D", "R"]);
export type ChangeStatus = z.infer<typeof ChangeStatus>;

/** One file a task changed, as `changes.files` lists it. */
export const ChangeFile = z.object({
  /** The path after the change: what `changes.diff` addresses. */
  path: z.string().min(1),
  /** The path before a rename; `null` for every other status. */
  oldPath: z.string().nullable(),
  status: ChangeStatus,
  additions: z.number().int().min(0),
  deletions: z.number().int().min(0),
  /** Git saw no text, or the worktree file holds a NUL byte in its first 8 kB. */
  binary: z.boolean(),
  /**
   * `additions` and `deletions` are a lower bound: an untracked file is counted from the first
   * 8 MiB of its bytes, and a file the server could not read is counted as zero. The header and the
   * sidebar mark a partial total instead of presenting it as final.
   */
  partial: z.boolean(),
  /**
   * Why this entry has no content to count or diff — unreadable, not a regular file — or `null`.
   * The entry is kept (rather than dropped) so the tab never shows a changed file as a clean tree.
   */
  note: z.string().nullable(),
});
export type ChangeFile = z.infer<typeof ChangeFile>;

/** A user-supplied Git ref (branch, tag, or commit) for custom diff comparisons. */
const ChangesRef = z.string().trim().min(1).max(512);

/**
 * Custom comparison target for `changes.files` and `changes.diff`.
 * Omitting it preserves the default task comparison (worktree merge-base vs default base, or HEAD).
 */
export const ChangesCompare = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("uncommitted") }),
  z.object({ kind: z.literal("branch"), baseRef: ChangesRef.optional() }),
  z.object({ kind: z.literal("refs"), baseRef: ChangesRef, headRef: ChangesRef }),
]);
export type ChangesCompare = z.infer<typeof ChangesCompare>;

export const ChangesFilesInput = z.object({
  id: TaskId,
  compare: ChangesCompare.optional(),
});
export type ChangesFilesInput = z.infer<typeof ChangesFilesInput>;

export const ChangesDiffInput = z.object({
  taskId: TaskId,
  workspaceRevision: WorkspaceRevision,
  path: z.string().min(1),
  compare: ChangesCompare.optional(),
});
export type ChangesDiffInput = z.infer<typeof ChangesDiffInput>;

export const ChangesRefsInput = z.object({
  taskId: TaskId,
  workspaceRevision: WorkspaceRevision,
});
export type ChangesRefsInput = z.infer<typeof ChangesRefsInput>;

/** Refs available in a task's Git repository for the diff comparison picker. */
export const ChangesRefsOutput = z.object({
  /** Branch checked out in the task's workspace, or `null` when HEAD is detached or unborn. */
  currentBranch: z.string().nullable(),
  /** Project's configured default base branch, or `null` when unavailable. */
  defaultBase: z.string().nullable(),
  /** Local branch names (`main`, `feature/x`). */
  local: z.array(z.string()),
  /** Remote-tracking branch names (`origin/main`), excluding symbolic `.../HEAD`. */
  remote: z.array(z.string()),
});
export type ChangesRefsOutput = z.infer<typeof ChangesRefsOutput>;

/** What a task's changes are compared with. The server computes it on every read; nothing stores it. */
export const ChangesBase = z.object({
  /** The commit compared against; `null` when the repository has no commit yet. */
  commit: z.string().nullable(),
  /** What the commit is, for the summary row: the base branch's name, or `HEAD`. */
  label: z.string().min(1),
  /**
   * Why the base is not the merge base, for the summary row, or `null` when it is. A worktree whose
   * base branch is gone, or has no merge base with `HEAD`, falls back to `HEAD` and says so here
   * instead of failing.
   */
  fallback: z.string().nullable(),
});
export type ChangesBase = z.infer<typeof ChangesBase>;

/** The read model of one task's changes: the computed base and the changed files under it. */
export const TaskChanges = z.object({
  taskId: TaskId,
  workspaceRevision: WorkspaceRevision,
  base: ChangesBase,
  /** Changed files sorted by path, at most the server's cap; a clean task lists none. */
  files: z.array(ChangeFile),
  additions: z.number().int().min(0),
  deletions: z.number().int().min(0),
  /** The task changed more files than the server lists; `additions` and `deletions` cover the listed ones. */
  truncated: z.boolean(),
  /**
   * Why the workspace could not be read (a worktree deleted behind Corral's back), or `null`.
   * One task failing must not end the watch for every other task.
   */
  error: z.string().nullable(),
});
export type TaskChanges = z.infer<typeof TaskChanges>;

/** One file's unified diff, as `changes.diff` returns it. */
export const ChangeDiff = z.object({
  path: z.string().min(1),
  /** The unified diff; `null` for a binary file and for one whose diff could not be read. */
  text: z.string().nullable(),
  binary: z.boolean(),
  /** The file's size in bytes when known: what the binary row shows instead of a diff. */
  size: z.number().int().min(0).nullable(),
  /** The diff was longer than the server's cap and is cut at a line boundary. */
  truncated: z.boolean(),
  /** Why there is no text to show (unreadable, not a regular file), or `null`. */
  note: z.string().nullable(),
});
export type ChangeDiff = z.infer<typeof ChangeDiff>;

/**
 * A git remote a write targets: its name for git's own argv, and the **push** URL
 * (`git remote get-url --push`, so `remote.<name>.pushurl` wins over the fetch URL and an
 * `insteadOf` rewrite is expanded) — the address a push really reaches, exactly as the user was
 * shown it. Every remote write carries the pair back, and the server re-reads both before git runs
 * and refuses a URL that is no longer the confirmed one (`CHANGES_REMOTE_MISMATCH`): an edited
 * `.git/config` can change a remote between the confirmation and the write.
 */
export const ChangesRemote = z.object({
  name: z.string().min(1).max(200),
  /** The push URL, as `changes.finish` reported it. */
  url: z.string().min(1).max(2048),
});
export type ChangesRemote = z.infer<typeof ChangesRemote>;

/**
 * The finish panel's read model: what the commit, push and pull-request
 * controls need to name in their confirmations. Read on mount and after every write; nothing here
 * writes to the repository or a remote.
 */
export const ChangesFinish = z.object({
  taskId: TaskId,
  workspaceRevision: WorkspaceRevision,
  /** The branch checked out in the task's workspace; `null` when HEAD is detached. */
  branch: z.string().nullable(),
  /** The branch a pull request would target: the project's default base branch. */
  base: z.string().nullable(),
  /**
   * The remote a push would use: the checked-out branch's configured remote, else `origin`, else
   * the only remote; `null` when none of those exists and the push is refused instead.
   */
  remote: ChangesRemote.nullable(),
  /** Every configured remote, so a confirmation can name one and a missing remote is visible. */
  remotes: z.array(ChangesRemote),
  /** Paths with staged changes, sorted; empty when nothing is in the index. */
  staged: z.array(z.string()),
});
export type ChangesFinish = z.infer<typeof ChangesFinish>;

/**
 * A linked pull request's state. `unknown` is a state of its own: a read that fails (offline, a
 * logged-out CLI, an answer Corral cannot read) never reports `closed`, and `stateReason` says why.
 */
export const PullRequestState = z.enum(["open", "draft", "merged", "closed", "unknown"]);
export type PullRequestState = z.infer<typeof PullRequestState>;

/** The check summary a task's badge and the Changes tab show; absent when the provider reports none. */
export const PullRequestChecks = z.object({
  total: z.number().int().min(0),
  passing: z.number().int().min(0),
  failing: z.number().int().min(0),
  pending: z.number().int().min(0),
  skipped: z.number().int().min(0),
});
export type PullRequestChecks = z.infer<typeof PullRequestChecks>;

/**
 * The pull or merge request opened from a task's branch: created by `changes.createPullRequest` and
 * kept on the task in its own table. The row outlives a state that cannot be read, so the link
 * stays and only `state`/`stateReason` change.
 */
export const PullRequest = z.object({
  taskId: TaskId,
  provider: IssueProvider,
  /** Host the request lives on, as the CLI reported it. */
  host: z.string().min(1).max(300),
  /**
   * The repository the request was opened on as one value with its host — `forge.example/acme/app`
   * (nested GitLab paths included) — when the task's remote named one. Kept on the row so a refresh
   * asks the CLI for that repository (`--repo`) instead of whichever one it happens to resolve, and
   * so a forge that redirects the request's own host cannot move the read. Optional: a daemon
   * already on version 10 answers without it, and a task whose remote is a local path has none.
   */
  repository: z.string().max(560).nullable().optional(),
  number: z.number().int().positive(),
  url: z.string().min(1).max(2048),
  title: z.string().max(1024),
  /** Branch the request was opened from; `null` for a snapshot stored before a refresh had one. */
  branch: z.string().nullable(),
  /** Branch it targets. */
  base: z.string().nullable(),
  state: PullRequestState,
  /** Why `state` is `unknown`; `null` for every other state. */
  stateReason: z.string().nullable(),
  checks: PullRequestChecks.nullable(),
  /** Epoch milliseconds of the last read through the CLI; `null` until the first refresh. */
  fetchedAt: z.number().int().nullable(),
});
export type PullRequest = z.infer<typeof PullRequest>;

/** The most a commit message may hold, in characters; git has no limit, the UI does. */
export const MAX_COMMIT_MESSAGE = 8192;

/** A pull request's title, one line like the task title it defaults to. */
export const MAX_PULL_REQUEST_TITLE = 256;

/**
 * A level or variant explicitly chosen before a chat starts. A level applies to pi and Claude; a
 * variant applies to OpenCode, whose named variants are not thinking levels.
 */
export const ChatLaunchThinking = z.object({
  model: ChatModelRef,
  level: z.string().min(1).max(128).optional(),
  variant: ChatVariantChoice.optional(),
  /** The chosen value came from shared memory; it is not a new explicit choice. */
  remembered: z.boolean().optional(),
});
export type ChatLaunchThinking = z.infer<typeof ChatLaunchThinking>;

/**
 * An agent the task's primary session starts. The shape `sessions.start` takes, without a shell: a
 * task never starts one on its own, and its agent always opens as chat.
 */
export const TaskAgent = z.object({
  kind: AgentKind,
  profileId: z.string().min(1).optional(),
  /** Which `acpAgents.<id>` to launch; required when `kind` is `acp`, refused for every other. */
  acpAgentId: AcpAgentId.optional(),
  expectedProfileRevision: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  expectedModel: ChatModelRef.optional(),
  thinking: ChatLaunchThinking.optional(),
});
export type TaskAgent = z.infer<typeof TaskAgent>;

/**
 * The most a prompt may hold, in UTF-8 bytes. It reaches the agent as one argv word, which Linux
 * caps at 128 KiB (`MAX_ARG_STRLEN`), and the adapter puts a space or a flag around it
 * (`promptArgs`), so half the limit leaves room. Bytes, not characters: an astral character costs
 * four, so a character count would let a prompt through that no launch can carry.
 */
export const MAX_TASK_PROMPT = 64 * 1024;

const UTF8 = new TextEncoder();

/** How many bytes `text` takes as UTF-8, the unit an argv limit is counted in. */
function utf8Length(text: string): number {
  return UTF8.encode(text).length;
}

/** A prompt short enough to reach an agent as one argument. Trimmed first, so padding costs nothing. */
const TaskPrompt = z
  .string()
  .trim()
  .refine((text) => utf8Length(text) <= MAX_TASK_PROMPT, {
    message: `a task prompt may hold at most ${MAX_TASK_PROMPT} bytes of UTF-8`,
  });

export const CreateTaskInput = z
  .strictObject({
    projectId: ProjectId.nullable(),
    /**
     * Defaults to `source.title`, then to the prompt's seed title (its first line, shortened), then
     * to the first attachment's basename. A prompt-free explicit terminal create without one gets
     * a server-allocated readable name. An explicit title always wins and is the user's.
     */
    title: z.string().trim().min(1).optional(),
    source: TaskSource.optional(),
    /** What the primary agent starts working on. Trimmed; blank is the same as absent. */
    prompt: TaskPrompt.optional(),
    /** Starts this agent as the task's primary session, with `prompt`; absent starts no session. */
    agent: TaskAgent.optional(),
    /**
     * Staged uploads that become the primary chat session's first turn. They are claimed by the
     * new session before dispatch; bytes stay on disk and outside this payload.
     */
    attachmentIds: z.array(z.string().min(1)).min(1).max(20).optional(),
    workspace: z.discriminatedUnion("type", [
      /**
       * New branch (named from `branch`, else the worktree directory, else the title) off
       * `baseBranch` (default: the project's), in a new worktree.
       */
      z.object({
        type: z.literal("new-branch"),
        branch: z.string().min(1).optional(),
        baseBranch: z.string().min(1).optional(),
        /** A basename under the configured worktree root; it never changes the branch's name. */
        directory: z.string().trim().min(1).optional(),
      }),
      /** An existing local or remote-tracking branch, checked out in a new worktree. */
      z.object({
        type: z.literal("existing-branch"),
        branch: z.string().min(1),
        /** A basename under the configured worktree root; the existing branch keeps its name. */
        directory: z.string().trim().min(1).optional(),
      }),
      /** No worktree: the task works in the project's main working tree. */
      z.object({ type: z.literal("main-worktree") }),
      z.strictObject({ type: z.literal("scratch") }),
    ]),
  })
  .refine((input) => (input.projectId === null) === (input.workspace.type === "scratch"), {
    message: "scratch requires no project; project workspaces require a project",
    path: ["workspace"],
  })
  .refine(
    (input) =>
      input.attachmentIds === undefined ||
      new Set(input.attachmentIds).size === input.attachmentIds.length,
    { message: "attachment ids must be unique", path: ["attachmentIds"] },
  )
  .refine(
    (input) =>
      input.title !== undefined ||
      input.source !== undefined ||
      (input.prompt !== undefined && input.prompt !== "") ||
      input.attachmentIds !== undefined,
    {
      message:
        "a title is required unless the task comes from an issue source, a prompt or attachments",
      path: ["title"],
    },
  )
  .refine((input) => input.attachmentIds === undefined || input.agent !== undefined, {
    message: "attachments need a primary agent to receive them",
    path: ["attachmentIds"],
  });
export type CreateTaskInput = z.infer<typeof CreateTaskInput>;

/** A URL the server may resolve through its own `gh` or `glab` login for an existing project. */
export const ResolveIssueInput = z.object({
  projectId: ProjectId,
  url: z.string().trim().min(1).max(2048),
  /** Required when the URL's host is neither github.com, gitlab.com nor a ghe.com host. */
  provider: IssueProvider.optional(),
});
export type ResolveIssueInput = z.infer<typeof ResolveIssueInput>;

/**
 * One native agent store and profile whose conversations may be imported. A built-in source names
 * an optional profile; the server resolves the profile's executable and environment. A local ACP
 * entry is its own launch choice and names no profile.
 */
export const ImportSource = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("claude"), profileId: z.string().min(1).optional() }),
  z.strictObject({ kind: z.literal("opencode"), profileId: z.string().min(1).optional() }),
  z.strictObject({ kind: z.literal("pi"), profileId: z.string().min(1).optional() }),
  z.strictObject({ kind: z.literal("antigravity"), profileId: z.string().min(1).optional() }),
  z.strictObject({ kind: z.literal("acp"), acpAgentId: AcpAgentId }),
]);
export type ImportSource = z.infer<typeof ImportSource>;

/** Whether one discovered conversation can become a task, without opening it. */
export const ImportAvailability = z.discriminatedUnion("status", [
  z.object({ status: z.literal("available") }),
  z.object({ status: z.literal("existing"), taskId: TaskId, taskTitle: z.string() }),
  z.object({ status: z.literal("worktree-in-use"), taskId: TaskId, taskTitle: z.string() }),
  z.object({ status: z.literal("busy") }),
]);
export type ImportAvailability = z.infer<typeof ImportAvailability>;

/** One metadata-only row of `sessions.importCandidates`. */
export const ImportCandidate = z.object({
  /** Opaque, server-issued; re-resolved and validated again at import time. */
  candidateKey: z.string().min(1),
  agentSessionId: z.string().min(1),
  title: z.string(),
  /** The original working directory; the task keeps the checkout root and resumes here. */
  launchCwd: z.string(),
  /** The Git checkout root the task binds. */
  workspacePath: z.string(),
  branch: z.string().nullable(),
  /** Epoch milliseconds, or `null` for a store that carries no usable time. */
  updatedAt: z.number().int().nullable(),
  availability: ImportAvailability,
});
export type ImportCandidate = z.infer<typeof ImportCandidate>;

export const ImportCandidatesInput = z.object({
  projectId: ProjectId,
  source: ImportSource,
  /** Opaque; belongs to one project and source. */
  cursor: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(200).optional(),
  /** Metadata search (title, branch, path or native id); never transcript bodies. */
  query: z.string().trim().max(200).optional(),
});
export type ImportCandidatesInput = z.infer<typeof ImportCandidatesInput>;

export const ImportCandidatesOutput = z.object({
  candidates: z.array(ImportCandidate),
  nextCursor: z.string().nullable(),
  /** The source returned only a bounded window and earlier conversations are not listed. */
  truncated: z.boolean(),
});
export type ImportCandidatesOutput = z.infer<typeof ImportCandidatesOutput>;

/** One import request; the candidate key carries the conversation and launch facts. */
export const ImportSessionInput = z.object({
  projectId: ProjectId,
  source: ImportSource,
  candidateKey: z.string().min(1),
});
export type ImportSessionInput = z.infer<typeof ImportSessionInput>;

export { AgentKind } from "./config.ts";
export const SessionKind = AgentKind;
export type SessionKind = z.infer<typeof SessionKind>;

export const AgentState = z.enum(["working", "blocked", "done", "error", "idle"]);
export type AgentState = z.infer<typeof AgentState>;

/**
 * What an agent last reported about itself (OSC 7501, or a plugin for agents without it).
 * `kind` says what a `blocked` agent waits for.
 */
export const AgentStatus = z.object({
  state: AgentState,
  kind: z.enum(["permission", "question", "auth"]).optional(),
  /** Short text from the agent: task summary, the approval it asks for, an error. */
  message: z.string().optional(),
  /** Epoch milliseconds of the report. */
  updatedAt: z.number(),
});
export type AgentStatus = z.infer<typeof AgentStatus>;

/**
 * The nonsecret launch choices a session was started with. Persisted and never re-read from the
 * settings file, so editing or deleting a profile does not change an existing conversation.
 * Environment entries are names only; their values are resolved from the server environment or
 * the secret store again on every launch. The resolved executable/argv live in a private
 * server-side launch spec and never appear here.
 */
export const LaunchSnapshot = z.object({
  kind: AgentKind,
  /** The profile selected at start, with the revision it had then. `null` for a bare model choice. */
  profile: z.object({ id: z.string(), name: z.string(), revision: z.string() }).nullable(),
  /** The configured `acpAgents` entry this launch runs; `null` for every built-in kind. */
  acpAgentId: AcpAgentId.nullable().optional(),
  model: z.string().nullable(),
  provider: z.string().nullable(),
  expectedModel: ChatModelRef.optional(),
  env: z.array(EnvEntry),
});
export type LaunchSnapshot = z.infer<typeof LaunchSnapshot>;

/**
 * A task's structured chat agent session. Persisted across server restarts: every session that
 * was running is resumed by `agentSessionId`. Plain terminals are separate in-memory `Terminal`
 * entities, not sessions.
 */
export const Session = z.object({
  activeSubagentCount: z.number().int().nonnegative().optional(),
  id: SessionId,
  taskId: TaskId,
  /** Absolute working directory this session started in and resumes in. */
  launchCwd: z.string(),
  kind: SessionKind,
  /** The agent's own session id, used to resume it. */
  agentSessionId: z.string().nullable(),
  /**
   * `running`: its chat driver is active. `stopped`: not running and can be started again
   * (resuming the conversation). `unresumable`: an agent whose id was never learned, so starting
   * it again would open a new conversation.
   */
  state: z.enum(["running", "stopped", "unresumable"]),
  /**
   * The agent's last reported status; `null` until reported. Cleared when the process exits,
   * except `done` and `error`, which outlive it. Not persisted across a server restart.
   */
  status: AgentStatus.nullable(),
  /**
   * The user's name for the session, shown instead of the natural label (its kind); `null`
   * means none. Persisted, so it survives stop, restart, settling and a server restart.
   */
  label: Label.nullable(),
  /** Epoch milliseconds. */
  createdAt: z.number(),
  /**
   * The launch choices this session was started with; `null` for a session with neither a
   * profile nor a model choice (the unchanged default launch).
   */
  launch: LaunchSnapshot.nullable(),
  /**
   * The configured `acpAgents.<id>` this session runs, so a label, a resume and a switch target
   * name the same executable; `null` for every built-in agent kind.
   */
  acpAgentId: AcpAgentId.nullable().optional(),
  /**
   * Why the last start or restore could not launch the session, safe to show and never holding
   * a resolved environment value. `null` when nothing failed. Not persisted.
   */
  launchError: z.string().nullable(),
  /**
   * The first turn a structured-chat launch definitely did not dispatch, kept for an explicit
   * retry. `null` or absent when no launch failed before dispatch; an ambiguous failure after
   * dispatch never carries one.
   */
  pendingFirstTurn: ChatPendingFirstTurn.nullable().optional(),
});
export type Session = z.infer<typeof Session>;

export const ImportSessionOutput = z.object({
  status: z.enum(["created", "existing"]),
  task: Task,
  session: Session,
});
export type ImportSessionOutput = z.infer<typeof ImportSessionOutput>;

/** How `chat.send` treats a message. */
export const ChatSendMode = z.enum(["prompt", "steer", "follow-up"]);
export type ChatSendMode = z.infer<typeof ChatSendMode>;

/** What `chat.watch` takes: the session, and the last sequence/epoch the client applied when resuming. */
export const ChatWatchInput = z.object({
  sessionId: SessionId,
  /**
   * The child conversation to follow instead of the session's main timeline. The child keeps its
   * own `epoch`/sequence; a stopped session still uses `chat.history` for it.
   */
  subagentId: z.string().min(1).optional(),
  /**
   * The last sequence the client applied. The server replays the events after it, or starts with a
   * fresh tail snapshot when it no longer has them; omit it to ask for a snapshot outright.
   */
  after: z.number().int().nonnegative().optional(),
  /** The scope epoch the client's `after` cursor belongs to; a mismatch forces a fresh snapshot. */
  epoch: z.string().min(1).optional(),
});
export type ChatWatchInput = z.infer<typeof ChatWatchInput>;

/** What `chat.subagents` takes: the session whose child conversations are listed. */
export const ChatSubagentsInput = z.object({
  sessionId: SessionId,
});
export type ChatSubagentsInput = z.infer<typeof ChatSubagentsInput>;

/** Every child conversation of a session, read from `chat_scopes` without a driver launch. */
export const ChatSubagentsOutput = z.object({
  subagents: z.array(ChatSubagentDescriptor),
});
export type ChatSubagentsOutput = z.infer<typeof ChatSubagentsOutput>;

/** Default and maximum page sizes for `chat.history`. */
export const CHAT_HISTORY_DEFAULT_LIMIT = 50;
export const CHAT_HISTORY_MAX_LIMIT = 100;

/** What `chat.history` takes: a session, optional subagent scope, and backward cursor. */
export const ChatHistoryInput = z.object({
  sessionId: SessionId,
  subagentId: z.string().min(1).optional(),
  beforeSeq: z.number().int().positive().optional(),
  limit: z.number().int().positive().max(CHAT_HISTORY_MAX_LIMIT).optional(),
});
export type ChatHistoryInput = z.infer<typeof ChatHistoryInput>;

/** One chronological page of active items returned by `chat.history`. */
export const ChatHistoryOutput = z.object({
  epoch: z.string().min(1),
  items: z.array(ChatSequencedItem),
  hasOlder: z.boolean(),
  oldestSeq: z.number().int().positive().nullable(),
  newestSeq: z.number().int().positive().nullable(),
  /**
   * The root session's stored next-turn choice, read without a live frontend. Absent on child
   * conversation pages, which have no session-level choice.
   */
  selection: ChatModelSelection.nullable().optional(),
});
export type ChatHistoryOutput = z.infer<typeof ChatHistoryOutput>;

/** Default and maximum page sizes for `chat.search`. */
export const CHAT_SEARCH_DEFAULT_LIMIT = 30;
export const CHAT_SEARCH_MAX_LIMIT = 100;

/**
 * Full-text search over active chat items. `projectId` and `taskId` narrow the same index; a query
 * that names only punctuation matches nothing rather than being refused.
 */
export const ChatSearchInput = z.object({
  query: z.string().trim().min(1),
  projectId: ProjectId.optional(),
  taskId: TaskId.optional(),
  limit: z.number().int().positive().max(CHAT_SEARCH_MAX_LIMIT).optional(),
});
export type ChatSearchInput = z.infer<typeof ChatSearchInput>;

/** One matching active row; `snippet` is the matched text around the search terms. */
export const ChatSearchResult = z.object({
  taskId: TaskId,
  sessionId: SessionId,
  subagentId: z.string().min(1).nullable(),
  seq: z.number().int().positive(),
  itemId: ChatItemId,
  snippet: z.string(),
  updatedAt: z.number().int().nonnegative(),
});
export type ChatSearchResult = z.infer<typeof ChatSearchResult>;

export const ChatSearchOutput = z.object({ results: z.array(ChatSearchResult) });
export type ChatSearchOutput = z.infer<typeof ChatSearchOutput>;

/**
 * Forks a conversation up to and including `itemId` into a new task on the same workspace.
 * `epoch` is the source scope generation the client saw; a moved scope is refused as stale rather
 * than copying rows the user did not see. `target` runs the fork on another provider while keeping
 * the copied history as its first handoff.
 */
export const ChatForkInput = z.object({
  sessionId: SessionId,
  itemId: ChatItemId,
  epoch: z.string().min(1),
  target: ChatSwitchTarget.optional(),
  title: z.string().trim().min(1).optional(),
});
export type ChatForkInput = z.infer<typeof ChatForkInput>;

export const ChatForkOutput = z.object({ task: Task, session: Session });
export type ChatForkOutput = z.infer<typeof ChatForkOutput>;

/**
 * Rewinds to just before the selected user message in the generation the client saw.
 * A working turn is refused rather than aborted.
 */
export const ChatRewindInput = z.object({
  sessionId: SessionId,
  itemId: ChatItemId,
  epoch: z.string().min(1),
});
export type ChatRewindInput = z.infer<typeof ChatRewindInput>;

export const ChatRewindOutput = z.object({
  /** The new scope generation the client must watch. */
  epoch: z.string().min(1),
  keepUpToSeq: z.number().int().nonnegative(),
  restored: z.object({
    text: z.string(),
    attachments: z.array(ChatAttachmentRef),
    reviewComments: ReviewCommentsList.optional(),
  }),
  retiredCount: z.number().int().nonnegative(),
});
export type ChatRewindOutput = z.infer<typeof ChatRewindOutput>;

export const ChatSendInput = z.object({
  sessionId: SessionId,
  /** Target Corral-managed subagent scope; omitted targets the session's main timeline. */
  subagentId: z.string().min(1).optional(),
  /** Text may be empty when `attachmentIds` carries files. */
  text: z.string().trim(),
  /** `prompt` starts a turn, `steer` joins the running one, `follow-up` queues a later turn. */
  mode: ChatSendMode,
  /** Already-uploaded attachment ids owned by this session. */
  attachmentIds: z.array(z.string().min(1)).max(20).optional(),
  /** Structured review comments referenced by or attached to this message. */
  reviewComments: ReviewCommentsList.optional(),
});
export type ChatSendInput = z.infer<typeof ChatSendInput>;

export const ChatSwitchProviderInput = z.object({
  sessionId: SessionId,
  target: ChatSwitchTarget,
  /** Text may be empty when `attachmentIds` carries files. */
  text: z.string().trim(),
  mode: ChatSendMode.optional(),
  /** Already-uploaded attachment ids owned by this session. */
  attachmentIds: z.array(z.string().min(1)).max(20).optional(),
  /** Structured review comments referenced by or attached to this message. */
  reviewComments: ReviewCommentsList.optional(),
});
export type ChatSwitchProviderInput = z.infer<typeof ChatSwitchProviderInput>;

export const ChatRetrySwitchInput = z.object({
  sessionId: SessionId,
});
export type ChatRetrySwitchInput = z.infer<typeof ChatRetrySwitchInput>;

/** Retries a failed first turn once; `target` edits or switches the launch before resending. */
export const ChatRetryFirstTurnInput = z.object({
  sessionId: SessionId,
  target: ChatSwitchTarget.optional(),
});
export type ChatRetryFirstTurnInput = z.infer<typeof ChatRetryFirstTurnInput>;

/** Stages a target for the next message (`null` clears it); it never switches on its own. */
export const ChatStageSwitchInput = z.object({
  sessionId: SessionId,
  target: ChatSwitchTarget.nullable(),
});
export type ChatStageSwitchInput = z.infer<typeof ChatStageSwitchInput>;

export const ChatCancelQueuedInput = z.object({
  sessionId: SessionId,
  /** The `id` of a queued entry in the session's `queue`. */
  id: ChatItemId,
});
export type ChatCancelQueuedInput = z.infer<typeof ChatCancelQueuedInput>;

/** Explicitly retries one undelivered provider-switch row with its captured text, files and target. */
export const ChatRetryQueuedSwitchInput = z.object({
  sessionId: SessionId,
  id: ChatItemId,
});
export type ChatRetryQueuedSwitchInput = z.infer<typeof ChatRetryQueuedSwitchInput>;

/** The cancelled entry's text and attachments, or `null` when it had already left the queue. */
export const ChatCancelQueuedOutput = z.object({
  text: z.string().nullable(),
  attachments: z.array(ChatAttachmentRef).optional(),
  reviewComments: ReviewCommentsList.optional(),
  status: z.enum(["canceled", "not-queued", "not-found"]).optional(),
  currentStatus: ChatQueueStatus.optional(),
});
export type ChatCancelQueuedOutput = z.infer<typeof ChatCancelQueuedOutput>;

export const ChatEditQueuedInput = z.object({
  sessionId: SessionId,
  id: ChatItemId,
  text: z.string(),
  attachmentIds: z.array(z.string().min(1)).optional(),
  reviewComments: ReviewCommentsList.optional(),
  expectedRevision: z.number().int().positive().optional(),
});
export type ChatEditQueuedInput = z.infer<typeof ChatEditQueuedInput>;

export const ChatEditQueuedOutput = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("updated"),
    entry: ChatQueuedMessage,
  }),
  z.object({
    status: z.literal("unavailable"),
    reason: z.enum(["not-found", "not-queued", "stale-revision"]),
    currentStatus: ChatQueueStatus.optional(),
  }),
]);
export type ChatEditQueuedOutput = z.infer<typeof ChatEditQueuedOutput>;

export const ChatSendQueuedNowInput = z.object({
  sessionId: SessionId,
  id: ChatItemId,
});
export type ChatSendQueuedNowInput = z.infer<typeof ChatSendQueuedNowInput>;

export const ChatSendQueuedNowOutput = z.discriminatedUnion("status", [
  z.object({
    status: z.enum(["sent", "steered"]),
    entryId: ChatItemId,
  }),
  z.object({
    status: z.literal("unavailable"),
    reason: z.enum([
      "not-found",
      "not-queued",
      "blocked",
      "steer-unsupported",
      "target-mismatch",
      "switch-cannot-steer",
    ]),
    message: z.string().optional(),
    currentStatus: ChatQueueStatus.optional(),
  }),
]);
export type ChatSendQueuedNowOutput = z.infer<typeof ChatSendQueuedNowOutput>;

export const ChatRespondInput = z.object({
  sessionId: SessionId,
  /** Target Corral-managed subagent scope; omitted targets the session's main timeline. */
  subagentId: z.string().min(1).optional(),
  /** The `id` of the `user-request` item to answer. */
  requestId: ChatItemId,
  /** A string for `input`, `editor` and `select`, a boolean for `confirm`, `null` to dismiss. */
  value: ChatAnswer,
});
export type ChatRespondInput = z.infer<typeof ChatRespondInput>;

export const ChatRespondStatus = z.enum([
  "answered",
  "dismissed",
  "already-resolved",
  "expired",
  "not-found",
]);
export type ChatRespondStatus = z.infer<typeof ChatRespondStatus>;

export const ChatRespondOutput = z.object({
  status: ChatRespondStatus,
  currentStatus: ChatRequestStatus.optional(),
});
export type ChatRespondOutput = z.infer<typeof ChatRespondOutput>;

export const ChatDeclinePermissionsInput = z.object({
  sessionId: SessionId,
  /** Permission request item ids currently shown to the user. */
  requestIds: z.array(ChatItemId),
});
export type ChatDeclinePermissionsInput = z.infer<typeof ChatDeclinePermissionsInput>;

export const ChatDeclinePermissionsOutput = z.object({
  declinedIds: z.array(ChatItemId),
  newPendingPermissionIds: z.array(ChatItemId),
  alreadyResolvedIds: z.array(ChatItemId),
  failedIds: z.array(z.object({ id: ChatItemId, message: z.string() })),
});
export type ChatDeclinePermissionsOutput = z.infer<typeof ChatDeclinePermissionsOutput>;

export const ChatSetModelInput = z.object({
  sessionId: SessionId,
  /** One of the session's `models`. */
  model: ChatModelRef,
  /** When supplied, the level chosen with the model; omitted uses the level remembered for it. */
  level: z.string().min(1).optional(),
  /** OpenCode's named variant or explicit `Default`; omitted leaves the native variant alone. */
  variant: ChatVariantChoice.optional(),
  /**
   * The remembered choice the picker previewed for this model. When another client changed it
   * before the click, the server refuses rather than applying a level or variant the user never
   * saw. Omitted when no preview completed.
   */
  expectedMemory: ChatRememberedChoice.optional(),
});
export type ChatSetModelInput = z.infer<typeof ChatSetModelInput>;

export const ChatSetReasoningInput = z.object({
  sessionId: SessionId,
  /** One of the selected model's `reasoningLevels`. */
  level: z.string().min(1),
});
export type ChatSetReasoningInput = z.infer<typeof ChatSetReasoningInput>;

/** What `chat.reload` answers: whether the reopened driver added anything from native history. */
export const ChatReloadOutput = z.discriminatedUnion("status", [
  /** New trailing turns were appended to the active segment; `addedCount` items reached clients. */
  z.object({ status: z.literal("appended"), addedCount: z.number().int().nonnegative() }),
  /** The native history still matches the saved timeline; only the driver was refreshed. */
  z.object({ status: z.literal("unchanged"), addedCount: z.literal(0) }),
  /** Native history disagreed with the saved prompts; `reason` says where, and nothing changed. */
  z.object({ status: z.literal("diverged"), reason: z.string().min(1) }),
  /** The driver was refreshed but cannot read native history, so nothing was compared. */
  z.object({ status: z.literal("reloaded-no-history") }),
]);
export type ChatReloadOutput = z.infer<typeof ChatReloadOutput>;

/** What an inline chat preview can show, decided by the file's extension. */
export const FileMedia = z.enum(["image", "video"]);
export type FileMedia = z.infer<typeof FileMedia>;

/** How many bytes a path lookup may hand back for an inline preview, per media kind. */
export const FILE_PREVIEW_LIMITS = { image: 4 * 1024 * 1024, video: 8 * 1024 * 1024 } as const;

/** The longest path a `files.*` call carries; a longer token is text, not a candidate. */
export const FILE_PATH_MAX = 4096;

/**
 * How many candidates one `files.resolve` call may carry. A chat lane accumulates them across every
 * message it shows, so a client splits its work into calls of this size (`candidateBatches`).
 */
export const FILE_RESOLVE_BATCH = 64;

/**
 * One path a task's workspace holds, as `files.resolve` found it. `requested` is the caller's own
 * text so a client can match its candidate, and `path` is the canonical workspace-relative form
 * every other `files.*` call takes back. Paths outside the workspace never become a target: they
 * are refused, not reported as missing.
 */
export const FileTarget = z.object({
  requested: z.string(),
  /** Relative to the task's workspace, `/`-separated, symlinks resolved. */
  path: z.string(),
  /** The last path segment, for a row's label and a preview's alt text. */
  name: z.string(),
  kind: z.enum(["file", "directory"]),
  /** Bytes; 0 for a directory. */
  size: z.number().int().nonnegative(),
  /** `null` for anything this build does not preview inline. */
  media: FileMedia.nullable(),
  /** The media type of `media`, else `null`. */
  mime: z.string().nullable(),
  /** Whether `files.read` will serve it: a file, with a media kind, within `FILE_PREVIEW_LIMITS`. */
  previewable: z.boolean(),
});
export type FileTarget = z.infer<typeof FileTarget>;

/** One candidate of `files.resolve`: a target, or why it is not one. */
export const FileResolution = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), target: FileTarget }),
  /** Nothing at that path; the false positive a link renderer must leave as plain text. */
  z.object({ status: z.literal("missing"), requested: z.string() }),
  /** Real, but outside the task's workspace (a `..` path, an absolute path elsewhere, a symlink out). */
  z.object({ status: z.literal("outside"), requested: z.string() }),
]);
export type FileResolution = z.infer<typeof FileResolution>;

/** A previewable file's bytes, bounded by `FILE_PREVIEW_LIMITS` and base64 in the payload. */
export const FileBytes = z.object({
  path: z.string(),
  name: z.string(),
  media: FileMedia,
  mime: z.string(),
  size: z.number().int().nonnegative(),
  /** The file's bytes as base64; a stream or a range request stays out of this slice. */
  bytes: z.string(),
});
export type FileBytes = z.infer<typeof FileBytes>;

/** One workspace text file, read-only: the full text up to the server's cap, or why it is not text. */
export const FileText = z.object({
  path: z.string(),
  name: z.string(),
  /** The file's size in bytes on disk, not the truncated preview length. */
  size: z.number().int().nonnegative(),
  /** A NUL byte appeared in the first 8 KiB. */
  binary: z.boolean(),
  /** The file is larger than the preview cap and `text` stops at a line boundary. */
  truncated: z.boolean(),
  /** Lines in the returned text; `0` for an empty file or a binary file. */
  lineCount: z.number().int().nonnegative(),
  /** `null` when binary. */
  text: z.string().nullable(),
  mtimeMs: z.number(),
});
export type FileText = z.infer<typeof FileText>;

const terminalNotFound = { NOT_FOUND: { data: z.object({ id: TerminalId }) } };
const projectNotFound = { PROJECT_NOT_FOUND: { data: z.object({ id: ProjectId }) } };
const taskNotFound = { TASK_NOT_FOUND: { data: z.object({ id: TaskId }) } };
const sessionNotFound = { SESSION_NOT_FOUND: { data: z.object({ id: SessionId }) } };
const workspaceChanged = {
  WORKSPACE_CHANGED: { message: "The task workspace changed. Review it before retrying." },
};
const FileScope = z.union([
  z.strictObject({ taskId: TaskId, workspaceRevision: WorkspaceRevision }),
  z.strictObject({ sessionId: SessionId }),
]);
export type FileScope = z.infer<typeof FileScope>;

/** The workspace a file search reads: a task's checkout, a session's cwd, or a project's main checkout. */
export const FileSearchScope = z.union([
  z.strictObject({ taskId: TaskId, workspaceRevision: WorkspaceRevision }),
  z.strictObject({ sessionId: SessionId }),
  z.strictObject({ projectId: ProjectId }),
]);
export type FileSearchScope = z.infer<typeof FileSearchScope>;

/** One file or directory a `files.search` query matches. */
export const FileSearchEntry = z.object({
  path: z.string().min(1),
  name: z.string().min(1),
  kind: z.enum(["file", "directory"]),
});
export type FileSearchEntry = z.infer<typeof FileSearchEntry>;

/** The most results one `files.search` call returns. */
export const FILE_SEARCH_LIMIT_MAX = 80;

export const FileSearchOutput = z.object({
  entries: z.array(FileSearchEntry),
  truncated: z.boolean(),
});
export type FileSearchOutput = z.infer<typeof FileSearchOutput>;

/** The directory a `files.list` call lists: `path` relative to the scoped workspace, omitted for its root. */
export const FilesListInput = z.object({
  scope: FileScope,
  path: z.string().max(FILE_PATH_MAX).optional(),
});
export type FilesListInput = z.infer<typeof FilesListInput>;

/** One direct child of a listed workspace directory. */
export const FileListEntry = z.object({
  name: z.string().min(1),
  /** Workspace-relative, `/`-separated. */
  path: z.string().min(1),
  kind: z.enum(["file", "directory"]),
  /** Ignored by Git in a repository; always false where Git is unavailable or not a repository. */
  ignored: z.boolean(),
});
export type FileListEntry = z.infer<typeof FileListEntry>;

/** One directory listing: its canonical workspace-relative path and sorted direct children. */
export const FilesListOutput = z.object({
  path: z.string(),
  entries: z.array(FileListEntry),
  truncated: z.boolean(),
});
export type FilesListOutput = z.infer<typeof FilesListOutput>;
/** Input the wire schema accepts but a handler still refuses; `message` is shown to the user. */
const badRequest = { BAD_REQUEST: { data: z.object({ message: z.string() }) } };
/** The recorded native conversation of an imported session is gone. */
const nativeSessionNotFound = {
  NATIVE_SESSION_NOT_FOUND: { data: z.object({ kind: AgentKind }) },
};
/** A launch was refused before anything was spawned; `name` is a profile id or an env variable name, never a value. */
const launchRefused = {
  ...nativeSessionNotFound,
  LAUNCH_PROFILE_UNKNOWN: { data: z.object({ id: z.string() }) },
  LAUNCH_PROFILE_CHANGED: { data: z.object({ id: z.string() }) },
  LAUNCH_PROFILE_REVISION_UNSUPPORTED: {},
  LAUNCH_PROFILE_KIND_MISMATCH: { data: z.object({ id: z.string(), kind: SessionKind }) },
  LAUNCH_MODEL_UNSUPPORTED: { data: z.object({ kind: SessionKind }) },
  LAUNCH_MODEL_INVALID: { data: z.object({ kind: SessionKind }) },
  LAUNCH_ENV_MISSING: { data: z.object({ profileId: z.string().nullable(), name: z.string() }) },
  LAUNCH_ENV_RESERVED: { data: z.object({ name: z.string() }) },
  /** A `secretRef` entry whose secret is not in the store; the name is not a value. */
  LAUNCH_SECRET_MISSING: {
    status: 422,
    data: z.object({ profileId: z.string().nullable(), secretRef: z.string() }),
  },
  /** The agent has no chat driver in this build, so it cannot run a task or a chat session. */
  AGENT_CHAT_UNSUPPORTED: { data: z.object({ kind: AgentKind }) },
  /** `agents.<kind>.enabled` is false: the agent is not offered, so a new launch is refused. */
  AGENT_DISABLED: { data: z.object({ kind: AgentKind }) },
  /** An unexpected spawn failure; `message` is redacted against referenced environment values. */
  LAUNCH_FAILED: { data: z.object({ kind: SessionKind, message: z.string() }) },
};
/** Git refused or failed; `message` is git's own stderr, meant for the user. */
const gitFailed = { GIT_FAILED: { data: z.object({ message: z.string() }) } };
/**
 * Native-session import refusals. They are distinct from Corral's own `SESSION_NOT_FOUND`: a
 * native conversation can be missing while its Corral task and saved history still exist.
 */
const importRefused = {
  ...nativeSessionNotFound,
  /** The build or the configured source cannot discover or resume a conversation. */
  IMPORT_UNSUPPORTED: { data: z.object({ kind: AgentKind, message: z.string() }) },
  /** The candidate key expired or its source/project revision moved; refresh the list. */
  IMPORT_CANDIDATE_STALE: { data: z.object({ message: z.string() }) },
  /** The selected native store exists but could not be read; Retry can help. */
  IMPORT_SOURCE_READ_FAILED: { data: z.object({ kind: AgentKind, message: z.string() }) },
  /** The native conversation exists but this source cannot resume it. */
  IMPORT_SESSION_UNRESUMABLE: { data: z.object({ kind: AgentKind, message: z.string() }) },
  /** The native replay could not be read completely or produced no visible history. */
  IMPORT_HISTORY_UNREADABLE: { data: z.object({ kind: AgentKind, message: z.string() }) },
  /** The source is already being written by another process known to Corral. */
  IMPORT_SOURCE_BUSY: { data: z.object({ kind: AgentKind }) },
  /** A different task already binds this linked worktree. */
  IMPORT_WORKTREE_IN_USE: { data: z.object({ taskId: TaskId, taskTitle: z.string() }) },
};
/**
 * Why a write from the Changes tab was refused before or instead of reaching git or the CLI. Every
 * one names what the user confirmed and what the server found, so the dialog can show both.
 */
const changesRefused = {
  /** The remote is no longer the one the user confirmed: a `insteadOf` rewrite or an edited config. */
  CHANGES_REMOTE_MISMATCH: {
    data: z.object({
      remote: z.string(),
      confirmed: z.string(),
      actual: z.string(),
    }),
  },
  /** No remote would take a push: no upstream, no `origin`, not exactly one remote. */
  CHANGES_NO_REMOTE: { data: z.object({ branch: z.string() }) },
  /** The workspace is on another branch than the one the user confirmed. */
  CHANGES_BRANCH_MISMATCH: {
    data: z.object({ confirmed: z.string(), actual: z.string().nullable() }),
  },
  /** Nothing is in the index, so a commit would fail with git's own sentence anyway. */
  CHANGES_NOTHING_STAGED: {},
  /** An empty or blank commit message; the message field keeps what the user typed. */
  CHANGES_EMPTY_MESSAGE: {},
  /** The remote does not have the branch yet, and creating a pull request would push as a side effect. */
  CHANGES_PUSH_REQUIRED: { data: z.object({ remote: z.string(), branch: z.string() }) },
  /** `gh` or `glab` is not on the server's PATH. */
  CHANGES_CLI_MISSING: { data: z.object({ command: z.string() }) },
  /** The host's CLI has no usable login for the request's host. */
  CHANGES_AUTH_REQUIRED: { data: z.object({ provider: IssueProvider }) },
  /** The CLI failed for another reason; `message` is a sentence without its output. */
  CHANGES_CLI_FAILED: { data: z.object({ provider: IssueProvider, message: z.string() }) },
  /** The CLI answered something Corral cannot read as a pull request. */
  CHANGES_RESPONSE_INVALID: { data: z.object({ provider: IssueProvider }) },
};
/**
 * Why chat is unavailable: `no-driver` — this build has no driver for the agent, so retrying
 * cannot help; `not-started` — the session's frontend is not running and can be started;
 * `exited` — it stopped and its last state is what the client already has.
 */
export const ChatUnavailableReason = z.enum([
  "no-driver",
  "not-started",
  "exited",
  "turn-unconfirmed",
]);
export type ChatUnavailableReason = z.infer<typeof ChatUnavailableReason>;

/**
 * Reading or opening a local path behind a chat link. The allow-list is the security boundary, so
 * a refusal says why (outside the workspace, missing, a directory, too large) instead of hiding as
 * a 404: the client shows the reason and leaves the text alone.
 */
const fileErrors = {
  /** The path resolves outside the task's workspace, directly or through a symlink. */
  FILE_OUTSIDE_WORKSPACE: { data: z.object({ path: z.string() }) },
  FILE_NOT_FOUND: { data: z.object({ path: z.string() }) },
  /** The target is a directory; Corral opens files, not folders. */
  FILE_IS_DIRECTORY: { data: z.object({ path: z.string() }) },
  /** Bigger than the inline preview bound; the file itself is fine, it is just not previewed. */
  FILE_TOO_LARGE: {
    data: z.object({ path: z.string(), size: z.number().int(), limit: z.number().int() }),
  },
  /** Not an image or video this build previews. */
  FILE_TYPE_UNSUPPORTED: { data: z.object({ path: z.string() }) },
  /** It exists but could not be read, e.g. permissions. */
  FILE_UNREADABLE: { data: z.object({ path: z.string() }) },
  /**
   * The path was replaced between the allow-list check and the read: a different inode, or a
   * symlink where the checked file was. Refused rather than followed, so a swap cannot serve
   * bytes the workspace check never saw.
   */
  FILE_CHANGED: { data: z.object({ path: z.string() }) },
  /** No `editor.command`, `$VISUAL` or `$EDITOR` on the server; `reason` is a sentence. */
  EDITOR_UNSET: { data: z.object({ reason: z.string() }) },
  /** The configured editor is not an executable the server can run. */
  EDITOR_NOT_FOUND: { data: z.object({ command: z.string() }) },
};
/** The session has no live chat driver; `message` is safe to show and `reason` says whether a retry can help. */
const chatUnavailable = {
  CHAT_UNAVAILABLE: {
    data: z.object({
      message: z.string(),
      reason: ChatUnavailableReason,
    }),
  },
};
/** `chat.reload` cannot reopen a frontend while its turn is working; the turn is left running. */
const chatTurnActive = {
  TURN_ACTIVE: { data: z.object({ message: z.string() }) },
};
/** A branch requires both the observed generation and an active target in that generation. */
const chatBranchErrors = {
  CHAT_INVALID_BOUNDARY: { data: z.object({ message: z.string() }) },
  STALE_EPOCH: { data: z.object({ message: z.string() }) },
};
/**
 * An attachment id that is not this session's: unknown, another session's, or deleted. They are
 * deliberately indistinguishable, so the answer cannot confirm that an id exists elsewhere.
 */
const chatAttachmentUnknown = {
  CHAT_ATTACHMENT_UNKNOWN: { status: 400, data: z.object({ id: z.string() }) },
};
/** A send with neither text nor attachments: there is nothing for the agent to receive. */
const chatMessageEmpty = {
  CHAT_MESSAGE_EMPTY: { status: 400 },
};
const issueErrors = {
  /** The URL is not a GitHub or GitLab issue URL, or carries credentials or unsafe parts. */
  ISSUE_URL_INVALID: { data: z.object({ message: z.string() }) },
  /** The host is ambiguous and the caller did not say which provider it is. */
  ISSUE_PROVIDER_REQUIRED: { data: z.object({ host: z.string() }) },
  /** The host is not public and not configured by the project remote or operator environment. */
  ISSUE_HOST_UNTRUSTED: {
    data: z.object({ provider: IssueProvider, host: z.string() }),
  },
  /** GitHub issue URLs with a nonstandard port are not supported by gh 2.102. */
  ISSUE_UNSUPPORTED_PORT: {
    data: z.object({ provider: IssueProvider, host: z.string() }),
  },
  /** The matching CLI is not on the server's PATH. */
  ISSUE_CLI_MISSING: { data: z.object({ command: z.string() }) },
  /** The server's CLI has no usable login for the issue's host. */
  ISSUE_AUTH_REQUIRED: { data: z.object({ provider: IssueProvider }) },
  /** The CLI did not answer within the bounded import timeout. */
  ISSUE_FETCH_TIMEOUT: { data: z.object({ provider: IssueProvider }) },
  /** The CLI's output was not the documented JSON shape, or named another issue. */
  ISSUE_RESPONSE_INVALID: { data: z.object({ provider: IssueProvider }) },
  /** The CLI failed: no network, no such issue, or another error from the host. */
  ISSUE_FETCH_FAILED: {
    data: z.object({ provider: IssueProvider, message: z.string() }),
  },
};

/**
 * What the server is and what the authenticated caller may do. `serverId` is a stable,
 * non-secret identity; `features` names optional functionality (`<area>.<name>.v<N>`) that
 * clients must ignore when unknown; `principal` is authority, never a feature signal.
 */
export const ServerInfo = z.object({
  serverId: z.string().min(1),
  protocolVersion: z.number().int().positive(),
  features: z.array(z.string()),
  principal: PrincipalInfo,
});
export type ServerInfo = z.infer<typeof ServerInfo>;

/** One paired remote device. The secret is never part of this read model. */
export const PairedDeviceInfo = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  createdAt: z.number().int(),
  lastUsedAt: z.number().int().nullable(),
  current: z.boolean(),
});
export type PairedDeviceInfo = z.infer<typeof PairedDeviceInfo>;

/**
 * A one-use pairing code and, when the server knows a reachable origin, the link a device opens.
 * `url` is `null` on a loopback-only server that has no public URL to publish.
 */
export const PairingCodeInfo = z.object({
  code: z.string().min(1),
  url: z.string().url().nullable(),
  expiresAt: z.number().int(),
});
export type PairingCodeInfo = z.infer<typeof PairingCodeInfo>;

/** The user's name for a paired device. */
export const DeviceName = z.string().trim().min(1).max(64);
export type DeviceName = z.infer<typeof DeviceName>;

/** Where an HTTPS origin came from: the server's `--public-url`, or the device list's saved set. */
export const PublicDomainSource = z.enum(["cli", "saved"]);
export type PublicDomainSource = z.infer<typeof PublicDomainSource>;

/** One HTTPS origin the server publishes; `createdAt` is `null` for the CLI-configured one. */
export const PublicDomainInfo = z.object({
  origin: z.string(),
  source: PublicDomainSource,
  createdAt: z.number().int().nullable(),
});
export type PublicDomainInfo = z.infer<typeof PublicDomainInfo>;

export const ServerEndpointKind = z.enum(["https-domain", "lan", "tailscale"]);
export type ServerEndpointKind = z.infer<typeof ServerEndpointKind>;

export const ServerEndpointSource = z.enum(["cli", "saved", "detected"]);
export type ServerEndpointSource = z.infer<typeof ServerEndpointSource>;

/**
 * One origin another device can dial: an HTTPS domain, or a detected LAN/Tailscale address on the
 * HTTP listener. `label` names the interface or host; `source` says whether a person configured it.
 */
export const ServerEndpointInfo = z.object({
  origin: z.string(),
  kind: ServerEndpointKind,
  label: z.string(),
  source: ServerEndpointSource,
});
export type ServerEndpointInfo = z.infer<typeof ServerEndpointInfo>;

/** What the server listens on and every origin it believes a remote device can reach. */
export const ServerAccessInfo = z.object({
  listenHost: z.string(),
  listenPort: z.number().int().nonnegative(),
  loopbackOnly: z.boolean(),
  domains: z.array(PublicDomainInfo),
  endpoints: z.array(ServerEndpointInfo),
});
export type ServerAccessInfo = z.infer<typeof ServerAccessInfo>;

export const contract = {
  models: modelsContract,
  config: configContract,
  secrets: secretsContract,
  server: {
    info: authenticated.output(ServerInfo),
  },
  projects: {
    /** Prefix completions from the authenticated server filesystem, before registration. */
    directories: authenticated
      .errors({ DIRECTORY_UNREADABLE: { data: z.object({ message: z.string() }) } })
      .input(z.object({ path: z.string().min(1).max(4096) }))
      .output(
        z.object({
          directories: z.array(z.object({ name: z.string(), path: z.string() })).max(200),
          truncated: z.boolean(),
        }),
      ),
    /**
     * Registers the git repository containing `path` (any directory inside it works). The server
     * trims it, expands a leading `~` with the server's home, refuses a relative path and stores
     * git's absolute main working tree.
     */
    add: authenticated
      .errors({
        NOT_A_GIT_REPOSITORY: { data: z.object({ path: z.string() }) },
        PROJECT_EXISTS: { data: z.object({ id: ProjectId }) },
        ...gitFailed,
      })
      .input(z.object({ path: z.string().min(1) }))
      .output(Project),
    /** Forgets the project and its tasks. Refused while it has tasks with live terminals; worktrees and branches stay on disk. */
    remove: authenticated
      .errors({ ...projectNotFound, HAS_LIVE_TERMINALS: {} })
      .input(z.object({ id: ProjectId }))
      .output(z.void()),
    /** Pins or unpins a project; the wire takes the decision, the entity exposes when it was pinned. */
    setPinned: authenticated
      .errors({ ...projectNotFound })
      .input(z.object({ id: ProjectId, pinned: z.boolean() }))
      .output(Project),
    /** Local and remote-tracking branches (`origin/x`) a new worktree can check out without a local branch-name conflict, for the create-task form. */
    branches: authenticated
      .errors({ ...projectNotFound, ...gitFailed })
      .input(z.object({ id: ProjectId }))
      .output(z.array(z.string())),
    /**
     * Every ref a new worktree may start from, split into local and remote-tracking branches,
     * plus the main worktree's checked-out branch. Unlike `branches`, this answers what is valid
     * as a base and what is checked out, not what a worktree can still check out.
     */
    baseRefs: authenticated
      .errors({ ...projectNotFound, ...gitFailed })
      .input(z.object({ id: ProjectId }))
      .output(ProjectBaseRefs),
    /**
     * Reads one GitHub or GitLab issue through the server host's own `gh`/`glab` login. Read-only:
     * the CLI gets a validated issue URL and a read command, nothing else. The result is a
     * snapshot for `tasks.create`; a failure leaves the draft for hand editing or a plain task.
     */
    resolveIssue: authenticated
      .errors({ ...projectNotFound, ...issueErrors })
      .input(ResolveIssueInput)
      .output(TaskSource),
    /** Yields all projects now and after every change. */
    watch: authenticated.output(eventIterator(z.array(Project))),
  },
  tasks: {
    /**
     * Creates the task and, when `agent` is given, its primary session: the same launch refusals
     * as `sessions.start`, including a `secretRef` whose secret is missing from the store.
     */
    create: authenticated
      .errors({
        ...projectNotFound,
        ...gitFailed,
        ...badRequest,
        ...chatAttachmentUnknown,
        AGENT_NOT_FOUND: { data: z.object({ command: z.string() }) },
        ...launchRefused,
      })
      .input(CreateTaskInput)
      .output(Task),
    /**
     * Moves the task between the active list and the shelf. This writes the task's state only:
     * its sessions keep running, and making it active again starts nothing. Setting the current
     * state is a no-op.
     */
    setState: authenticated
      .errors(taskNotFound)
      .input(z.object({ id: TaskId, state: Task.shape.state }))
      .output(Task),
    /**
     * Leaves the active list until `snoozedUntil`, an epoch millisecond time in the future. The
     * state stays active: the sessions keep running, and the task returns on its own. A task whose
     * agent waits on a permission or sign-in is refused because the wake rule would return it at
     * once; a question can be deferred, and only a newer one wakes it. A past time is refused for
     * the same reason. Snoozing again replaces the time.
     */
    snooze: authenticated
      .errors({ ...taskNotFound, ...badRequest })
      .input(z.object({ id: TaskId, snoozedUntil: z.number().int() }))
      .output(Task),
    /** Ends a snooze now. A task that is not snoozed is returned unchanged. */
    unsnooze: authenticated
      .errors(taskNotFound)
      .input(z.object({ id: TaskId }))
      .output(Task),
    /**
     * Names the task for the user and records `titleSource = user`. Nothing else changes: the
     * branch keeps its name, the worktree its path, and the task its sessions.
     */
    rename: authenticated
      .errors({ ...taskNotFound, ...badRequest })
      .input(z.object({ id: TaskId, title: z.string().trim().min(1) }))
      .output(Task),
    /**
     * Removes the task's sessions (stopping them), closes every terminal whose cwd is a worktree
     * the task owns or inside it, removes that worktree and forgets the task. The branch always
     * stays. A worktree with local changes, ignored files included, is kept and the call
     * fails with `WORKTREE_DIRTY`, unless `force` is set.
     */
    remove: authenticated
      .errors({
        ...taskNotFound,
        ...gitFailed,
        ...workspaceChanged,
        WORKTREE_DIRTY: { data: z.object({ files: z.array(z.string()) }) },
      })
      .input(
        z.object({
          id: TaskId,
          workspaceRevision: WorkspaceRevision,
          force: z.boolean().optional(),
        }),
      )
      .output(z.void()),
    /**
     * Records that the user has seen the task's current agent update. The server stamps the time,
     * so every client derives the same "completed and unseen" state from the watched task.
     */
    markSeen: authenticated
      .errors(taskNotFound)
      .input(z.object({ id: TaskId }))
      .output(Task),
    /**
     * Creates one active task with one stopped primary session in the project's main checkout or
     * a registered linked worktree, from a conversation discovered by `sessions.importCandidates`.
     * The server owns the path, title, command and model; the client repeats only the project,
     * source and opaque candidate key. A source already represented in Corral resolves to its
     * existing task (`status: "existing"`).
     */
    importSession: authenticated
      .errors({
        ...projectNotFound,
        ...importRefused,
        ...launchRefused,
      })
      .input(ImportSessionInput)
      .output(ImportSessionOutput),
    /** Yields all tasks of every project now and after every change. */
    watch: authenticated.output(eventIterator(z.array(Task))),
  },
  sessions: {
    /**
     * Starts a shell in the task's workspace, in a new terminal, or an agent as a chat session.
     * A task's agent is created with the task; this procedure exists for the shells the user opens
     * by hand. The agent CLI is looked up on the server's `PATH`, unless `agents.<kind>.command`
     * names an executable; a disabled agent is refused with `AGENT_DISABLED`, an agent without a
     * chat driver with `AGENT_CHAT_UNSUPPORTED`, and a missing one fails with `AGENT_NOT_FOUND`.
     * A settled task becomes active before the start; its shelf state is metadata, so it never
     * refuses new work.
     *
     * `profileId` selects a profile from the server's config file. `expectedProfileRevision`
     * pins the definition the caller showed; a profile that changed since then is refused with
     * `LAUNCH_PROFILE_CHANGED` before anything is spawned. Omitting it means latest by id.
     * `model` chooses a native model; it overrides the profile's model and needs no profile. A
     * model the agent kind cannot take is refused, never ignored. Choices are snapshotted.
     */
    start: authenticated
      .errors({
        ...taskNotFound,
        AGENT_NOT_FOUND: { data: z.object({ command: z.string() }) },
        TASK_AGENT_EXISTS: { data: z.object({ taskId: TaskId, sessionId: SessionId }) },
        ...launchRefused,
      })
      .input(
        z.object({
          taskId: TaskId,
          kind: SessionKind,
          size: TerminalSize.optional(),
          profileId: z.string().min(1).optional(),
          /** Which configured `acpAgents.<id>` to launch; required for `kind: "acp"`. */
          acpAgentId: AcpAgentId.optional(),
          /** Only with `profileId`: the profile revision the caller last saw. */
          expectedProfileRevision: z.string().min(1).optional(),
          model: z.string().min(1).optional(),
          expectedModel: ChatModelRef.optional(),
          thinking: ChatLaunchThinking.optional(),
        }),
      )
      .output(Session),
    /**
     * Starts a `stopped` (or `unresumable`, as a new conversation) session again in a new terminal.
     * A restart in a settled task makes the task active first.
     */
    restart: authenticated
      .errors({
        ...sessionNotFound,
        ALREADY_RUNNING: {},
        ...chatUnavailable,
        AGENT_NOT_FOUND: { data: z.object({ command: z.string() }) },
        ...launchRefused,
      })
      .input(z.object({ id: SessionId, size: TerminalSize.optional() }))
      .output(Session),
    /** Kills its process and closes its terminal; the session stays, `stopped`. */
    stop: authenticated
      .errors(sessionNotFound)
      .input(z.object({ id: SessionId }))
      .output(Session),
    /** Stops it if running and forgets it. The agent's own history is left alone. */
    remove: authenticated
      .errors(sessionNotFound)
      .input(z.object({ id: SessionId }))
      .output(z.void()),
    /**
     * Names the session for the user, or with a blank label takes the name away again. Changes
     * nothing else: same session, same agent conversation, same running process.
     */
    setLabel: authenticated
      .errors(sessionNotFound)
      .input(z.object({ id: SessionId, label: Label.nullable() }))
      .output(Session),
    /**
     * Lists metadata for conversations of exactly one selected source (agent and profile/ACP
     * entry), newest first, with an opaque cursor for older pages. It runs no prompt and creates
     * nothing. A candidate key is re-resolved and validated by `tasks.importSession`.
     */
    importCandidates: authenticated
      .errors({
        ...projectNotFound,
        ...importRefused,
        ...launchRefused,
        ...badRequest,
      })
      .input(ImportCandidatesInput)
      .output(ImportCandidatesOutput),
    /** Yields all sessions now and after every change. */
    watch: authenticated.output(eventIterator(z.array(Session))),
  },
  chat: {
    /**
     * What this server build can show as chat, and what each agent's driver can do (protocol 10). A
     * build fact, not a session's state, so a client asks once per connection (the list changes when
     * a driver lands). `kind` is the agent; the flags enable or disable the controls that would use
     * them.
     */
    capabilities: authenticated.output(z.object({ drivers: z.array(ChatDriverCapabilities) })),
    /**
     * Scoped pre-launch commands and skills inventory for one agent/profile/workspace context.
     * Live running sessions also publish updates directly on `ChatSessionState`.
     */
    commandsCatalog: authenticated.input(CommandsCatalogInput).output(CommandsCatalog),
    /**
     * Returns one chronological page of active persisted items for any chat session (running,
     * stopped, or exited) without starting a provider process.
     */
    history: authenticated
      .errors({ ...sessionNotFound, ...chatUnavailable })
      .input(ChatHistoryInput)
      .output(ChatHistoryOutput),
    /**
     * Lists the session's provider-native and Corral-managed child conversations from `chat_scopes`.
     * It reads persisted state only, so a stopped, exited or restarted session answers without
     * launching a driver.
     */
    subagents: authenticated
      .errors({ ...sessionNotFound, ...chatUnavailable })
      .input(ChatSubagentsInput)
      .output(ChatSubagentsOutput),
    /**
     * Yields the chat of one session: a snapshot first, then sequenced events. With `after` it
     * yields what the client missed instead, or a fresh snapshot when those events are gone.
     * Sequences are contiguous per session; a hole means the client must watch again without `after`.
     * A stopped chat frontend is a `CHAT_UNAVAILABLE` refusal with `reason: "exited"`, not the end
     * of this iterator; ending is a last resort. A client treats a clean end as one retry from its
     * last sequence and then reports the failure until the connection changes, not as an unbounded
     * reconnect.
     */
    watch: authenticated
      .errors({ ...sessionNotFound, ...chatUnavailable })
      .input(ChatWatchInput)
      .output(eventIterator(ChatStreamMessage)),
    /**
     * Takes one message that has not left the server out of the durable queue. A row whose
     * delivery was attempted is not cancellable: it may already have reached the agent, and the
     * answer says so by leaving the row and returning `text: null`. An empty `text` is impossible,
     * so `null` is the only "not cancelled" answer.
     */
    cancelQueued: authenticated
      .errors({ ...sessionNotFound, ...chatUnavailable })
      .input(ChatCancelQueuedInput)
      .output(ChatCancelQueuedOutput),
    /**
     * Edits one queued entry in place without changing its queue order, `acceptedAt`, `selection`,
     * or `switchTarget`. Returns `unavailable` when the row is missing, no longer `queued`, or its
     * revision changed concurrently.
     */
    editQueued: authenticated
      .errors({
        ...sessionNotFound,
        ...chatUnavailable,
        ...chatAttachmentUnknown,
        ...chatMessageEmpty,
      })
      .input(ChatEditQueuedInput)
      .output(ChatEditQueuedOutput),
    /**
     * Dispatches one queued entry immediately: steers the running turn when compatible, or moves
     * the entry to the front and starts its own turn when idle.
     */
    sendQueuedNow: authenticated
      .errors({
        ...sessionNotFound,
        ...chatUnavailable,
        ...chatAttachmentUnknown,
      })
      .input(ChatSendQueuedNowInput)
      .output(ChatSendQueuedNowOutput),
    /** Explicitly retries one undelivered provider-switch row with its captured payload. */
    retryQueuedSwitch: authenticated
      .errors({ ...sessionNotFound, ...chatUnavailable })
      .input(ChatRetryQueuedSwitchInput)
      .output(z.void()),
    /**
     * Sends a message: starts a turn, steers the running one, or queues one after it. A prompt
     * starts on the session's `selection`; a steer uses the turn already running and never changes
     * it. A follow-up is the server's own queue, run as a distinct turn after this one settles,
     * with the selection captured when it was queued. A prompt or follow-up whose selection cannot
     * be applied is refused with the model or level code rather than delivered on another one.
     * Returns the id of the item it became, or the queue entry's id for a follow-up, which has no
     * timeline item yet. A prompt in a settled task makes the task active first; the session itself
     * keeps running, because settle never stopped it.
     */
    send: authenticated
      .errors({
        ...sessionNotFound,
        ...chatUnavailable,
        ...nativeSessionNotFound,
        IMPORT_SOURCE_READ_FAILED: { data: z.object({ kind: AgentKind, message: z.string() }) },
        ...chatAttachmentUnknown,
        ...chatMessageEmpty,
        CHAT_MODEL_UNSUPPORTED: { data: z.object({ model: ChatModelRef }) },
        CHAT_REASONING_UNSUPPORTED: { data: z.object({ level: z.string() }) },
        CHAT_VARIANT_UNSUPPORTED: { data: z.object({ variant: z.string() }) },
        CHAT_MODEL_LEVEL_PARTIAL: { data: z.object({ model: ChatModelRef, level: z.string() }) },
      })
      .input(ChatSendInput)
      .output(ChatItemId),
    /** Stops the turn the agent is working on. The session stays usable. */
    abort: authenticated
      .errors({ ...sessionNotFound, ...chatUnavailable })
      .input(z.object({ sessionId: SessionId, subagentId: z.string().min(1).optional() }))
      .output(z.void()),
    /** Answers a user request the agent waits on; `null` dismisses it. */
    respond: authenticated
      .errors({
        ...sessionNotFound,
        ...chatUnavailable,
        CHAT_REQUEST_UNKNOWN: { data: z.object({ requestId: ChatItemId }) },
      })
      .input(ChatRespondInput)
      .output(ChatRespondOutput),
    /**
     * Atomically declines only the shown pending permission requests on a session, without
     * touching questions or any newly arrived permission requests.
     */
    declinePermissions: authenticated
      .errors({ ...sessionNotFound, ...chatUnavailable })
      .input(ChatDeclinePermissionsInput)
      .output(ChatDeclinePermissionsOutput),
    /**
     * Chooses the model, and optionally its reasoning level, for the session's later turns. While a
     * turn runs the driver is not touched; the choice is persisted and applied at the boundary.
     * With no `level`, the level last explicitly chosen for this agent, profile and model is used
     * when the driver currently offers it.
     */
    setModel: authenticated
      .errors({
        ...sessionNotFound,
        ...chatUnavailable,
        CHAT_MODEL_UNSUPPORTED: { data: z.object({ model: ChatModelRef }) },
        CHAT_REASONING_UNSUPPORTED: { data: z.object({ level: z.string() }) },
        CHAT_VARIANT_UNSUPPORTED: { data: z.object({ variant: z.string() }) },
        CHAT_MODEL_LEVEL_PARTIAL: { data: z.object({ model: ChatModelRef, level: z.string() }) },
        CHAT_CHOICE_CHANGED: { status: 409 },
      })
      .input(ChatSetModelInput)
      .output(z.void()),
    /**
     * Stages a provider switch for the composer's next message, or clears it. The target is
     * durable and changes no running turn or applied choice; only a send acts on it.
     */
    stageSwitch: authenticated
      .errors({ ...sessionNotFound, ...chatUnavailable })
      .input(ChatStageSwitchInput)
      .output(z.void()),
    /**
     * Reopens the session's live provider driver, refreshing its skills, MCPs, login and model
     * catalog, then reconciles trailing turns added to the native conversation outside Corral.
     * Strictly append-only within the active segment: a diverged prefix leaves every saved item
     * untouched. A working turn is refused with `TURN_ACTIVE` rather than aborted.
     */
    reload: authenticated
      .errors({
        ...sessionNotFound,
        ...chatUnavailable,
        ...chatTurnActive,
        ...nativeSessionNotFound,
        IMPORT_SOURCE_READ_FAILED: { data: z.object({ kind: AgentKind, message: z.string() }) },
      })
      .input(z.object({ sessionId: SessionId }))
      .output(ChatReloadOutput),
    /** Sets the session's reasoning level for later turns, on the selected model. */
    setReasoning: authenticated
      .errors({
        ...sessionNotFound,
        ...chatUnavailable,
        CHAT_REASONING_UNSUPPORTED: { data: z.object({ level: z.string() }) },
      })
      .input(ChatSetReasoningInput)
      .output(z.void()),
    /**
     * Switches a structured chat session to another provider/profile on the next message,
     * preserving the same `sessionId` and delivering a budgeted, redacted context handoff.
     * When a turn is working, queues the switch boundary behind the active turn.
     */
    switchProvider: authenticated
      .errors({
        ...sessionNotFound,
        ...chatUnavailable,
        ...chatAttachmentUnknown,
        ...chatMessageEmpty,
        AGENT_NOT_FOUND: { data: z.object({ command: z.string() }) },
        ...launchRefused,
      })
      .input(ChatSwitchProviderInput)
      .output(ChatItemId),
    /**
     * Retries a failed provider-switch cutover without duplicating the handoff wrapper or
     * creating a second `provider-switch` divider.
     */
    retrySwitch: authenticated
      .errors({
        ...sessionNotFound,
        ...chatUnavailable,
        AGENT_NOT_FOUND: { data: z.object({ command: z.string() }) },
        ...launchRefused,
      })
      .input(ChatRetrySwitchInput)
      .output(ChatItemId),
    /**
     * Sends a failed first structured-chat turn once, with its persisted text, files and chosen
     * target, optionally on an edited/switched target. Only a definite pre-dispatch failure has
     * one; an ambiguous delivery is never replayed through this procedure.
     */
    retryFirstTurn: authenticated
      .errors({
        ...sessionNotFound,
        ...chatUnavailable,
        AGENT_NOT_FOUND: { data: z.object({ command: z.string() }) },
        ...launchRefused,
        ...chatAttachmentUnknown,
      })
      .input(ChatRetryFirstTurnInput)
      .output(z.void()),
    /**
     * Full-text search over active chat items. Results carry the `seq` a client uses to open the
     * matching window with `chat.history`.
     */
    search: authenticated.input(ChatSearchInput).output(ChatSearchOutput),
    /**
     * Copies the active conversation up to `itemId` into a new task on the same workspace. The
     * source task and its timeline are untouched; the new task references the worktree externally
     * (`ownsWorktree = false`) and never removes it. The forked session is staged, so its first
     * prompt launches a fresh run carrying a budgeted `<chat-history-summary>` of the copied items.
     */
    fork: authenticated
      .errors({
        ...sessionNotFound,
        ...chatUnavailable,
        ...chatBranchErrors,
        AGENT_NOT_FOUND: { data: z.object({ command: z.string() }) },
        ...launchRefused,
      })
      .input(ChatForkInput)
      .output(ChatForkOutput),
    /**
     * Retires the selected user message and everything after it without changing files or Git.
     * The session's next prompt starts a fresh run whose handoff is
     * built strictly from the items that were kept.
     */
    rewind: authenticated
      .errors({
        ...sessionNotFound,
        ...chatUnavailable,
        ...chatTurnActive,
        ...chatBranchErrors,
        ...chatAttachmentUnknown,
        CHAT_REWIND_QUEUE_PENDING: { data: z.object({ message: z.string() }) },
        CHAT_REWIND_DELIVERY_BLOCKED: { data: z.object({ message: z.string() }) },
      })
      .input(ChatRewindInput)
      .output(ChatRewindOutput),
  },
  changes: {
    /**
     * Yields every task's changed files now and after the server learns a workspace may have
     * changed (a chat driver's tool call). Read-only: nothing here stages, commits or checks out.
     */
    watch: authenticated.output(eventIterator(z.array(TaskChanges))),
    /**
     * Recomputes one task's read model now: the base is the merge base with the project's default
     * branch for a worktree task, `HEAD` for a task in the main working tree, plus untracked files;
     * a base branch that is gone falls back to `HEAD` and says so in `base.fallback`.
     */
    files: authenticated
      .errors({ ...taskNotFound, ...badRequest })
      .input(ChangesFilesInput)
      .output(TaskChanges),
    /**
     * One file's unified diff under the task's base, capped at 512 KiB and cut at a line boundary;
     * a binary file carries no text and its size instead.
     */
    diff: authenticated
      .errors({
        ...taskNotFound,
        ...gitFailed,
        ...workspaceChanged,
        ...badRequest,
        CHANGES_FILE_UNKNOWN: { data: z.object({ path: z.string() }) },
      })
      .input(ChangesDiffInput)
      .output(ChangeDiff),
    /**
     * Checked-out branch, configured default base, and local/remote branches of a task's Git
     * repository for populating the diff comparison picker. Refused for non-Git scratch tasks.
     */
    refs: authenticated
      .errors({ ...taskNotFound, ...gitFailed, ...workspaceChanged })
      .input(ChangesRefsInput)
      .output(ChangesRefsOutput),
    /**
     * The branch, base, push remote and staged paths of one task: the read the commit, push and
     * pull-request controls open with, so their confirmations name a remote and a branch the
     * server can check against the repository when the write arrives.
     */
    finish: authenticated
      .errors({ ...taskNotFound, ...gitFailed })
      .input(z.object({ id: TaskId }))
      .output(ChangesFinish),
    /**
     * Stages or unstages exactly the paths the user selected, or every change with `all`. The only
     * caller-visible way into the index: nothing else in Corral writes it (`changes.*` reads never
     * do), and the answer is the new `finish` read so the controls move with it.
     */
    stage: authenticated
      .errors({ ...taskNotFound, ...gitFailed, ...changesRefused, ...workspaceChanged })
      .input(
        z.object({
          id: TaskId,
          workspaceRevision: WorkspaceRevision,
          /** `all` stages every change in the workspace; a list stages exactly those paths. */
          paths: z.union([
            z.literal("all"),
            z.array(z.string().min(1).max(FILE_PATH_MAX)).min(1).max(1000),
          ]),
          /** `false` takes the paths out of the index again. */
          staged: z.boolean(),
        }),
      )
      .output(ChangesFinish),
    /**
     * Commits what is staged, with the message the user typed. A blank message is refused, never
     * replaced by an empty one: writing a commit message is the user's, and this slice ships no
     * generator (C6 decision d).
     */
    commit: authenticated
      .errors({ ...taskNotFound, ...gitFailed, ...changesRefused, ...workspaceChanged })
      .input(
        z.object({
          id: TaskId,
          workspaceRevision: WorkspaceRevision,
          message: z.string().max(MAX_COMMIT_MESSAGE),
        }),
      )
      .output(
        z.object({
          /** Full commit id. */
          sha: z.string().min(1),
          shortSha: z.string().min(1),
          subject: z.string(),
          finish: ChangesFinish,
        }),
      ),
    /**
     * Pushes the checked-out branch to the remote the user confirmed. No force, no upstream is set,
     * and a remote whose URL is not the confirmed one is refused (`CHANGES_REMOTE_MISMATCH`), as is
     * a workspace that switched branches after the confirmation (`CHANGES_BRANCH_MISMATCH`).
     */
    push: authenticated
      .errors({ ...taskNotFound, ...gitFailed, ...changesRefused, ...workspaceChanged })
      .input(
        z.object({
          id: TaskId,
          workspaceRevision: WorkspaceRevision,
          remote: ChangesRemote,
          branch: z.string().min(1),
        }),
      )
      .output(
        z.object({
          remote: ChangesRemote,
          branch: z.string().min(1),
          commit: z.string().min(1),
          finish: ChangesFinish,
        }),
      ),
    /**
     * Opens a pull or merge request through the server host's own `gh` or `glab`, after checking
     * that the confirmed remote exists, still has the confirmed URL, and already has the branch: a
     * create never pushes (`gh` would, when the head branch is missing), so it is refused instead.
     */
    createPullRequest: authenticated
      .errors({ ...taskNotFound, ...gitFailed, ...changesRefused, ...workspaceChanged })
      .input(
        z.object({
          id: TaskId,
          workspaceRevision: WorkspaceRevision,
          provider: IssueProvider,
          remote: ChangesRemote,
          branch: z.string().min(1),
          base: z.string().min(1),
          title: z.string().min(1).max(MAX_PULL_REQUEST_TITLE),
          body: z.string().max(256 * 1024),
          draft: z.boolean().optional(),
        }),
      )
      .output(PullRequest),
    /**
     * The pull request linked to a task, or `null` when none is. `refresh` asks the CLI for the
     * current state (the client does that on focus and on its interval); a read that fails keeps
     * the link and answers `state: "unknown"` with the reason, never `closed`.
     */
    pullRequest: authenticated
      .errors({ ...taskNotFound, ...gitFailed })
      .input(z.object({ id: TaskId, refresh: z.boolean().optional() }))
      .output(PullRequest.nullable()),
  },
  files: {
    /**
     * Resolves path candidates against their source's workspace, which is the only
     * root a link may reach (symlinks are resolved, so a link cannot leave it). A batch lookup is
     * a lookup, not a fetch: a path outside the workspace and a path that does not exist are both
     * answers per entry, so a renderer can leave that text plain instead of showing a dead link.
     */
    resolve: authenticated
      .errors({ ...taskNotFound, ...sessionNotFound, ...workspaceChanged, ...badRequest })
      .input(
        z.object({
          scope: FileScope,
          /** Candidates as the message wrote them; at most a screenful of them per message. */
          paths: z.array(z.string().min(1).max(FILE_PATH_MAX)).max(FILE_RESOLVE_BATCH),
        }),
      )
      .output(z.object({ results: z.array(FileResolution) })),
    /**
     * Fuzzy-searches the workspace's files with full relative-path matching. The index honors
     * Git's ignore rules in a repository and a bounded walk elsewhere; `.git` internals and
     * paths escaping the workspace through symlinks never appear.
     */
    search: authenticated
      .errors({
        ...taskNotFound,
        ...sessionNotFound,
        ...projectNotFound,
        ...workspaceChanged,
        ...badRequest,
      })
      .input(
        z.object({
          scope: FileSearchScope,
          query: z.string().max(FILE_PATH_MAX),
          limit: z.number().int().min(1).max(FILE_SEARCH_LIMIT_MAX).optional(),
        }),
      )
      .output(FileSearchOutput),
    /**
     * Serves an image's or video's bytes for an inline preview. Bounded by `FILE_PREVIEW_LIMITS`
     * and base64 in one reply: there is no range request and no second HTTP route, so the bytes
     * travel over the already-authenticated channel like every other call.
     */
    read: authenticated
      .errors({
        ...taskNotFound,
        ...sessionNotFound,
        ...workspaceChanged,
        ...badRequest,
        ...fileErrors,
      })
      .input(z.object({ scope: FileScope, path: z.string().min(1) }))
      .output(FileBytes),
    /**
     * Reads a workspace file as text for the in-app viewer. Caps the returned text at 1 MiB and
     * cuts cleanly at a line boundary; a NUL byte in the first 8 KiB marks the file binary.
     * `files.read` stays media-only so its callers and wire bounds do not change.
     */
    readText: authenticated
      .errors({
        ...taskNotFound,
        ...sessionNotFound,
        ...workspaceChanged,
        ...badRequest,
        ...fileErrors,
      })
      .input(z.object({ scope: FileScope, path: z.string().min(1) }))
      .output(FileText),
    /**
     * Lists one workspace directory lazily: direct children sorted directories-first,
     * workspace-confined, `.git` hidden and Git-ignored entries marked. Symlinks are resolved and
     * excluded when broken or leaving the workspace. Capability-gated by `files.list.v1`.
     */
    list: authenticated
      .errors({
        ...taskNotFound,
        ...sessionNotFound,
        ...workspaceChanged,
        ...badRequest,
        ...fileErrors,
      })
      .input(FilesListInput)
      .output(FilesListOutput),
    /**
     * Opens a workspace file in the user's editor: `editor.command`, else `$VISUAL`, else
     * `$EDITOR`, run as a terminal in the file's source workspace (a terminal editor needs a PTY). A
     * `{line}`/`{column}` placeholder carries the position the message named. The launch is
     * refused with `EDITOR_UNSET` when nothing is configured — the desktop OS opener is not a
     * fallback for a source file.
     */
    openEditor: authenticated
      .errors({
        ...taskNotFound,
        ...sessionNotFound,
        ...workspaceChanged,
        ...badRequest,
        ...fileErrors,
      })
      .input(
        z.object({
          scope: FileScope,
          path: z.string().min(1),
          line: z.number().int().positive().optional(),
          column: z.number().int().positive().optional(),
          /** The grid the editor's terminal opens with; a GUI editor ignores it. */
          size: TerminalSize,
        }),
      )
      .output(z.object({ terminalId: TerminalId })),
  },
  devices: {
    /** Every paired device whose access has not been revoked; `current` marks the caller's own. */
    list: authenticated.output(z.object({ devices: z.array(PairedDeviceInfo) })),
    /**
     * Mints a one-use code a remote device redeems to pair. The code is shown once and expires;
     * `url` is the link to open, or `null` when the server has no reachable origin to publish.
     */
    createPairingCode: authenticated.output(PairingCodeInfo),
    /**
     * Revokes a paired device: its live sockets close, its pending tickets are dropped and the
     * secret stops authenticating. A local-bootstrap caller is not a device and cannot be revoked
     * this way, so an unknown or already-revoked id answers `false`.
     */
    revoke: authenticated
      .input(z.object({ id: z.string().min(1) }))
      .output(z.object({ revoked: z.boolean() })),
    /** Names a paired device. An unknown or revoked id is refused with `NOT_FOUND`. */
    rename: authenticated
      .errors({
        NOT_FOUND: { data: z.object({ id: z.string(), message: z.string().optional() }) },
      })
      .input(z.object({ id: z.string().min(1), name: DeviceName }))
      .output(z.object({ device: PairedDeviceInfo })),
    /** What the server listens on and every origin a remote device can reach right now. */
    access: authenticated.input(z.void()).output(ServerAccessInfo),
    /**
     * Saves an HTTPS origin from the device list. A bare host gets `https://`; a scheme other than
     * HTTPS, a path, query, credentials or wildcard host is refused. The origin the CLI configured
     * and an already-saved origin are duplicates; the store keeps at most 32 saved origins.
     */
    addDomain: authenticated
      .errors({ ...badRequest, CONFLICT: { data: z.object({ message: z.string() }) } })
      .input(z.object({ domain: z.string().trim().min(1).max(300) }))
      .output(ServerAccessInfo),
    /**
     * Removes a saved HTTPS origin. The CLI-configured origin is not removable here (`BAD_REQUEST`)
     * and an origin the store does not hold is `NOT_FOUND`.
     */
    removeDomain: authenticated
      .errors({
        ...badRequest,
        NOT_FOUND: { data: z.object({ origin: z.string(), message: z.string().optional() }) },
      })
      .input(z.object({ origin: z.string().trim().min(1).max(300) }))
      .output(ServerAccessInfo),
  },
  terminals: {
    list: authenticated.output(z.array(TerminalInfo)),
    create: authenticated
      .errors({ ...badRequest, ...taskNotFound })
      .input(CreateTerminalInput)
      .output(TerminalInfo),
    /** Kills the process if it still runs and forgets the terminal. */
    close: authenticated
      .errors(terminalNotFound)
      .input(z.object({ id: TerminalId }))
      .output(z.void()),
    /**
     * Names a terminal for the user, or with a blank label takes the name away again; the process
     * keeps running.
     */
    setLabel: authenticated
      .errors(terminalNotFound)
      .input(z.object({ id: TerminalId, label: Label.nullable() }))
      .output(TerminalInfo),
    /** Yields the full list now and again after every change (create, exit, resize, close). */
    watch: authenticated.output(eventIterator(z.array(TerminalInfo))),
  },
};
export type Contract = typeof contract;

/**
 * Every procedure path in the contract, dot-joined (`projects.watch`, `tasks.create`). A scope
 * map keyed by this type cannot be missing an entry or carry an unknown one.
 */
export type RpcProcedurePath<T = Contract, Prefix extends string = ""> = {
  [K in keyof T & string]: T[K] extends { "~orpc": unknown }
    ? Prefix extends ""
      ? K
      : `${Prefix}.${K}`
    : RpcProcedurePath<T[K], Prefix extends "" ? K : `${Prefix}.${K}`>;
}[keyof T & string];
