import type { ResolvedTaskSettings } from "@corral/protocol/config";
import type { CreateTaskInput } from "@corral/protocol/rpc";

/** One entry of the workspace picker: main tree, new worktree or branch. */
export interface ComposerWorkspace {
  key: string;
  label: string;
  input: CreateTaskInput["workspace"];
}

export const MAIN_TREE = "main-tree";
export const NEW_WORKTREE = "new-worktree";
const BRANCH_KEY_PREFIX = "branch:";

/** Keep a draft's explicit branch while its catalog loads; creation revalidates it on the server. */
export function workspaceChoices(
  branches: readonly string[],
  retainedKey?: string,
): ComposerWorkspace[] {
  const retained =
    retainedKey !== undefined && isBranchKey(retainedKey)
      ? retainedKey.slice(BRANCH_KEY_PREFIX.length)
      : undefined;
  const available =
    retained !== undefined && !branches.includes(retained) ? [...branches, retained] : branches;
  return [
    { key: MAIN_TREE, label: "Current checkout", input: { type: "main-worktree" } },
    { key: NEW_WORKTREE, label: "New worktree", input: { type: "new-branch" } },
    ...available.map((branch): ComposerWorkspace => ({
      key: branchKey(branch),
      label: branch,
      input: { type: "existing-branch", branch },
    })),
  ];
}

/** What A0 resolved for the project: a new worktree or the project's main working tree. */
export function defaultWorkspace(settings: ResolvedTaskSettings): ComposerWorkspace {
  const key = settings.workspace.value === "new-worktree" ? NEW_WORKTREE : MAIN_TREE;
  return workspaceChoices([]).find((choice) => choice.key === key)!;
}

/** The picker value of an existing branch. */
export function branchKey(branch: string): string {
  return `${BRANCH_KEY_PREFIX}${branch}`;
}

/** Whether the workspace choice is an existing branch, which belongs to the project it came from. */
export function isBranchKey(key: string): boolean {
  return key.startsWith(BRANCH_KEY_PREFIX);
}
