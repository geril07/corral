import { expect, test } from "vite-plus/test";
import { useFakeAgents } from "../../test/fake-agents.ts";
import { addTask } from "../../test/project-fixture.ts";
import { launchesOf, tuiLaunchesOf } from "../../test/session-helpers.ts";
import { useServer } from "../../test/server-fixture.ts";

const SIZE = { cols: 80, rows: 24 };

// A wildcard client bind is the shape that would leak to a LAN or tunnel if agent URLs followed it.
const server = useServer({ host: "0.0.0.0" });
const agents = useFakeAgents();

test("agent callback URLs stay on the loopback listener when the client listener is wildcarded", async () => {
  const { api, project, task } = await addTask(server, "Loopback callbacks");
  const secondTask = await api.tasks.create({
    projectId: project.id,
    title: "Loopback callbacks opencode",
    workspace: { type: "main-worktree" },
  });

  const claude = await api.sessions.start({ taskId: task.id, kind: "claude", size: SIZE });
  const claudeLaunch = (await launchesOf(agents, "claude", 1))[0]!;
  const claudeStatus = new URL(claudeLaunch.env.CORRAL_STATUS_URL!);
  expect(claudeStatus.origin).toBe(server.agentUrl);
  expect(claudeStatus.pathname).toBe(`/sessions/${claude.id}/status`);
  expect(claudeLaunch.env.CORRAL_MCP_URL).toBe(`${server.agentUrl}/mcp`);

  const opencode = await api.sessions.start({
    taskId: secondTask.id,
    kind: "opencode",
    size: SIZE,
  });
  const opencodeTui = (await tuiLaunchesOf(agents, "opencode", 1))[0]!;
  expect(opencodeTui.env.CORRAL_TUI_IDENTITY_URL).toBe(
    `${server.agentUrl}/sessions/${opencode.id}/tui-identity`,
  );

  // The client URL still names a dialable loopback address, but on its own listener and port.
  expect(new URL(server.url).hostname).toBe("127.0.0.1");
  expect(new URL(server.agentUrl).hostname).toBe("127.0.0.1");
  expect(new URL(server.agentUrl).port).not.toBe(new URL(server.url).port);
});
