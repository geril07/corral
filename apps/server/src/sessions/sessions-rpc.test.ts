import { Session, Task, TerminalInfo } from "@corral/protocol/rpc";
import { workspaceMissingMessage } from "@corral/protocol/workspace";
import { mkdtemp, readFile, rm } from "node:fs/promises";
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

/** The pid of the process a terminal runs, written out by the shell itself. */
async function terminalPid(terminal: TerminalInfo): Promise<number> {
  const client = await server.attach(terminal.id);
  const file = join(server.scratchDir, `${terminal.id}.pid`);
  client.type(`echo $$ > ${file}; echo wrote-pid\n`);
  await client.waitForScreen("wrote-pid");
  return Number(await readFile(file, "utf8"));
}

test("a task terminal runs the user's shell in the task's workspace and is listed under the task", async () => {
  const { api, task } = await addTask(server, "Shell work");

  const terminal = await api.terminals.create({ taskId: task.id, size: WIDE });

  expect(terminal).toEqual({
    id: expect.any(String),
    taskId: task.id,
    command: "/bin/sh",
    args: [],
    cwd: task.workspacePath,
    size: WIDE,
    exit: null,
    label: null,
  });
  expect(await api.terminals.list()).toEqual([terminal]);
  const client = await server.attach(terminal.id);
  client.type('echo "in:$PWD:$CORRAL_TASK_ID"\n');
  await client.waitForScreen(`in:${task.workspacePath}:${task.id}`);
});

test("a task terminal in a main-worktree task starts in the repository", async () => {
  const { api, task, repo } = await addTask(server, "Look around", "main-worktree");
  const terminal = await api.terminals.create({ taskId: task.id, size: SIZE });

  expect((await api.terminals.list())[0]!.cwd).toBe(repo);
  expect(terminal.taskId).toBe(task.id);
});

test("an agent starts as chat, never as a terminal", async () => {
  const { api, task } = await addTask(server, "Agents");
  const session = await api.sessions.start({ taskId: task.id, kind: "claude", size: SIZE });

  expect(session).toMatchObject({
    kind: "claude",
    state: "running",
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
  vi.stubEnv("PATH", await mkdtemp(join(server.scratchDir, "empty-path-")));

  await expect(
    api.sessions.start({ taskId: task.id, kind: "claude", size: SIZE }),
  ).rejects.toMatchObject({
    code: "AGENT_NOT_FOUND",
    data: { command: "claude" },
  });
  expect(await sessionsOf(api)).toEqual([]);
  expect(await api.terminals.list()).toEqual([]);
});

test("an unknown task is TASK_NOT_FOUND for sessions and task terminals", async () => {
  const api = await server.rpc();
  await expect(
    api.sessions.start({ taskId: "nope", kind: "pi", size: SIZE }),
  ).rejects.toMatchObject({
    code: "TASK_NOT_FOUND",
    data: { id: "nope" },
  });
  await expect(api.terminals.create({ taskId: "nope", size: SIZE })).rejects.toMatchObject({
    code: "TASK_NOT_FOUND",
    data: { id: "nope" },
  });
});

test("creating a task terminal in a settled task makes it active and keeps existing terminals", async () => {
  const { api, task } = await addTask(server, "Settled start");
  const existing = await api.terminals.create({ taskId: task.id, size: SIZE });
  await api.tasks.setState({ id: task.id, state: "settled" });

  const started = await api.terminals.create({ taskId: task.id, size: SIZE });

  expect(started).toMatchObject({ taskId: task.id, exit: null });
  expect(await taskStateOf(api, task.id)).toBe("active");
  expect((await api.terminals.list()).map((t) => t.id)).toEqual([existing.id, started.id]);
});

test("creating a task terminal after its workspace was deleted fails immediately without leaving a terminal", async () => {
  const { api, task } = await addTask(server, "Deleted outside");
  await rm(task.workspacePath, { recursive: true, force: true });

  const sentence = workspaceMissingMessage(task.workspacePath);
  await expect(api.terminals.create({ taskId: task.id, size: SIZE })).rejects.toMatchObject({
    code: "BAD_REQUEST",
    data: { message: sentence },
  });
  expect(await api.terminals.list()).toEqual([]);
});

test("an agent is not launched when the task's workspace is gone, and its session names the path", async () => {
  const { api, task } = await addTask(server, "Agent gone");
  await rm(task.workspacePath, { recursive: true, force: true });

  const session = await api.sessions.start({ taskId: task.id, kind: "claude", size: SIZE });

  expect(session).toMatchObject({
    state: "stopped",
    launchError: workspaceMissingMessage(task.workspacePath),
  });
  expect(await agents.launches()).toEqual([]);
  expect(await api.terminals.list()).toEqual([]);
});

test("restarting a session after its workspace is deleted names the path and leaves it stopped", async () => {
  const { api, task } = await addTask(server, "Restart gone");
  const session = await api.sessions.start({ taskId: task.id, kind: "pi", size: SIZE });
  await api.sessions.stop({ id: session.id });
  await rm(task.workspacePath, { recursive: true, force: true });

  const sentence = workspaceMissingMessage(task.workspacePath);
  await expect(api.sessions.restart({ id: session.id, size: SIZE })).rejects.toMatchObject({
    code: "LAUNCH_FAILED",
    data: { kind: "pi", message: sentence },
  });

  expect(await sessionsOf(api)).toEqual([{ ...session, state: "stopped", launchError: sentence }]);
  expect(await api.terminals.list()).toEqual([]);
});

test("a task terminal cleans up automatically on any process exit (zero or non-zero)", async () => {
  const { api, task } = await addTask(server, "Exit cleanup");
  const zero = await api.terminals.create({ taskId: task.id, size: SIZE });
  const nonzero = await api.terminals.create({ taskId: task.id, size: SIZE });

  const c1 = await server.attach(zero.id);
  c1.type("exit 0\n");
  const c2 = await server.attach(nonzero.id);
  c2.type("exit 42\n");

  await expect.poll(async () => api.terminals.list(), { timeout: 10_000 }).toEqual([]);
});

test("closing a task terminal kills its process and forgets it", async () => {
  const { api, task } = await addTask(server, "Stop me");
  const terminal = await api.terminals.create({ taskId: task.id, size: SIZE });
  const pid = await terminalPid(terminal);

  await api.terminals.close({ id: terminal.id });

  expect(await api.terminals.list()).toEqual([]);
  await expect.poll(() => processExists(pid), { timeout: 10_000 }).toBe(false);
});

test("a running session cannot be restarted; an unknown one is SESSION_NOT_FOUND", async () => {
  const { api, task } = await addTask(server, "Busy");
  const session = await api.sessions.start({ taskId: task.id, kind: "pi", size: SIZE });

  await expect(api.sessions.restart({ id: session.id, size: SIZE })).rejects.toMatchObject({
    code: "ALREADY_RUNNING",
  });
  const notFound = { code: "SESSION_NOT_FOUND", data: { id: "nope" } };
  await expect(api.sessions.restart({ id: "nope", size: SIZE })).rejects.toMatchObject(notFound);
  await expect(api.sessions.stop({ id: "nope" })).rejects.toMatchObject(notFound);
  await expect(api.sessions.remove({ id: "nope" })).rejects.toMatchObject(notFound);
});

test("remove stops a running session and forgets it", async () => {
  const { api, task } = await addTask(server, "Remove me");
  const session = await api.sessions.start({ taskId: task.id, kind: "pi", size: SIZE });

  await api.sessions.remove({ id: session.id });

  expect(await sessionsOf(api)).toEqual([]);
});

test("watch yields the sessions now and after every change", async () => {
  const { api, task } = await addTask(server, "Watch");
  const updates = await api.sessions.watch();
  expect((await within(updates.next(), "initial sessions")).value).toEqual([]);

  const session = await api.sessions.start({ taskId: task.id, kind: "pi", size: SIZE });
  expect((await within(updates.next(), "started")).value).toEqual([session]);

  await api.sessions.stop({ id: session.id });
  expect((await within(updates.next(), "stopped")).value).toEqual([
    { ...session, state: "stopped" },
  ]);

  await api.sessions.remove({ id: session.id });
  expect((await within(updates.next(), "removed")).value).toEqual([]);
  await updates.return?.();
});

test("removing a task closes its terminals and kills their processes; other tasks' terminals stay", async () => {
  const { api, task, project } = await addTask(server, "Doomed");
  const survivor = await api.tasks.create({
    projectId: project.id,
    title: "Survivor",
    workspace: { type: "new-branch" },
  });
  const doomed = await api.terminals.create({ taskId: task.id, size: SIZE });
  const pid = await terminalPid(doomed);
  await api.terminals.create({ taskId: task.id, size: SIZE });
  const kept = await api.terminals.create({ taskId: survivor.id, size: SIZE });

  await api.tasks.remove({ workspaceRevision: 0, id: task.id });

  expect((await api.terminals.list()).map((terminal) => terminal.id)).toEqual([kept.id]);
  await expect.poll(() => processExists(pid), { timeout: 10_000 }).toBe(false);
});

test("a task removal refused for a dirty worktree keeps its terminals running", async () => {
  const { api, task } = await addTask(server, "Dirty");
  writeFiles(task.workspacePath, { "unsaved.txt": "x\n" });
  const terminal = await api.terminals.create({ taskId: task.id, size: SIZE });

  await expect(api.tasks.remove({ workspaceRevision: 0, id: task.id })).rejects.toMatchObject({
    code: "WORKTREE_DIRTY",
  });

  expect((await api.terminals.list()).map((t) => t.id)).toEqual([terminal.id]);
});

test("a project with a live task terminal cannot be removed; once closed it can", async () => {
  const { api, project, task } = await addTask(server, "Busy project");
  const terminal = await api.terminals.create({ taskId: task.id, size: SIZE });

  await expect(api.projects.remove({ id: project.id })).rejects.toMatchObject({
    code: "HAS_LIVE_TERMINALS",
  });
  await api.terminals.close({ id: terminal.id });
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
  const session = await api.sessions.start({ taskId: task.id, kind: "pi", size: SIZE });
  const other = await server.rpc();
  const updates = await api.sessions.watch();
  const otherUpdates = await other.sessions.watch();
  await within(updates.next(), "the sessions");
  await within(otherUpdates.next(), "the sessions on the second client");

  const renamed = await api.sessions.setLabel({ id: session.id, label: "  build  " });

  expect(renamed).toMatchObject({
    id: session.id,
    taskId: task.id,
    kind: "pi",
    state: "running",
    label: "build",
  });
  const named = [[session.id, "build"]];
  expect(labelsOf((await within(updates.next(), "the label")).value)).toEqual(named);
  expect(labelsOf((await within(otherUpdates.next(), "the label")).value)).toEqual(named);

  await api.sessions.setLabel({ id: session.id, label: "   " });

  const unlabelled = [[session.id, null]];
  expect(labelsOf((await within(updates.next(), "the reset")).value)).toEqual(unlabelled);
  expect(labelsOf((await within(otherUpdates.next(), "the reset")).value)).toEqual(unlabelled);
  await updates.return?.();
  await otherUpdates.return?.();
});

test("renaming a task terminal updates its label without restarting its process", async () => {
  const { api, task } = await addTask(server, "Stay");
  const terminal = await api.terminals.create({ taskId: task.id, size: SIZE });
  const pid = await terminalPid(terminal);

  const renamed = await api.terminals.setLabel({ id: terminal.id, label: "  reviewer  " });

  expect(renamed.label).toBe("reviewer");
  expect(processExists(pid)).toBe(true);
  expect((await api.terminals.list())[0]).toMatchObject({
    id: terminal.id,
    taskId: task.id,
    label: "reviewer",
    command: "/bin/sh",
    cwd: task.workspacePath,
  });

  const cleared = await api.terminals.setLabel({ id: terminal.id, label: "   " });
  expect(cleared.label).toBeNull();
});

test("a session label survives stop, restart, settling and a server restart", async () => {
  const { api, task } = await addTask(server, "Through");
  const session = await api.sessions.start({ taskId: task.id, kind: "pi", size: SIZE });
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

  await expect
    .poll(async () => (await sessionsOf(await server.rpc()))[0], { timeout: 10_000 })
    .toMatchObject({ id: session.id, label: "reviewer", state: "running" });
});

test("labels are validated: control characters and over-long text are refused, and an unknown session is SESSION_NOT_FOUND", async () => {
  const { api, task } = await addTask(server, "Valid");
  const session = await api.sessions.start({ taskId: task.id, kind: "pi", size: SIZE });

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
