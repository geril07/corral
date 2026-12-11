import type { Task } from "@corral/protocol/rpc";
import { existsSync, readFileSync, statSync } from "node:fs";
import { realpath, symlink } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, expect, test, vi } from "vite-plus/test";
import { useFakeAgents, type Launch } from "../../test/fake-agents.ts";
import { runGit, writeFiles } from "../../test/git-repo.ts";
import { addProject, addTask } from "../../test/project-fixture.ts";
import { launchesOf, sessionsOf } from "../../test/session-helpers.ts";
import { useServer } from "../../test/server-fixture.ts";

const server = useServer();
const agents = useFakeAgents();
const SIZE = { cols: 80, rows: 24 };

beforeEach(() => {
  // The fake agent's journal keeps the sentinel, so the test can act as the agent it launched.
  vi.stubEnv("FAKE_AGENT_LOG_ENV", "CORRAL_MCP_TOKEN");
});

interface Answer {
  status: number;
  body: {
    jsonrpc?: string;
    id?: number;
    result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean };
    error?: unknown;
  };
}

function mcpUrl(): string {
  return `${server.agentUrl}/mcp`;
}

function callTool(
  token: string,
  path: string,
  extra: Record<string, unknown> = {},
): Promise<Answer> {
  return callNamedTool(token, "corral_attach_worktree", { path, ...extra });
}

function callCreate(token: string, args: { branch?: string; base?: string }): Promise<Answer> {
  return callNamedTool(token, "corral_create_worktree", args);
}

function callNamedTool(
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<Answer> {
  return fetch(mcpUrl(), {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  }).then(async (response) => {
    const text = await response.text();
    return { status: response.status, body: text === "" ? {} : JSON.parse(text) };
  });
}

function tokenOf(launch: Launch): string {
  const token = launch.envSentinels["CORRAL_MCP_TOKEN"];
  expect(token).toMatch(/^[A-Za-z0-9_-]{40,}$/);
  return token!;
}

async function tokenOfLatestLaunch(): Promise<string> {
  const launches = await launchesOf(agents, "claude", 1);
  const token = launches[0]?.envSentinels["CORRAL_MCP_TOKEN"];
  expect(token).toMatch(/^[A-Za-z0-9_-]{40,}$/);
  return token!;
}

async function startedClaude(taskId: string) {
  const api = await server.rpc();
  const session = await api.sessions.start({ taskId, kind: "claude", size: SIZE });
  return { api, session, token: await tokenOfLatestLaunch() };
}

async function tasksOf(api: Awaited<ReturnType<typeof server.rpc>>): Promise<Task[]> {
  const updates = await api.tasks.watch();
  const first = (await updates.next()).value as Task[];
  await updates.return?.();
  return first;
}

function textOf(answer: Answer): string {
  return answer.body.result?.content?.[0]?.text ?? "";
}

test("an external worktree is bound while the agent keeps its launch directory", async () => {
  const { api, project, repo, task } = await addTask(server, "Attach", "main-worktree");
  const { session, token } = await startedClaude(task.id);
  const worktree = join(server.scratchDir, "external-fix");
  runGit(repo, "worktree", "add", "-b", "fix-login", worktree, "main");

  const answer = await callTool(token, worktree);
  expect(answer.status).toBe(200);
  const payload = JSON.parse(textOf(answer));
  expect(payload).toMatchObject({
    changed: true,
    branch: "fix-login",
    ownsWorktree: false,
    sessionCwd: repo,
  });
  expect(payload.note).toContain("did not change");

  const bound = (await tasksOf(api)).find((candidate) => candidate.id === task.id)!;
  expect(bound).toMatchObject({
    workspacePath: await realpath(worktree),
    branch: "fix-login",
    ownsWorktree: false,
    workspaceRevision: 1,
  });
  // The credential reached the CLI through its environment; argv and the config file name only
  // the variable, and the file is private.
  const configPath = join(server.dataDir, "mcp", `claude-${session.id}.json`);
  const config = JSON.parse(readFileSync(configPath, "utf8")) as {
    mcpServers: { corral: { url: string; headers: Record<string, string> } };
  };
  expect(config.mcpServers.corral.url).toBe(mcpUrl());
  expect(config.mcpServers.corral.headers["Authorization"]).toBe("Bearer ${CORRAL_MCP_TOKEN}");
  expect(readFileSync(configPath, "utf8")).not.toContain(token);
  expect(statSync(configPath).mode & 0o777).toBe(0o600);
  const launched = (await agents.launches()).find((entry) => entry.agent === "claude")!;
  expect(launched.argv).toContain("--mcp-config");
  expect(launched.argv.join(" ")).not.toContain(token);

  // Neither view moved: the session keeps the directory it launched in.
  expect((await sessionsOf(api)).find((each) => each.id === session.id)?.launchCwd).toBe(repo);
  const existing = (await api.terminals.list()).find((each) => each.id === session.terminalId);
  expect(existing?.cwd).toBe(repo);

  // The next session starts at the binding; no Git write followed from the attach.
  const shell = await api.sessions.start({ taskId: task.id, kind: "shell", size: SIZE });
  const next = (await api.terminals.list()).find((each) => each.id === shell.terminalId);
  expect(next?.cwd).toBe(await realpath(worktree));
  expect(runGit(repo, "worktree", "list")).toContain(await realpath(worktree));
  expect(runGit(worktree, "branch", "--show-current").trim()).toBe("fix-login");
  expect(project.id).toBe(bound.projectId);
});

test("an agent can create a Corral-owned worktree and removing the task cleans it up", async () => {
  const { api, repo, task } = await addTask(server, "Create", "main-worktree");
  const { session, token } = await startedClaude(task.id);

  const created = JSON.parse(textOf(await callCreate(token, {})));
  const path = join(server.dataDir, "worktrees", "app", "create");
  expect(created).toMatchObject({
    workspacePath: path,
    branch: "create",
    ownsWorktree: true,
    changed: true,
    sessionCwd: repo,
  });
  expect(created.note).toContain("did not change");

  expect((await tasksOf(api)).find((each) => each.id === task.id)).toMatchObject({
    workspacePath: path,
    branch: "create",
    ownsWorktree: true,
    workspaceRevision: 1,
  });
  expect(runGit(repo, "worktree", "list")).toContain(path);
  expect(runGit(repo, "branch", "--list", "create").trim()).not.toBe("");
  // The running agent keeps its launch directory; a new terminal starts in the owned worktree.
  expect((await sessionsOf(api)).find((each) => each.id === session.id)?.launchCwd).toBe(repo);
  const shell = await api.sessions.start({ taskId: task.id, kind: "shell", size: SIZE });
  expect((await api.terminals.list()).find((each) => each.id === shell.terminalId)?.cwd).toBe(path);

  await api.tasks.remove({ id: task.id, workspaceRevision: 1 });
  expect(existsSync(path)).toBe(false);
  expect(runGit(repo, "worktree", "list")).not.toContain(path);
});

test("an agent can name the new branch and its base", async () => {
  const { api, repo, task } = await addTask(server, "Base", "main-worktree");
  runGit(repo, "branch", "release");
  writeFiles(repo, { "later.txt": "later\n" });
  runGit(repo, "add", "later.txt");
  runGit(repo, "commit", "-m", "later");
  const release = runGit(repo, "rev-parse", "release").trim();
  const { token } = await startedClaude(task.id);

  const created = JSON.parse(
    textOf(await callCreate(token, { branch: "feature/from-release", base: "release" })),
  );
  expect(created).toMatchObject({
    workspacePath: join(server.dataDir, "worktrees", "app", "feature-from-release"),
    branch: "feature/from-release",
    ownsWorktree: true,
    changed: true,
    sessionCwd: repo,
  });
  expect(runGit(repo, "rev-parse", "feature/from-release").trim()).toBe(release);
  expect((await tasksOf(api)).find((each) => each.id === task.id)?.branch).toBe(
    "feature/from-release",
  );
});

test("an agent can name the new branch without a base", async () => {
  const { repo, task } = await addTask(server, "Named", "main-worktree");
  const { token } = await startedClaude(task.id);

  const created = JSON.parse(textOf(await callCreate(token, { branch: "feature/named" })));
  expect(created).toMatchObject({ branch: "feature/named", ownsWorktree: true, changed: true });
  expect(runGit(repo, "branch", "--list", "feature/named").trim()).not.toBe("");
});

test("creating a worktree refuses a taken branch, an unknown base and a second worktree", async () => {
  const { api, repo, task } = await addTask(server, "Refuse create", "main-worktree");
  runGit(repo, "branch", "taken");
  const { token } = await startedClaude(task.id);

  const duplicate = await callCreate(token, { branch: "taken" });
  expect(duplicate.body.result?.isError).toBe(true);
  expect(textOf(duplicate)).toContain("already exists");

  const badBase = await callCreate(token, { branch: "fresh", base: "no-such-base" });
  expect(badBase.body.result?.isError).toBe(true);
  expect(textOf(badBase)).toContain("not a branch or commit");
  expect(runGit(repo, "branch", "--list", "fresh").trim()).toBe("");
  expect((await tasksOf(api)).find((each) => each.id === task.id)?.workspaceRevision).toBe(0);

  expect(JSON.parse(textOf(await callCreate(token, { branch: "first" }))).changed).toBe(true);
  const second = await callCreate(token, { branch: "second" });
  expect(second.body.result?.isError).toBe(true);
  expect(textOf(second)).toContain("already has a worktree");
  expect(runGit(repo, "branch", "--list", "second").trim()).toBe("");
  expect((await tasksOf(api)).find((each) => each.id === task.id)?.workspaceRevision).toBe(1);
});

test("a task binds one worktree and a worktree belongs to one task", async () => {
  const { api, project, repo, task } = await addTask(server, "One", "main-worktree");
  const { token } = await startedClaude(task.id);
  const first = join(server.scratchDir, "first-wt");
  const second = join(server.scratchDir, "second-wt");
  runGit(repo, "worktree", "add", "-b", "wt-first", first, "main");
  runGit(repo, "worktree", "add", "-b", "wt-second", second, "main");
  expect(JSON.parse(textOf(await callTool(token, first))).changed).toBe(true);

  const anotherAttach = await callTool(token, second);
  expect(anotherAttach.body.result?.isError).toBe(true);
  expect(textOf(anotherAttach)).toContain("already has a worktree");
  const afterAttach = await callCreate(token, { branch: "after-attach" });
  expect(textOf(afterAttach)).toContain("already has a worktree");
  expect(runGit(repo, "branch", "--list", "after-attach").trim()).toBe("");

  // The worktree the first task uses is refused for a second task as well.
  const other = await api.tasks.create({
    projectId: project.id,
    title: "Other",
    workspace: { type: "main-worktree" },
  });
  await api.sessions.start({ taskId: other.id, kind: "claude", size: SIZE });
  const otherToken = tokenOf((await launchesOf(agents, "claude", 2))[1]!);
  const reused = await callTool(otherToken, first);
  expect(reused.body.result?.isError).toBe(true);
  expect(textOf(reused)).toContain("another task already uses");
  expect((await tasksOf(api)).find((each) => each.id === other.id)?.workspaceRevision).toBe(0);
});

test("a task that owns its worktree cannot attach or create another", async () => {
  const { repo, task } = await addTask(server, "Owned attach", "new-branch");
  const { token } = await startedClaude(task.id);
  const worktree = join(server.scratchDir, "owned-other");
  runGit(repo, "worktree", "add", "-b", "owned-other", worktree, "main");

  expect(textOf(await callTool(token, worktree))).toContain("already has a worktree");
  expect(textOf(await callCreate(token, { branch: "owned-create" }))).toContain(
    "already has a worktree",
  );
});

test("repeating the same binding changes nothing", async () => {
  const { api, repo, task } = await addTask(server, "Again", "main-worktree");
  const { token } = await startedClaude(task.id);
  const worktree = join(server.scratchDir, "again");
  runGit(repo, "worktree", "add", "-b", "again", worktree, "main");

  await callTool(token, worktree);
  const again = await callTool(token, worktree);
  expect(JSON.parse(textOf(again))).toMatchObject({
    changed: false,
    branch: "again",
    ownsWorktree: false,
  });
  expect((await tasksOf(api)).find((each) => each.id === task.id)?.workspaceRevision).toBe(1);
});

test("re-attaching the task's own worktree leaves its ownership and binding alone", async () => {
  const { api, repo, task } = await addTask(server, "Owned", "new-branch");
  expect(task).toMatchObject({ ownsWorktree: true });
  const { token } = await startedClaude(task.id);
  const worktreesBefore = runGit(repo, "worktree", "list");

  // A symlink to the same canonical directory is still a no-op.
  const alias = join(server.scratchDir, "owned-alias");
  await symlink(task.workspacePath, alias);
  const answer = await callTool(token, alias);
  expect(JSON.parse(textOf(answer))).toMatchObject({
    changed: false,
    branch: task.branch,
    ownsWorktree: true,
    workspacePath: task.workspacePath,
  });

  const listed = await tasksOf(api);
  expect(listed.find((each) => each.id === task.id)).toMatchObject({
    workspacePath: task.workspacePath,
    branch: task.branch,
    ownsWorktree: true,
    workspaceRevision: 0,
  });
  expect(runGit(repo, "worktree", "list")).toBe(worktreesBefore);
});

test("an unrelated repository, a missing directory and a scratch task are refused", async () => {
  const { api, task } = await addTask(server, "Refuse", "main-worktree");
  const { token } = await startedClaude(task.id);
  const unrelated = initUnrelated();
  const refused = await callTool(token, unrelated);
  expect(refused.body.result?.isError).toBe(true);
  expect(textOf(refused)).toContain("not a Git worktree");
  expect(textOf(await callTool(token, join(server.scratchDir, "absent")))).toContain(
    "does not exist",
  );

  // A scratch task has no project, so no worktree can be its workspace.
  const scratch = await api.tasks.create({
    projectId: null,
    title: "Scratch",
    prompt: "hello",
    agent: { kind: "claude", view: "terminal" },
    workspace: { type: "scratch" },
  });
  const launches = await launchesOf(agents, "claude", 2);
  const scratchToken = tokenOf(launches[1]!);
  const noProject = await callTool(scratchToken, unrelated);
  expect(textOf(noProject)).toContain("has no Git project");
  expect((await tasksOf(api)).find((each) => each.id === scratch.id)?.workspaceRevision).toBe(0);
  expect((await tasksOf(api)).find((each) => each.id === task.id)?.workspaceRevision).toBe(0);
});

test("another task's owned worktree cannot be attached, and the caller cannot name a task", async () => {
  const { project, repo } = await addProject(server, "owner");
  const api = await server.rpc();
  const other = await api.tasks.create({
    projectId: project.id,
    title: "Owner",
    workspace: { type: "new-branch" },
  });
  // Same project, so the refusal under test is ownership, not project membership.
  const task = await api.tasks.create({
    projectId: project.id,
    title: "Caller",
    workspace: { type: "main-worktree" },
  });
  const { token } = await startedClaude(task.id);

  const refused = await callTool(token, other.workspacePath);
  expect(textOf(refused)).toContain("another task already uses");
  expect((await tasksOf(api)).find((each) => each.id === task.id)?.workspaceRevision).toBe(0);

  // The tool takes only a path; a task id smuggled in as an extra argument changes nothing.
  const worktree = join(server.scratchDir, "caller-external");
  runGit(repo, "worktree", "add", "-b", "caller-external", worktree, "main");
  const answer = await callTool(token, worktree, { taskId: other.id });
  expect(JSON.parse(textOf(answer)).workspacePath).toBe(await realpath(worktree));
  const listed = await tasksOf(api);
  expect(listed.find((each) => each.id === other.id)?.workspacePath).toBe(other.workspacePath);
  expect(listed.find((each) => each.id === task.id)?.workspacePath).toBe(await realpath(worktree));
});

test("the token is required, cannot be reused by another session, and dies with its session", async () => {
  const { api, repo, task } = await addTask(server, "Auth", "main-worktree");
  const { session, token } = await startedClaude(task.id);
  const worktree = join(server.scratchDir, "auth");
  runGit(repo, "worktree", "add", "-b", "auth", worktree, "main");

  const unauthenticated = await fetch(mcpUrl(), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  expect(unauthenticated.status).toBe(401);
  const wrong = await callTool("not-a-real-token", worktree);
  expect(wrong.status).toBe(401);

  await api.sessions.stop({ id: session.id });
  await expect(callTool(token, worktree).then((answer) => answer.status)).resolves.toBe(401);

  // A restarted session gets a fresh registration; the previous token stays dead.
  const restarted = await api.sessions.restart({ id: session.id, size: SIZE });
  expect(restarted.state).toBe("running");
  const launches = await launchesOf(agents, "claude", 2);
  const fresh = tokenOf(launches[1]!);
  expect(fresh).not.toBe(token);
  expect((await callTool(fresh, worktree)).status).toBe(200);
});

test("a terminal codex session gets the MCP config as root overrides without the token in argv", async () => {
  const { api, task } = await addTask(server, "Codex MCP", "main-worktree");
  const session = await api.sessions.start({ taskId: task.id, kind: "codex", size: SIZE });
  await launchesOf(agents, "codex", 1);

  const expected = [
    "-c",
    `mcp_servers.corral.url=${JSON.stringify(mcpUrl())}`,
    "-c",
    'mcp_servers.corral.bearer_token_env_var="CORRAL_MCP_TOKEN"',
  ];
  const first = (await agents.launches()).find((entry) => entry.agent === "codex")!;
  expect(first.argv.slice(0, expected.length)).toEqual(expected);
  expect(first.argv.join(" ")).not.toContain(tokenOf(first));

  await api.sessions.stop({ id: session.id });
  await api.sessions.restart({ id: session.id, size: SIZE });
  await launchesOf(agents, "codex", 2);
  const resumed = (await agents.launches()).filter((entry) => entry.agent === "codex")[1]!;
  expect(resumed.argv.slice(0, expected.length)).toEqual(expected);
  expect(resumed.argv.join(" ")).not.toContain(tokenOf(resumed));
});

/** A repository that is not the task's project. */
function initUnrelated(): string {
  const repo = join(server.scratchDir, "unrelated");
  runGit(server.scratchDir, "init", "-b", "main", repo);
  writeFiles(repo, { "README.md": "unrelated\n" });
  runGit(repo, "add", "README.md");
  runGit(repo, "commit", "-m", "init");
  return repo;
}

test("the refreshed task list carries the binding to every client and across a restart", async () => {
  const { api, repo, task } = await addTask(server, "Survive", "main-worktree");
  const { token } = await startedClaude(task.id);
  const worktree = join(server.scratchDir, "survive");
  runGit(repo, "worktree", "add", "-b", "survive", worktree, "main");
  await callTool(token, worktree);

  expect((await tasksOf(api)).find((each) => each.id === task.id)).toMatchObject({
    workspacePath: await realpath(worktree),
    workspaceRevision: 1,
  });

  await server.restart();
  const after = await tasksOf(await server.rpc());
  expect(after.find((each) => each.id === task.id)).toMatchObject({
    workspacePath: await realpath(worktree),
    branch: "survive",
  });
});
