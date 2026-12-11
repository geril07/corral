import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { GitError, gitRead } from "../git/git.ts";
import { worktreeRecords } from "../git/worktree-porcelain.ts";

async function gitPath(cwd: string, arg: string): Promise<string> {
  const path = await gitRead(cwd, ["rev-parse", "--path-format=absolute", arg]);
  return realpath(path.replace(/\r?\n$/, ""));
}

export interface ProjectCheckout {
  /** The project's main working tree. */
  main: string;
  /** The absolute common Git directory every linked worktree shares. */
  common: string;
  /** Every registered worktree root, main included. */
  roots: ReadonlySet<string>;
}

export async function projectCheckout(projectPath: string): Promise<ProjectCheckout> {
  const main = await realpath(projectPath).catch(() => undefined);
  if (main === undefined || !(await stat(main).catch(() => undefined))?.isDirectory())
    throw new GitError("the project has no Git checkout");
  const [root, common] = await Promise.all([
    gitPath(main, "--show-toplevel").catch(() => undefined),
    gitPath(main, "--git-common-dir").catch(() => undefined),
  ]);
  if (root !== main || common === undefined) throw new GitError("the project has no Git checkout");
  const records = worktreeRecords(await gitRead(main, ["worktree", "list", "--porcelain", "-z"]));
  const roots = new Set(
    (
      await Promise.all(records.map((record) => realpath(record.path).catch(() => undefined)))
    ).filter((path): path is string => path !== undefined),
  );
  roots.add(main);
  return { main, common, roots };
}

export interface ValidatedCheckout {
  checkoutRoot: string;
  launchCwd: string;
  branch: string | null;
}

/**
 * Resolves a conversation's launch directory to the checkout root a task may bind, preserving
 * the original subdirectory as `launchCwd`. A path outside the project's main checkout or its
 * registered worktrees, a nested foreign repository, a stale path and a path-prefix lookalike are
 * all refusals.
 */
export async function validateLaunchDirectory(
  project: ProjectCheckout,
  requested: string,
): Promise<ValidatedCheckout> {
  const launchCwd = await realpath(requested).catch(() => undefined);
  if (launchCwd === undefined || !(await stat(launchCwd).catch(() => undefined))?.isDirectory())
    throw new GitError(`the conversation's working directory no longer exists: ${requested}`);
  const [checkoutRoot, common] = await Promise.all([
    gitPath(launchCwd, "--show-toplevel").catch(() => undefined),
    gitPath(launchCwd, "--git-common-dir").catch(() => undefined),
  ]);
  if (checkoutRoot === undefined || common === undefined)
    throw new GitError("the conversation did not run in a Git checkout");
  if (common !== project.common || !project.roots.has(checkoutRoot))
    throw new GitError("the conversation's checkout is not a worktree of this project");
  const inside = relative(checkoutRoot, launchCwd);
  if (inside.startsWith("..") || isAbsolute(inside)) {
    throw new GitError("the conversation's directory is outside its checkout");
  }
  // Canonical equality, not a string prefix: `/repo-old` is not inside `/repo`.
  if (checkoutRoot !== launchCwd && !launchCwd.startsWith(checkoutRoot + sep))
    throw new GitError("the conversation's directory is outside its checkout");
  const branch = (await gitRead(checkoutRoot, ["branch", "--show-current"])).trim();
  return { checkoutRoot, launchCwd, branch: branch === "" ? null : branch };
}

/** The checkout root of one discovered cwd, without validating it against a project yet. */
export async function checkoutRootOf(cwd: string): Promise<string | undefined> {
  const path = await realpath(cwd).catch(() => undefined);
  if (path === undefined) return undefined;
  return gitPath(path, "--show-toplevel").catch(() => undefined);
}

export function resolveInside(root: string, path: string): boolean {
  const target = resolve(root, path);
  const inside = relative(root, target);
  return inside === "" || (!inside.startsWith("..") && !isAbsolute(inside));
}
