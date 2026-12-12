import { Session, Task } from "@corral/protocol/rpc";
import { workspaceMissingMessage } from "@corral/protocol/workspace";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { z } from "zod";
import { useFakeAgents } from "../../test/fake-agents.ts";
import { writeFiles } from "../../test/git-repo.ts";
import { addTask } from "../../test/project-fixture.ts";
import { launchesOf, processExists, sessionsOf } from "../../test/session-helpers.ts";
import { useServer, within } from "../../test/server-fixture.ts";

const server = useServer();
const agents = useFakeAgents();
const SIZE = { cols: 80, rows: 24 };
// Wide enough that a worktree path does not wrap on screen.
const WIDE = { cols: 300, rows: 24 };
// Native frontend startup and the shared fixture deadline must fit the test's own budget.
vi.setConfig({ testTimeout: 20_000 });

/** The task's state in the watched feed, which is what the sidebar, board and header read. */
async function taskStateOf(
  api: Awaited<ReturnType<typeof server.rpc>>,
  taskId: string,
): Promise<Task["state"] | undefined> {
  const updates = await api.tasks.watch();
  const first = await updates.next();
  await updates.return?.();
  return z
    .array(Task)
    .parse(first.value)
    .find((task) => task.id === taskId)?.state;
}

/** The pid of the process a shell session runs, written out by the shell itself. */
async function shellPid(session: Session): Promise<number> {
  const client = await server.attach(session.terminalId!);
  const file = join(server.scratchDir, `${session.id}.pid`);
  client.type(`echo $$ > ${file}; echo wrote-pid\n`);
  await client.waitForScreen("wrote-pid");
  return Number(await readFile(file, "utf8"));
}

test("a shell session runs the user's shell in the task's workspace and is listed with its terminal", async () => {
  const { api, task } = await addTask(server, "Shell work");

  const session = await api.sessions.start({ taskId: task.id, kind: "shell", size: WIDE });

  expect(session).toMatchObject({
    taskId: task.id,
    kind: "shell",
    agentSessionId: null,
    state: "running",
    terminalId: expect.any(String),
  });
  expect(await api.terminals.list()).toEqual([
    {
      id: session.terminalId,
      taskId: task.id,
      sessionId: session.id,
      command: "/bin/sh",
      args: [],
      cwd: task.workspacePath,
      size: WIDE,
      exit: null,
      label: null,
    },
  ]);
  const client = await server.attach(session.terminalId!);
  client.type('echo "in:$PWD:$CORRAL_SESSION_ID:$CORRAL_TASK_ID"\n');
  await client.waitForScreen(`in:${task.workspacePath}:${session.id}:${task.id}`);
});

test("a session in a main-worktree task starts in the repository", async () => {
  const { api, task, repo } = await addTask(server, "Look around", "main-worktree");
  const session = await api.sessions.start({ taskId: task.id, kind: "shell", size: SIZE });

  expect((await api.terminals.list())[0]!.cwd).toBe(repo);
  expect(session.taskId).toBe(task.id);
});

test("an agent starts as chat, never as a terminal", async () => {
  const { api, task } = await addTask(server, "Agents");
  const session = await api.sessions.start({ taskId: task.id, kind: "claude", size: SIZE });

  expect(session).toMatchObject({
    kind: "claude",
    state: "running",
    terminalId: null,
    agentSessionId: expect.any(String),
  });
  expect(await api.terminals.list()).toEqual([]);
  expect((await launchesOf(agents, "claude", 1))[0]!.cwd).toBe(task.workspacePath);
});

test("a second agent session on one task is refused", async () => {
  const { api, task } = await addTask(server, "One agent");
  const session = await api.sessions.start({ taskId: task.id, kind: "pi", size: SIZE });

  await expect(
    api.sessions.start({ taskId: task.id, kind: "claude", size: SIZE }),
  ).rejects.toMatchObject({
    code: "TASK_AGENT_EXISTS",
    data: { taskId: task.id, sessionId: session.id },
  });
});

test("an agent that is not on PATH fails with AGENT_NOT_FOUND and leaves nothing behind", async () => {
  const { api, task } = await addTask(server, "Missing");
  vi.stubEnv("PATH", await mkdtemp(join(tmpdir(), "corral-empty-path-")));

  await expect(
    api.sessions.start({ taskId: task.id, kind: "claude", size: SIZE }),
  ).rejects.toMatchObject({
    code: "AGENT_NOT_FOUND",
    data: { command: "claude" },
  });
  expect(await sessionsOf(api)).toEqual([]);
  expect(await api.terminals.list()).toEqual([]);
});

test("an unknown task is TASK_NOT_FOUND", async () => {
  const api = await server.rpc();
  await expect(
    api.sessions.start({ taskId: "nope", kind: "shell", size: SIZE }),
  ).rejects.toMatchObject({
    code: "TASK_NOT_FOUND",
    data: { id: "nope" },
  });
});

test("starting a shell in a settled task makes it active and starts it", async () => {
  const { api, task } = await addTask(server, "Settled start");
  const existing = await api.sessions.start({ taskId: task.id, kind: "shell", size: SIZE });
  await api.tasks.setState({ id: task.id, state: "settled" });

  const started = await api.sessions.start({ taskId: task.id, kind: "shell", size: SIZE });

  expect(started).toMatchObject({ kind: "shell", state: "running" });
  expect(await taskStateOf(api, task.id)).toBe("active");
  // The session that was already running was never stopped, so it keeps its terminal.
  expect(await sessionsOf(api)).toEqual([
    expect.objectContaining({ id: existing.id, state: "running", terminalId: existing.terminalId }),
    expect.objectContaining({ id: started.id, state: "running" }),
  ]);
});

test("a shell started after its workspace was deleted outside keeps a stopped pane that names the path", async () => {
  const { api, task } = await addTask(server, "Deleted outside");
  await rm(task.workspacePath, { recursive: true, force: true });

  const session = await api.sessions.start({ taskId: task.id, kind: "shell", size: SIZE });

  const sentence = workspaceMissingMessage(task.workspacePath);
  // Kept rather than thrown, so the pane has a session to show the sentence on; no terminal was
  // created, so there is no raw `chdir(2)` line and no fake shell to attach to.
  expect(session).toMatchObject({ state: "stopped", terminalId: null, launchError: sentence });
  expect(await api.terminals.list()).toEqual([]);
  expect(await sessionsOf(api)).toEqual([session]);
});

test("an agent is not launched when the task's workspace is gone, and its session names the path", async () => {
  const { api, task } = await addTask(server, "Agent gone");
  await rm(task.workspacePath, { recursive: true, force: true });

  const session = await api.sessions.start({ taskId: task.id, kind: "claude", size: SIZE });

  expect(session).toMatchObject({
    state: "stopped",
    terminalId: null,
    launchError: workspaceMissingMessage(task.workspacePath),
  });
  expect(await agents.launches()).toEqual([]);
  expect(await api.terminals.list()).toEqual([]);
});

test("restarting a session after its workspace is deleted names the path and leaves it stopped", async () => {
  const { api, task } = await addTask(server, "Restart gone");
  const session = await api.sessions.start({ taskId: task.id, kind: "shell", size: SIZE });
  await api.sessions.stop({ id: session.id });
  await rm(task.workspacePath, { recursive: true, force: true });

  const sentence = workspaceMissingMessage(task.workspacePath);
  await expect(api.sessions.restart({ id: session.id, size: SIZE })).rejects.toMatchObject({
    code: "LAUNCH_FAILED",
    data: { kind: "shell", message: sentence },
  });

  expect(await sessionsOf(api)).toEqual([
    { ...session, state: "stopped", terminalId: null, launchError: sentence },
  ]);
  expect(await api.terminals.list()).toEqual([]);
});

test("stop kills the process, closes the terminal and leaves a stopped session without one", async () => {
  const { api, task } = await addTask(server, "Stop me");
  const session = await api.sessions.start({ taskId: task.id, kind: "shell", size: SIZE });
  const pid = await shellPid(session);

  const stopped = await api.sessions.stop({ id: session.id });

  expect(stopped).toMatchObject({ id: session.id, state: "stopped", terminalId: null });
  expect(await api.terminals.list()).toEqual([]);
  await expect.poll(() => processExists(pid), { timeout: 10_000 }).toBe(false);
});

test("a running session cannot be restarted; an unknown one is SESSION_NOT_FOUND", async () => {
  const { api, task } = await addTask(server, "Busy");
  const session = await api.sessions.start({ taskId: task.id, kind: "shell", size: SIZE });

  await expect(api.sessions.restart({ id: session.id, size: SIZE })).rejects.toMatchObject({
    code: "ALREADY_RUNNING",
  });
  const notFound = { code: "SESSION_NOT_FOUND", data: { id: "nope" } };
  await expect(api.sessions.restart({ id: "nope", size: SIZE })).rejects.toMatchObject(notFound);
  await expect(api.sessions.stop({ id: "nope" })).rejects.toMatchObject(notFound);
  await expect(api.sessions.remove({ id: "nope" })).rejects.toMatchObject(notFound);
});

test("a stopped shell starts again fresh in a new terminal", async () => {
  const { api, task } = await addTask(server, "Shell again");
  const session = await api.sessions.start({ taskId: task.id, kind: "shell", size: SIZE });
  await api.sessions.stop({ id: session.id });

  const restarted = await api.sessions.restart({ id: session.id, size: SIZE });

  expect(restarted).toMatchObject({ id: session.id, agentSessionId: null, state: "running" });
  expect(restarted.terminalId).not.toBe(session.terminalId);
  expect((await api.terminals.list()).map((terminal) => terminal.id)).toEqual([
    restarted.terminalId,
  ]);
});

test("remove stops a running session, kills its process and forgets it", async () => {
  const { api, task } = await addTask(server, "Remove me");
  const session = await api.sessions.start({ taskId: task.id, kind: "shell", size: SIZE });
  const pid = await shellPid(session);
  const other = await api.sessions.start({ taskId: task.id, kind: "shell", size: SIZE });

  await api.sessions.remove({ id: session.id });

  const listed = await sessionsOf(api);
  expect(listed.map((entry) => entry.id)).toEqual([other.id]);
  expect((await api.terminals.list()).map((terminal) => terminal.id)).toEqual([other.terminalId]);
  await expect.poll(() => processExists(pid), { timeout: 10_000 }).toBe(false);
});

test("closing a session's terminal stops the session; other terminals close as before", async () => {
  const { api, task } = await addTask(server, "Close");
  const session = await api.sessions.start({ taskId: task.id, kind: "shell", size: SIZE });
  const loose = await server.createTerminal();

  await api.terminals.close({ id: session.terminalId! });
  await api.terminals.close({ id: loose.id });

  const listed = await sessionsOf(api);
  expect(listed).toEqual([{ ...session, state: "stopped", terminalId: null }]);
  expect(await api.terminals.list()).toEqual([]);
  await expect(api.terminals.close({ id: loose.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("watch yields the sessions now and after every change", async () => {
  const { api, task } = await addTask(server, "Watch");
  const updates = await api.sessions.watch();
  expect((await within(updates.next(), "initial sessions")).value).toEqual([]);

  const session = await api.sessions.start({ taskId: task.id, kind: "shell", size: SIZE });
  expect((await within(updates.next(), "started")).value).toEqual([session]);

  await api.sessions.stop({ id: session.id });
  expect((await within(updates.next(), "stopped")).value).toEqual([
    { ...session, state: "stopped", terminalId: null },
  ]);

  await api.sessions.remove({ id: session.id });
  expect((await within(updates.next(), "removed")).value).toEqual([]);
  await updates.return?.();
});

test("removing a task stops its sessions and kills their processes; other tasks' sessions stay", async () => {
  const { api, task, project } = await addTask(server, "Doomed");
  const survivor = await api.tasks.create({
    projectId: project.id,
    title: "Survivor",
    workspace: { type: "new-branch" },
  });
  const doomed = await api.sessions.start({ taskId: task.id, kind: "shell", size: SIZE });
  const pid = await shellPid(doomed);
  await api.sessions.start({ taskId: task.id, kind: "shell", size: SIZE });
  const kept = await api.sessions.start({ taskId: survivor.id, kind: "shell", size: SIZE });

  await api.tasks.remove({ workspaceRevision: 0, id: task.id });

  const listed = await sessionsOf(api);
  expect(listed.map((session) => session.id)).toEqual([kept.id]);
  expect((await api.terminals.list()).map((terminal) => terminal.id)).toEqual([kept.terminalId]);
  await expect.poll(() => processExists(pid), { timeout: 10_000 }).toBe(false);
});

test("a task removal refused for a dirty worktree keeps its sessions running", async () => {
  const { api, task } = await addTask(server, "Dirty");
  writeFiles(task.workspacePath, { "unsaved.txt": "x\n" });
  const session = await api.sessions.start({ taskId: task.id, kind: "shell", size: SIZE });

  await expect(api.tasks.remove({ workspaceRevision: 0, id: task.id })).rejects.toMatchObject({
    code: "WORKTREE_DIRTY",
  });

  const listed = await sessionsOf(api);
  expect(listed).toEqual([session]);
  expect(await api.terminals.list()).toHaveLength(1);
});

test("a project with a running session cannot be removed; once the session is stopped it can, and takes its sessions along", async () => {
  const { api, project, task } = await addTask(server, "Busy project");
  const session = await api.sessions.start({ taskId: task.id, kind: "shell", size: SIZE });

  await expect(api.projects.remove({ id: project.id })).rejects.toMatchObject({
    code: "HAS_LIVE_TERMINALS",
  });
  await api.sessions.stop({ id: session.id });
  await api.projects.remove({ id: project.id });

  expect(await sessionsOf(api)).toEqual([]);
  expect(await api.terminals.list()).toEqual([]);
});

const labelsOf = (value: unknown) =>
  z
    .array(Session)
    .parse(value)
    .map((session) => [session.id, session.label ?? null]);

test("a label names a session on every client, and clearing it brings the natural label back", async () => {
  const { api, task } = await addTask(server, "Named");
  const first = await api.sessions.start({ taskId: task.id, kind: "shell", size: SIZE });
  const second = await api.sessions.start({ taskId: task.id, kind: "shell", size: SIZE });
  const other = await server.rpc();
  const updates = await api.sessions.watch();
  const otherUpdates = await other.sessions.watch();
  await within(updates.next(), "the sessions");
  await within(otherUpdates.next(), "the sessions on the second client");

  const renamed = await api.sessions.setLabel({ id: second.id, label: "  build  " });

  expect(renamed).toMatchObject({
    id: second.id,
    taskId: task.id,
    kind: "shell",
    terminalId: second.terminalId,
    state: "running",
    label: "build",
  });
  const named = [
    [first.id, null],
    [second.id, "build"],
  ];
  expect(labelsOf((await within(updates.next(), "the label")).value)).toEqual(named);
  expect(labelsOf((await within(otherUpdates.next(), "the label")).value)).toEqual(named);

  await api.sessions.setLabel({ id: second.id, label: "   " });

  const unlabelled = [
    [first.id, null],
    [second.id, null],
  ];
  expect(labelsOf((await within(updates.next(), "the reset")).value)).toEqual(unlabelled);
  expect(labelsOf((await within(otherUpdates.next(), "the reset")).value)).toEqual(unlabelled);
  await updates.return?.();
  await otherUpdates.return?.();
});

test("renaming a session restarts neither its process nor its conversation", async () => {
  const { api, task } = await addTask(server, "Stay");
  const session = await api.sessions.start({ taskId: task.id, kind: "shell", size: SIZE });
  const pid = await shellPid(session);

  await api.sessions.setLabel({ id: session.id, label: "reviewer" });

  expect(processExists(pid)).toBe(true);
  expect((await api.terminals.list())[0]).toMatchObject({
    id: session.terminalId,
    command: "/bin/sh",
    cwd: task.workspacePath,
  });
});

test("a label survives stop, restart, settling and a server restart", async () => {
  const { api, task } = await addTask(server, "Through");
  const session = await api.sessions.start({ taskId: task.id, kind: "shell", size: SIZE });
  await api.sessions.setLabel({ id: session.id, label: "reviewer" });

  expect(await api.sessions.stop({ id: session.id })).toMatchObject({
    label: "reviewer",
    state: "stopped",
  });
  expect(await api.sessions.restart({ id: session.id, size: SIZE })).toMatchObject({
    label: "reviewer",
    state: "running",
  });

  await api.tasks.setState({ id: task.id, state: "settled" });
  expect((await sessionsOf(api))[0]!.label).toBe("reviewer");
  await api.tasks.setState({ id: task.id, state: "active" });
  expect((await sessionsOf(api))[0]!.label).toBe("reviewer");

  await server.restart();

  expect(await sessionsOf(await server.rpc())).toMatchObject([
    { id: session.id, label: "reviewer", state: "running" },
  ]);
});

test("labels are validated: control characters and over-long text are refused, and an unknown session is SESSION_NOT_FOUND", async () => {
  const { api, task } = await addTask(server, "Valid");
  const session = await api.sessions.start({ taskId: task.id, kind: "shell", size: SIZE });

  await expect(api.sessions.setLabel({ id: "nope", label: "x" })).rejects.toMatchObject({
    code: "SESSION_NOT_FOUND",
    data: { id: "nope" },
  });
  const badRequest = { code: "BAD_REQUEST" };
  await expect(
    api.sessions.setLabel({ id: session.id, label: "two\nlines" }),
  ).rejects.toMatchObject(badRequest);
  await expect(
    api.sessions.setLabel({ id: session.id, label: "bell\u0007" }),
  ).rejects.toMatchObject(badRequest);
  await expect(
    api.sessions.setLabel({ id: session.id, label: "x".repeat(81) }),
  ).rejects.toMatchObject(badRequest);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the wire refuses a label that is not a string
  const notAString = api.sessions.setLabel({ id: session.id, label: 7 as unknown as string });
  await expect(notAString).rejects.toMatchObject(badRequest);

  expect((await sessionsOf(api))[0]!.label ?? null).toBeNull();
});

test("a session's terminal is named through its session, not as a loose terminal", async () => {
  const { api, task } = await addTask(server, "Owned");
  const session = await api.sessions.start({ taskId: task.id, kind: "shell", size: SIZE });

  await expect(
    api.terminals.setLabel({ id: session.terminalId!, label: "x" }),
  ).rejects.toMatchObject({ code: "NOT_A_LOOSE_TERMINAL" });

  expect((await api.terminals.list())[0]!.label).toBeNull();
});

test("chat reports the pi driver and refuses an unknown session with SESSION_NOT_FOUND", async () => {
  const { api } = await addTask(server, "Chat refusal");

  // A build fact: the driver list comes from the server, not from a client-side agent check. The
  // record's full shape is pinned in `chat-rpc.test.ts`; here only that it answers with the kind.
  expect(await api.chat.capabilities()).toEqual({
    drivers: [
      expect.objectContaining({ kind: "claude" }),
      expect.objectContaining({ kind: "pi" }),
      expect.objectContaining({ kind: "opencode" }),
      expect.objectContaining({ kind: "antigravity" }),
      expect.objectContaining({ kind: "acp" }),
    ],
  });

  await expect(api.chat.watch({ sessionId: "missing" })).rejects.toMatchObject({
    code: "SESSION_NOT_FOUND",
    data: { id: "missing" },
  });
});
