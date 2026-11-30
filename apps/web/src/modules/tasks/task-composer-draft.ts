import type { TaskView } from "@corral/protocol/config";
import type { LaunchSelection } from "../sessions/index.ts";

/**
 * A draft the production shell keeps outside the composer. The project can be `null`: that is a
 * scratch task, which the server owns and which has no Git workspace. Prompt and focus survive a
 * project/No project switch, a cancelled picker and a failed create because this value lives in
 * the workspace, not in a form that unmounts.
 */
export interface TaskComposerDraft {
  /** `null` means No project: a scratch task under the server's data directory. */
  projectId: string | null;
  prompt: string;
  /** The named instance/model the user picked; `undefined` follows the project's settings. */
  agent: LaunchSelection | undefined;
  /** The workspace the user picked; `undefined` follows the project's settings. */
  workspaceKey: string | undefined;
  /**
   * The branch a new worktree starts from; `undefined` follows the project's default base. It
   * belongs to the project, so switching projects drops it.
   */
  baseBranch: string | undefined;
  /**
   * Which creation surface this draft opened with. `undefined` follows the effective view until
   * the config has loaded, or when a project switch asks the new project's default.
   */
  surface: TaskView | undefined;
  /** The terminal form's optional task title; the server allocates one when it is blank. */
  title: string | undefined;
  /** The terminal form's optional new branch name; only a new-branch workspace uses it. */
  branchName: string | undefined;
  /** The optional worktree directory basename; only a workspace that creates a worktree uses it. */
  worktreeDirectory: string | undefined;
}

export function emptyTaskComposerDraft(projectId: string | null): TaskComposerDraft {
  return {
    projectId,
    prompt: "",
    agent: undefined,
    workspaceKey: undefined,
    baseBranch: undefined,
    surface: undefined,
    title: undefined,
    branchName: undefined,
    worktreeDirectory: undefined,
  };
}

/**
 * The surface this draft renders. A draft with prompt text is a chat draft even if its project
 * now defaults to terminal: swapping it would hide the text the user already typed. Otherwise an
 * unpinned draft follows the effective view of its current project.
 */
export function draftSurface(draft: TaskComposerDraft, view: TaskView): TaskView {
  if (draft.surface !== undefined) return draft.surface;
  if (draft.prompt.trim() !== "") return "chat";
  return view;
}
