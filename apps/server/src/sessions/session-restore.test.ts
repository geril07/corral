import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { FAKE_BIN, useFakeAgents } from "../../test/fake-agents.ts";
import { addTask } from "../../test/project-fixture.ts";
import { useServer } from "../../test/server-fixture.ts";
import { launchesOf, sessionsOf } from "../../test/session-helpers.ts";

const server = useServer();
const agents = useFakeAgents();
const SIZE = { cols: 80, rows: 24 };
// Restarts a real server and resumes its sessions; the fixture readiness deadline is 15s.
const RESTART_TIMEOUT_MS = 20_000;

afterEach(() => vi.restoreAllMocks());

test(
  "after a server restart, a running chat session resumes by id, a shell starts fresh, and a stopped session stays stopped",
  async () => {
    const { api, project, task } = await addTask(server, "Survivors");
    const newTask = (title: string) =>
      api.tasks.create({ projectId: project.id, title, workspace: { type: "main-worktree" } });
    const shell = await api.sessions.start({ taskId: task.id, kind: "shell", size: SIZE });
    const piTask = await newTask("Survivor pi");
    const pi = await api.sessions.start({ taskId: piTask.id, kind: "pi", size: SIZE });
    const stoppedTask = await newTask("Survivor stopped");
    const stopped = await api.sessions.start({
      taskId: stoppedTask.id,
      kind: "claude",
      size: SIZE,
    });
    await launchesOf(agents, "pi", 1);
    await launchesOf(agents, "claude", 1);
    await api.sessions.stop({ id: stopped.id });
    const before = await sessionsOf(api);

    await server.restart();
    await expect
      .poll(
        async () =>
          (await sessionsOf(await server.rpc())).filter((session) => session.state === "running")
            .length,
        { timeout: RESTART_TIMEOUT_MS, message: "every restored session" },
      )
      .toBe(2);
    const restored = await sessionsOf(await server.rpc());

    expect(restored.map((session) => [session.id, session.state, session.agentSessionId])).toEqual(
      before.map((session) => [
        session.id,
        session.id === stopped.id ? "stopped" : "running",
        session.agentSessionId,
      ]),
    );
    // A chat frontend has no terminal; only the shell comes back with one, and it is a new one.
    const restoredShell = restored.find((session) => session.id === shell.id)!;
    expect(restoredShell.terminalId).not.toBeNull();
    expect(restoredShell.terminalId).not.toBe(shell.terminalId);
    expect(restored.find((session) => session.id === pi.id)?.terminalId).toBeNull();
    expect(restored.find((session) => session.id === stopped.id)?.terminalId).toBeNull();

    const terminals = await (await server.rpc()).terminals.list();
    expect(terminals.map((terminal) => [terminal.sessionId, terminal.cwd])).toEqual([
      [shell.id, shell.launchCwd],
    ]);
    expect(terminals[0]!.command).toBe("/bin/sh");

    // pi resumes the recorded conversation under the same id, in RPC mode.
    expect((await launchesOf(agents, "pi", 2, RESTART_TIMEOUT_MS))[1]!.argv).toEqual([
      "--mode",
      "rpc",
      "--session-id",
      pi.agentSessionId,
    ]);
  },
  RESTART_TIMEOUT_MS,
);

test("a restored agent gets the same CORRAL_* environment and works in its task's workspace", async () => {
  const { api, task } = await addTask(server, "Same env");
  const session = await api.sessions.start({ taskId: task.id, kind: "pi", size: SIZE });
  await launchesOf(agents, "pi", 1);

  await server.restart();

  const launches = await launchesOf(agents, "pi", 2);
  expect(launches[1]).toMatchObject({
    cwd: task.workspacePath,
    env: { CORRAL_SESSION_ID: session.id, CORRAL_TASK_ID: task.id },
  });
  const restored = (await sessionsOf(await server.rpc()))[0]!;
  expect(restored).toMatchObject({ state: "running", agentSessionId: session.agentSessionId });
});

test("a session that cannot start on restore becomes stopped, the others still start, and the server comes up", async () => {
  const { api, project, task } = await addTask(server, "Half");
  const second = await api.tasks.create({
    projectId: project.id,
    title: "Half pi",
    workspace: { type: "main-worktree" },
  });
  const claude = await api.sessions.start({ taskId: task.id, kind: "claude", size: SIZE });
  const pi = await api.sessions.start({ taskId: second.id, kind: "pi", size: SIZE });
  await launchesOf(agents, "pi", 1);
  // `claude` disappears from PATH; `pi` stays.
  const bin = await mkdtemp(join(tmpdir(), "corral-partial-path-"));
  await writeFile(join(bin, "pi"), `#!/bin/sh\nexec ${join(FAKE_BIN, "pi")} "$@"\n`, {
    mode: 0o755,
  });
  vi.stubEnv("PATH", `${bin}${delimiter}${dirname(process.execPath)}`);
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);

  await server.restart();

  const restored = await sessionsOf(await server.rpc());
  expect(restored.map((session) => [session.id, session.state])).toEqual([
    [claude.id, "stopped"],
    [pi.id, "running"],
  ]);
  expect(log).toHaveBeenCalledWith(expect.stringContaining(claude.id), expect.any(String));
  await rm(bin, { recursive: true, force: true });
});
