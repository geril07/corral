import { Session } from "@corral/protocol/rpc";
import { expect, test } from "vite-plus/test";
import { useFakeAgents } from "../../test/fake-agents.ts";
import { addTask } from "../../test/project-fixture.ts";
import { useServer, within } from "../../test/server-fixture.ts";
import type { ChatSubagentHost } from "../chat/subagent-host.ts";

let host: ChatSubagentHost | undefined;
const server = useServer({
  chat: {
    drivers: {
      pi: {
        capabilities: {
          steer: false,
          followUp: false,
          approvals: false,
          modelSwitch: false,
          reasoningLevels: false,
        },
        args: () => [],
        create(launch) {
          host = launch.subagents;
          return {
            sessionId: launch.sessionId,
            timeline: launch.timeline,
            state: launch.timeline.state,
            closed: false,
            start() {},
            async stop() {
              launch.onExit(null);
            },
            send() {
              throw new Error("unexpected prompt");
            },
            async abort() {},
            respond() {},
            async setModel() {},
            async setReasoning() {},
          };
        },
      },
    },
  },
});
useFakeAgents();

test("sessions.watch counts each active child across origins once, even with multiple requests", async () => {
  const { api, task } = await addTask(server, "Child activity");
  const session = await api.sessions.start({
    taskId: task.id,
    kind: "pi",
    size: { cols: 80, rows: 24 },
  });
  if (!host) throw new Error("missing child host");
  const feed = await api.sessions.watch();
  async function expectCount(count: number) {
    const next = await within(feed.next(), "child activity update");
    expect(
      Session.array()
        .parse(next.value)
        .find((s) => s.id === session.id)?.activeSubagentCount,
    ).toBe(count);
  }
  try {
    await expectCount(0);
    host.open({ id: "managed", origin: "corral_managed", kind: "pi" });
    await expectCount(1);
    host.open({ id: "claude", kind: "claude" });
    await expectCount(2);
    host.open({ id: "oc", kind: "opencode", pendingRequestCount: 2 });
    await expectCount(3);
    host.finish("managed", "canceled");
    await expectCount(2);
    host.finish("claude", "failed");
    await expectCount(1);
    host.finish("oc", "completed");
    await expectCount(0);
  } finally {
    await feed.return?.();
  }
});
