import { realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { expandHomePath } from "../config/home-path.ts";
import { GitError, gitRead } from "../git/git.ts";
import { worktreeRecords } from "../git/worktree-porcelain.ts";

/** Git prints paths with a trailing newline; a newline in the actual path is significant. */
async function gitPath(cwd: string, arg: string): Promise<string> {
  const path = await gitRead(cwd, ["rev-parse", "--path-format=absolute", arg]);
  return realpath(path.replace(/\r?\n$/, ""));
}

export async function attachedWorktree(
  projectPath: string,
  launchCwd: string,
  requested: string,
  home: string,
): Promise<{ path: string; branch: string | null }> {
  const expanded = expandHomePath(requested, home);
  const input = isAbsolute(expanded) ? expanded : resolve(launchCwd, expanded);
  const path = await realpath(input).catch(() => undefined);
  if (path === undefined || !(await stat(path).catch(() => undefined))?.isDirectory())
    throw new GitError(`worktree directory does not exist: ${input}`);

  const project = await realpath(projectPath).catch(() => undefined);
  if (
    project === undefined ||
    (await gitPath(project, "--show-toplevel").catch(() => undefined)) !== project
  ) {
    throw new GitError("the task's project has no Git checkout");
  }
  const records = worktreeRecords(
    await gitRead(project, ["worktree", "list", "--porcelain", "-z"]),
  );
  // A stale registration alone can name a directory since replaced by a different checkout.
  const [projectCommon, candidateCommon, candidateRoot, registered] = await Promise.all([
    gitPath(project, "--git-common-dir"),
    gitPath(path, "--git-common-dir").catch(() => undefined),
    gitPath(path, "--show-toplevel").catch(() => undefined),
    Promise.all(records.map((record) => realpath(record.path).catch(() => undefined))),
  ]);
  if (candidateRoot !== path || candidateCommon !== projectCommon || !registered.includes(path))
    throw new GitError(`not a Git worktree of the task's project: ${path}`);

  const branch = (await gitRead(path, ["branch", "--show-current"])).trim();
  return { path, branch: branch === "" ? null : branch };
}
