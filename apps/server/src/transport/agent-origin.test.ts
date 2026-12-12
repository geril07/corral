import { expect, test } from "vite-plus/test";
import { useFakeAgents } from "../../test/fake-agents.ts";
import { addTask } from "../../test/project-fixture.ts";
import { launchesOf } from "../../test/session-helpers.ts";
import { useServer } from "../../test/server-fixture.ts";

const SIZE = { cols: 80, rows: 24 };

// A wildcard client bind is the shape that would leak to a LAN or tunnel if agent URLs followed it.
const server = useServer({ host: "0.0.0.0" });
const agents = useFakeAgents();

test("agent callback URLs stay on the loopback listener when the client listener is wildcarded", async () => {
  const { api, task } = await addTask(server, "Loopback callbacks");
  await api.sessions.start({ taskId: task.id, kind: "claude", size: SIZE });

  // The scoped MCP endpoint is the one callback a launch still learns through its environment.
  const launch = (await launchesOf(agents, "claude", 1))[0]!;
  expect(launch.env.CORRAL_MCP_URL).toBe(`${server.agentUrl}/mcp`);

  // The client URL still names a dialable loopback address, but on its own listener and port.
  expect(new URL(server.url).hostname).toBe("127.0.0.1");
  expect(new URL(server.agentUrl).hostname).toBe("127.0.0.1");
  expect(new URL(server.agentUrl).port).not.toBe(new URL(server.url).port);
});
