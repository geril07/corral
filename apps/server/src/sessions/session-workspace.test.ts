import { chmodSync, writeFileSync } from "node:fs";
import { ConfigState } from "@corral/protocol/config";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { beforeEach, expect, test, vi } from "vite-plus/test";
import { useFakeAgents, type Launch } from "../../test/fake-agents.ts";
import { initRepo, runGit, writeFiles } from "../../test/git-repo.ts";
import { addTask } from "../../test/project-fixture.ts";
import { launchesOf, sessionsOf } from "../../test/session-helpers.ts";
import { useServer, within } from "../../test/server-fixture.ts";
import { disabledNaming } from "../naming/naming.ts";
import { ProjectStore } from "../projects/project-store.ts";
import { openDatabase } from "../storage/database.ts";
import { TaskService, type TaskSessions } from "../tasks/task-service.ts";
import { defaultTaskSettings } from "../tasks/task-settings.ts";
import { TaskStore } from "../tasks/task-store.ts";

const server = useServer();
const agents = useFakeAgents();
const SIZE = { cols: 80, rows: 24 };
const PNG_ORIGINAL = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
const PNG_ATTACHED = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x02]);

beforeEach(() => {
  vi.stubEnv("FAKE_AGENT_LOG_ENV", "CORRAL_MCP_TOKEN");
  vi.stubEnv("FAKE_CLAUDE_TRANSCRIPT", "eager");
  vi.stubEnv("GIT_AUTHOR_NAME", "Test");
  vi.stubEnv("GIT_AUTHOR_EMAIL", "test@example.com");
  vi.stubEnv("GIT_COMMITTER_NAME", "Test");
  vi.stubEnv("GIT_COMMITTER_EMAIL", "test@example.com");
});

/** Writes `settings.json` and waits until the running server has read it. */
async function configure(api: Awaited<ReturnType<typeof server.rpc>>, value: unknown) {
  const updates = await api.config.watch();
  await updates.next();
  await mkdir(server.configDir, { recursive: true });
  writeFileSync(join(server.configDir, "settings.json"), JSON.stringify(value));
  ConfigState.parse((await within(updates.next(), "the config change")).value);
}

async function tokenOf(launch: Launch): Promise<string> {
  const token = launch.envSentinels["CORRAL_MCP_TOKEN"];
  expect(token).toMatch(/^[A-Za-z0-9_-]{40,}$/);
  return token!;
}

function attach(token: string, path: string): Promise<unknown> {
  return fetch(`${server.agentUrl}/mcp`, {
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
      params: { name: "corral_attach_worktree", arguments: { path } },
    }),
  }).then(async (response) => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the test owns this JSON-RPC request
    const body = (await response.json()) as {
      result?: { content?: Array<{ text?: string }>; isError?: boolean };
    };
    expect(body.result?.isError).not.toBe(true);
    return JSON.parse(body.result?.content?.[0]?.text ?? "null");
  });
}

/** A repository with a branch checked out in a second worktree outside the task's own. */
async function withExternalWorktree(title: string) {
  const { api, repo, task } = await addTask(server, title, "main-worktree");
  const worktree = join(server.scratchDir, "attached");
  writeFiles(repo, { "src/login.ts": "from the original checkout\n" });
  writeFileSync(join(repo, "shot.png"), PNG_ORIGINAL);
  runGit(repo, "add", "src/login.ts", "shot.png");
  runGit(repo, "commit", "-m", "login");
  runGit(repo, "worktree", "add", "-b", "attached", worktree, "main");
  writeFiles(worktree, {
    "src/login.ts": "from the attached worktree\n",
    "only-in-attached.ts": "attached only\n",
  });
  writeFileSync(join(worktree, "shot.png"), PNG_ATTACHED);
  return { api, repo, task, worktree };
}

test("an attached worktree moves new sessions only; restart and a server restart keep the agent's cwd", async () => {
  const { api, repo, task, worktree } = await withExternalWorktree("Keep cwd");
  // A primary agent with the task's prompt, so the resume can be checked for a replay.
  const primary = await api.sessions.start({ taskId: task.id, kind: "claude", size: SIZE });
  const [first] = await launchesOf(agents, "claude", 1);
  await attach(await tokenOf(first!), worktree);

  // A restart resumes the same conversation in the directory it was started in.
  await api.sessions.stop({ id: primary.id });
  const restarted = await api.sessions.restart({ id: primary.id, size: SIZE });
  expect(restarted).toMatchObject({ state: "running", launchCwd: repo });
  const launches = await launchesOf(agents, "claude", 2);
  const relaunch = launches[1]!;
  expect(relaunch.cwd).toBe(repo);
  expect(relaunch.argv).toContain("--resume");

  // A new server restores the running session in the same directory, while the task stays bound.
  await server.restart();
  const restored = await launchesOf(agents, "claude", 3);
  expect(restored[2]!.cwd).toBe(repo);
  const api2 = await server.rpc();
  const updates = await api2.sessions.watch();
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the watch yields the session list
  const listed = (await within(updates.next(), "restored sessions")).value as Awaited<
    ReturnType<typeof sessionsOf>
  >;
  await updates.return?.();
  expect(listed.find((each) => each.id === primary.id)?.launchCwd).toBe(repo);
});

test("chat file links keep their original session directory after an attach", async () => {
  const { api, task, worktree } = await withExternalWorktree("Files");
  // The shell is the conversation whose link predates the attach; a separate agent session in the
  // same task performs it, because only an agent receives the tool.
  const shell = await api.sessions.start({ taskId: task.id, kind: "shell", size: SIZE });
  await api.sessions.start({ taskId: task.id, kind: "claude", size: SIZE });
  await attach(await tokenOf((await launchesOf(agents, "claude", 1))[0]!), worktree);
  const taskScope = { taskId: task.id, workspaceRevision: 1 };

  // The same relative path resolves and previews from each source's own checkout; the image bytes
  // prove the two copies are different files, not one path read twice.
  const fromSession = await api.files.read({ scope: { sessionId: shell.id }, path: "shot.png" });
  expect(fromSession.bytes).toBe(PNG_ORIGINAL.toString("base64"));
  const fromTask = await api.files.read({ scope: taskScope, path: "shot.png" });
  expect(fromTask.bytes).toBe(PNG_ATTACHED.toString("base64"));

  // A file only in the attached worktree is missing from the original conversation, not found
  // through the task binding.
  const { results } = await api.files.resolve({
    scope: { sessionId: shell.id },
    paths: ["only-in-attached.ts", "src/login.ts"],
  });
  expect(results[0]).toMatchObject({ status: "missing", requested: "only-in-attached.ts" });
  expect(results[1]).toMatchObject({ status: "ok", target: { path: "src/login.ts" } });
  const taskResults = await api.files.resolve({ scope: taskScope, paths: ["only-in-attached.ts"] });
  expect(taskResults.results[0]).toMatchObject({ status: "ok" });
});

test("preview and Open in editor use the reference's own directory", async () => {
  const { api, repo, task, worktree } = await withExternalWorktree("Editor");
  const editorPath = join(server.scratchDir, "editor");
  const log = join(server.scratchDir, "editor.log");
  writeFileSync(editorPath, `#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\n`);
  chmodSync(editorPath, 0o755);
  await configure(api, { editor: { command: `${editorPath} {file}` } });
  const agent = await api.sessions.start({ taskId: task.id, kind: "claude", size: SIZE });
  await attach(await tokenOf((await launchesOf(agents, "claude", 1))[0]!), worktree);

  const opened = await api.files.openEditor({
    scope: { sessionId: agent.id },
    path: "src/login.ts",
    size: SIZE,
  });
  const editorTerminal = (await api.terminals.list()).find((each) => each.id === opened.terminalId);
  expect(editorTerminal?.cwd).toBe(repo);
  await vi.waitFor(async () =>
    expect((await readFile(log, "utf8")).trim()).toBe(join(repo, "src/login.ts")),
  );

  const fromTask = await api.files.openEditor({
    scope: { taskId: task.id, workspaceRevision: 1 },
    path: "src/login.ts",
    size: SIZE,
  });
  const taskTerminal = (await api.terminals.list()).find((each) => each.id === fromTask.terminalId);
  expect(taskTerminal?.cwd).toBe(await realpath(worktree));
  await vi.waitFor(async () =>
    expect((await readFile(log, "utf8")).trim()).toBe(
      join(await realpath(worktree), "src/login.ts"),
    ),
  );
});

test("git writes confirmed for the old workspace are refused after an attach", async () => {
  const { api, repo, task, worktree } = await withExternalWorktree("Writes");
  const before = await api.changes.files({ id: task.id });
  expect(before.workspaceRevision).toBe(0);
  await api.sessions.start({ taskId: task.id, kind: "claude", size: SIZE });
  await attach(await tokenOf((await launchesOf(agents, "claude", 1))[0]!), worktree);

  const after = await api.changes.files({ id: task.id });
  expect(after.workspaceRevision).toBe(1);
  expect(after.files.map((file) => file.path)).toEqual(
    expect.arrayContaining(["src/login.ts", "only-in-attached.ts"]),
  );
  await expect(
    api.changes.stage({ id: task.id, workspaceRevision: 0, paths: "all", staged: true }),
  ).rejects.toMatchObject({ code: "WORKSPACE_CHANGED" });
  await expect(
    api.changes.commit({ id: task.id, workspaceRevision: 0, message: "stale" }),
  ).rejects.toMatchObject({ code: "WORKSPACE_CHANGED" });
  await expect(
    api.changes.push({
      id: task.id,
      workspaceRevision: 0,
      remote: { name: "origin", url: "file:///nowhere" },
      branch: "attached",
    }),
  ).rejects.toMatchObject({ code: "WORKSPACE_CHANGED" });
  await expect(
    api.changes.diff({ taskId: task.id, workspaceRevision: 0, path: "src/login.ts" }),
  ).rejects.toMatchObject({ code: "WORKSPACE_CHANGED" });
  await expect(api.tasks.remove({ id: task.id, workspaceRevision: 0 })).rejects.toMatchObject({
    code: "WORKSPACE_CHANGED",
  });

  // The confirmation of the new binding still writes to the attached worktree.
  await api.changes.stage({ id: task.id, workspaceRevision: 1, paths: "all", staged: true });
  const committed = await api.changes.commit({
    id: task.id,
    workspaceRevision: 1,
    message: "feat: attached",
  });
  expect(committed.sha).toMatch(/^[0-9a-f]{40}$/);
  expect(runGit(worktree, "log", "-1", "--format=%s").trim()).toBe("feat: attached");
  expect(runGit(repo, "log", "-1", "--format=%s").trim()).toBe("login");
});

test("a session revoked while its worktree is being created leaves no branch or worktree", async () => {
  const root = await mkdtemp(join(tmpdir(), "corral-create-auth-"));
  let db: DatabaseSync | undefined;
  try {
    const dataDir = join(root, "data");
    const repo = initRepo(join(root, "repo"));
    db = openDatabase(dataDir);
    const projects = new ProjectStore(db);
    projects.insert({
      id: "p",
      name: "app",
      path: repo,
      defaultBaseBranch: "main",
      pinnedAt: null,
    });
    const sessions: TaskSessions = {
      hasRunningIn: () => false,
      snoozeBlockerIn: () => null,
      removeAllIn: () => Promise.resolve(),
      closeTerminalsIn: () => Promise.resolve(),
      startPrimary: () => {
        throw new Error("a creation without an agent starts no session");
      },
      hasChatDriver: () => false,
    };
    let authorized = true;
    const tasks = new TaskService({
      dataDir,
      store: new TaskStore(db),
      projects,
      sessions,
      settings: defaultTaskSettings({ dataDir }),
      naming: disabledNaming(),
      worktree: {
        async addWorktree(repository, path, plan) {
          runGit(repository, "worktree", "add", "--", path, plan.branch);
          // The launch is gone after the worktree exists and before the row records it.
          authorized = false;
        },
      },
    });
    const task = await tasks.create({
      projectId: "p",
      title: "Revoked",
      workspace: { type: "main-worktree" },
    });

    await expect(
      tasks.createWorktree(
        { taskId: task.id, launchCwd: repo, authorized: () => authorized },
        { branch: "revoked" },
      ),
    ).rejects.toThrow("no longer active");

    expect(tasks.get(task.id)).toMatchObject({
      workspacePath: repo,
      workspaceRevision: 0,
      ownsWorktree: false,
    });
    expect(runGit(repo, "branch", "--list", "revoked").trim()).toBe("");
    expect(worktreePaths(repo)).toEqual([repo]);
  } finally {
    db?.close();
    await rm(root, { recursive: true, force: true });
  }
});

function worktreePaths(repo: string): string[] {
  return runGit(repo, "worktree", "list", "--porcelain", "-z")
    .split("\0")
    .filter((field) => field.startsWith("worktree "))
    .map((field) => field.slice("worktree ".length));
}
