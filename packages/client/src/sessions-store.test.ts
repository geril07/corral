import { expect, test, vi } from "vite-plus/test";
import { taskStatus } from "./agent-status.ts";
import { buildBoard } from "./board.ts";
import { describeError } from "./rpc-errors.ts";
import { buildWorkspaceTree, currentEntry, resolveSelection } from "./workspace-tree.ts";
import { eventually, useServer } from "../test/server-fixture.ts";

const server = useServer();
const SIZE = { cols: 80, rows: 24 };

async function clientWithTask() {
  const client = await server.connected();
  const { api } = client.connection;
  const project = await api.projects.add({ path: server.repo() });
  const task = await api.tasks.create({
    projectId: project.id,
    title: "Work",
    workspace: { type: "new-branch" },
  });
  return { client, api, task };
}

const treeOf = (client: Awaited<ReturnType<typeof clientWithTask>>["client"]) =>
  buildWorkspaceTree(
    client.projects.getSnapshot().projects,
    client.tasks.getSnapshot().tasks,
    client.sessions.getSnapshot().sessions,
    client.terminals.getSnapshot().terminals,
  );

test("the list starts unloaded, then follows start, stop, restart and remove", async () => {
  const client = await server.connected();
  expect(client.sessions.getSnapshot()).toEqual({ loaded: false, sessions: [] });
  await eventually(() => expect(client.sessions.getSnapshot().loaded).toBe(true));
  const { api, task } = await clientWithTask();

  const started = await api.sessions.start({ taskId: task.id, kind: "shell", size: SIZE });
  await eventually(() => expect(client.sessions.getSnapshot().sessions).toEqual([started]));
  expect(started).toMatchObject({ kind: "shell", state: "running" });
  expect(started.terminalId).not.toBeNull();

  const stopped = await api.sessions.stop({ id: started.id });
  await eventually(() => expect(client.sessions.getSnapshot().sessions).toEqual([stopped]));
  expect(stopped).toMatchObject({ state: "stopped", terminalId: null });

  const restarted = await api.sessions.restart({ id: started.id, size: SIZE });
  await eventually(() => expect(client.sessions.getSnapshot().sessions).toEqual([restarted]));
  expect(restarted).toMatchObject({ state: "running", agentSessionId: null });
  expect(restarted.terminalId).not.toBe(started.terminalId);

  await api.sessions.remove({ id: started.id });
  await eventually(() => expect(client.sessions.getSnapshot().sessions).toEqual([]));
});

test("the tree puts a session under its task with its terminal, and a stopped one without", async () => {
  const { client, api, task } = await clientWithTask();
  const shell = await api.sessions.start({ taskId: task.id, kind: "shell", size: SIZE });
  const agent = await api.sessions.start({ taskId: task.id, kind: "pi", size: SIZE });
  await api.sessions.stop({ id: agent.id });

  await eventually(() => {
    const entries = treeOf(client).projects[0]?.active[0]?.sessions ?? [];
    expect(entries.map((entry) => [entry.session.kind, entry.session.state])).toEqual([
      ["shell", "running"],
      ["pi", "stopped"],
    ]);
    expect(entries.map((entry) => entry.terminal?.id)).toEqual([shell.terminalId, undefined]);
  });
  const tree = treeOf(client);
  expect(resolveSelection(tree, { taskId: task.id, entryId: agent.id })).toMatchObject({
    entryId: agent.id,
  });
  expect(currentEntry(tree, resolveSelection(tree, {}))).toMatchObject({ id: shell.id });
  expect(tree.loose).toEqual([]);

  await api.tasks.remove({ id: task.id, workspaceRevision: task.workspaceRevision });
  await eventually(() => {
    expect(client.sessions.getSnapshot().sessions).toEqual([]);
    expect(client.terminals.getSnapshot().terminals).toEqual([]);
  });
});

test("closing a session's terminal stops the session, and a process that ends by itself leaves it stopped", async () => {
  const { client, api, task } = await clientWithTask();
  const first = await api.sessions.start({ taskId: task.id, kind: "shell", size: SIZE });
  await api.terminals.close({ id: first.terminalId! });
  await eventually(() =>
    expect(client.sessions.getSnapshot().sessions).toMatchObject([
      { id: first.id, state: "stopped", terminalId: null },
    ]),
  );

  const second = await api.sessions.start({ taskId: task.id, kind: "shell", size: SIZE });
  const { stream } = await server.attachConnected(client, second.terminalId!);
  stream.input("exit 0\n");
  await eventually(() =>
    expect(
      client.sessions.getSnapshot().sessions.find((session) => session.id === second.id)?.state,
    ).toBe("stopped"),
  );
  // The exited terminal stays listed, so the tree can still show the session's last screen.
  const entry = treeOf(client).projects[0]?.active[0]?.sessions.find((e) => e.id === second.id);
  expect(entry?.terminal?.exit).toEqual({ exitCode: 0 });
});

test("a missing agent and a stale session are explained", async () => {
  const { api, task } = await clientWithTask();
  vi.stubEnv("PATH", "/nonexistent");

  const missing = await api.sessions.start({ taskId: task.id, kind: "claude", size: SIZE }).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(describeError(missing)).toBe("claude was not found on the server's PATH.");

  const stale = await api.sessions.stop({ id: "nope" }).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(describeError(stale)).toBe("This session no longer exists.");
});

test("what an agent reports reaches the session, the task's status and the board, and done outlives the agent", async () => {
  vi.stubEnv("FAKE_PI_RPC_DIALOG", "none");
  const { client, api, task } = await clientWithTask();
  const agentTask = await api.tasks.create({
    projectId: task.projectId,
    prompt: "hello",
    agent: { kind: "pi" },
    workspace: { type: "main-worktree" },
  });
  const agentId = agentTask.primarySessionId!;
  const shell = await api.sessions.start({ taskId: agentTask.id, kind: "shell", size: SIZE });
  const statusOf = (id: string) =>
    client.sessions.getSnapshot().sessions.find((session) => session.id === id)?.status;
  expect(shell.status).toBeNull();

  // The fake pi settles the task's first turn and reports it as done over its driver's protocol.
  await eventually(() => expect(statusOf(agentId)).toMatchObject({ state: "done" }));
  expect(statusOf(shell.id)).toBeNull();
  const node = treeOf(client)
    .projects.flatMap((project) => project.active)
    .find((candidate) => candidate.task.id === agentTask.id)!;
  const sessions = node.sessions.map((entry) => entry.session);
  expect(taskStatus(sessions)).toMatchObject({ sessionId: agentId, status: { state: "done" } });
  expect(buildBoard(treeOf(client)).find((row) => row.task.id === agentTask.id)).toMatchObject({
    sessionId: agentId,
  });

  // Stopping the frontend keeps the verdict it reported.
  await api.sessions.stop({ id: agentId });
  await eventually(() =>
    expect(
      client.sessions.getSnapshot().sessions.find((session) => session.id === agentId)?.state,
    ).toBe("stopped"),
  );
  expect(statusOf(agentId)).toMatchObject({ state: "done" });
  expect(
    buildBoard(treeOf(client)).find((row) => row.task.id === agentTask.id)?.status?.state,
  ).toBe("done");
});
