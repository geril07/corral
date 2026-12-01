import type { CreateTaskInput } from "@corral/protocol/rpc";
import {
  branchConflict,
  branchNameTaken,
  directoryName,
  localNameOfRemote,
  sanitizeSlug,
  slugifyTitle,
  takenAncestor,
  uniqueName,
} from "../git/names.ts";

export interface BranchCatalog {
  local: readonly string[];
  remote: readonly string[];
}

export interface WorktreeNaming {
  title: string;
  /** A slug from A4's generated name; sanitized here and ignored when nothing usable is left. */
  generatedSlug?: string;
  /** From settings, in front of a branch name derived here; empty, or ending in `/` (`corral/`). */
  branchPrefix: string;
}

/**
 * The chosen branch and validated directory basename. Directory collision suffixes are allocated
 * against the filesystem, separately from branch collisions.
 */
export type WorktreePlan = { directory: string } & (
  | { kind: "new-branch"; branch: string; base: string }
  /** `remoteBranch` is `origin/x`; the new local branch `branch` tracks it. */
  | { kind: "track-remote"; branch: string; remoteBranch: string }
  | { kind: "existing-branch"; branch: string }
);

export type PlanFailure = { problem: string };

/**
 * The slug a task's branch and worktree are named after. Whatever comes in is sanitized; a
 * generated slug that sanitizes to nothing falls back to the title's, so a bad A4 name never
 * fails task creation. Every derived name hangs off this single value.
 */
export function taskSlug(naming: Pick<WorktreeNaming, "title" | "generatedSlug">): string {
  const generated = sanitizeSlug(naming.generatedSlug ?? "");
  return generated === "" ? slugifyTitle(naming.title) : generated;
}

/**
 * `prefix` as ref segments joined by one `/` with one trailing separator; empty segments and
 * surrounding space are dropped, so `corral `, `a//b` and `/corral/` become `corral/`, `a/b/`
 * and `corral/`. Nothing usable means no prefix. A4 uses it to compare a generated branch with
 * the prefix the config adds.
 */
export function normalizedBranchPrefix(prefix: string): string {
  const segments = prefix
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment !== "");
  return segments.length === 0 ? "" : `${segments.join("/")}/`;
}

/** Why a branch the user chose cannot be created next to the existing ones, if it cannot. */
function chosenBranchProblem(name: string, existing: ReadonlySet<string>): string | undefined {
  const conflict = branchConflict(name, existing);
  if (conflict === undefined) return undefined;
  if (conflict === name) return `a branch named '${name}' already exists`;
  return conflict.startsWith(`${name}/`)
    ? `a branch named '${conflict}' is nested under '${name}'`
    : `a branch named '${conflict}' blocks '${name}'`;
}

/** Why a custom worktree directory cannot be used, if it cannot. */
export function worktreeDirectoryProblem(directory: string): string | undefined {
  const name = directory.trim();
  if (name === "") return "a worktree directory name cannot be blank";
  // The override is one basename under the configured root, never a path of its own; accepting a
  // separator would move the worktree outside the root the user configured.
  if (name.includes("/") || name.includes("\\"))
    return `'${directory}' is a path; a worktree directory name is a single basename`;
  if (name === "." || name === ".." || name.includes("\0"))
    return `'${directory}' is not a usable worktree directory name`;
  return undefined;
}

/** What to do for a `new-branch` or `existing-branch` workspace; `main-worktree` has no plan. */
export function planWorktree(
  workspace: Exclude<CreateTaskInput["workspace"], { type: "main-worktree" | "scratch" }>,
  context: { defaultBaseBranch: string; branches: BranchCatalog } & WorktreeNaming,
): WorktreePlan | PlanFailure {
  if (workspace.directory !== undefined) {
    const problem = worktreeDirectoryProblem(workspace.directory);
    if (problem !== undefined) return { problem };
  }
  const local = new Set(context.branches.local);
  if (workspace.type === "new-branch") {
    const base = workspace.baseBranch ?? context.defaultBaseBranch;
    if (workspace.branch === undefined) {
      // A supplied directory names the worktree, so the new branch follows it; only without one
      // does the generated slug or the title supply both names.
      const directorySlug =
        workspace.directory === undefined ? undefined : sanitizeSlug(workspace.directory);
      if (workspace.directory !== undefined && directorySlug === "")
        return {
          problem: `'${workspace.directory}' has no usable worktree directory name`,
        };
      const slug = directorySlug ?? taskSlug(context);
      const prefix = normalizedBranchPrefix(context.branchPrefix);
      // Every candidate shares the prefix, so a branch the prefix would sit under blocks them all.
      const blocking = takenAncestor(`${prefix}${slug}`, local);
      if (blocking !== undefined)
        return {
          problem: `a branch named '${blocking}' blocks every branch under the prefix '${prefix}'`,
        };
      const branch = uniqueName(`${prefix}${slug}`, (name) => branchNameTaken(name, local));
      return {
        kind: "new-branch",
        branch,
        base,
        directory: workspace.directory ?? directoryName(slug),
      };
    }
    const problem = chosenBranchProblem(workspace.branch, local);
    if (problem !== undefined) return { problem };
    return {
      kind: "new-branch",
      branch: workspace.branch,
      base,
      directory: workspace.directory ?? directoryName(workspace.branch),
    };
  }

  const { branch } = workspace;
  if (local.has(branch))
    return {
      kind: "existing-branch",
      branch,
      directory: workspace.directory ?? directoryName(branch),
    };
  if (context.branches.remote.includes(branch)) {
    const localName = localNameOfRemote(branch);
    if (local.has(localName))
      return {
        kind: "existing-branch",
        branch: localName,
        directory: workspace.directory ?? directoryName(localName),
      };
    const problem = chosenBranchProblem(localName, local);
    if (problem !== undefined) return { problem };
    return {
      kind: "track-remote",
      branch: localName,
      remoteBranch: branch,
      directory: workspace.directory ?? directoryName(localName),
    };
  }
  return { problem: `no such branch: ${branch}` };
}

export function isPlanFailure(plan: WorktreePlan | PlanFailure): plan is PlanFailure {
  return "problem" in plan;
}
