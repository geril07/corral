import { expect, test, vi } from "vite-plus/test";
import { useServer, within } from "../../test/server-fixture.ts";
import {
  DEFAULT_MODELS,
  FakeClaudeSdk,
  FakeClaudeQuery,
} from "../../test/fake-agents/fake-claude-sdk.ts";
import { addProject } from "../../test/project-fixture.ts";
import { useFakeAgents } from "../../test/fake-agents.ts";
import { ClaudeDriver, claudeChatDriver } from "../chat/claude-driver.ts";

const sdk = new FakeClaudeSdk({ models: DEFAULT_MODELS });
const live = new FakeClaudeSdk();
const server = useServer({
  modelCatalogTimeoutMs: 15000,
  claudeSdk: sdk,
  chat: {
    drivers: {
      claude: { ...claudeChatDriver, create: (launch) => new ClaudeDriver(launch, live) },
    },
  },
});
useFakeAgents();
const input = { scope: { kind: "claude" as const, profileId: null }, context: {} };

test("a saved Claude model and explicit effort reach the driver while discovery is blocked", async () => {
  sdk.setModelsFails(undefined);
  const { project } = await addProject(server);
  const api = await server.rpc();
  const request = { ...input, context: { projectId: project.id } };
  const ready = await api.models.catalog(request);
  const gate = Promise.withResolvers<typeof DEFAULT_MODELS>();
  const probe = vi
    .spyOn(FakeClaudeQuery.prototype, "supportedModels")
    .mockImplementationOnce(() => gate.promise);
  try {
    const count = sdk.queries.length;
    const saved = await api.models.catalog({ ...request, interim: true, refresh: true });
    expect(saved).toEqual({ ...ready, checking: true });
    const peer = await server.rpc();
    expect(await peer.models.catalog({ ...request, interim: true })).toEqual(saved);
    const expectedModel = { provider: null, id: "sonnet" };
    await api.tasks.create({
      projectId: project.id,
      title: "Saved model",
      workspace: { type: "main-worktree" },
      prompt: "start before discovery",
      agent: {
        kind: "claude",
        model: "sonnet",
        expectedModel,
        thinking: { model: expectedModel, level: "high" },
      },
    });
    await vi.waitFor(() => expect(live.queries).toHaveLength(1));
    await within(live.onlyQuery.whenPrompted(1), "live Claude prompt");
    expect(live.onlyQuery.options.model).toBe("sonnet");
    expect(live.onlyQuery.effortCalls).toContain("high");
    expect(sdk.queries).toHaveLength(count + 1);
    gate.resolve([]);
    expect(await peer.models.catalog(request)).toMatchObject({ status: "ready", models: [] });
    expect(live.onlyQuery.received).toHaveLength(1);
  } finally {
    gate.resolve([]);
    probe.mockRestore();
  }
});

test("Claude discovery fails without a launch and reuses its last successful list across restart", async () => {
  const api = await server.rpc();
  sdk.setModelsFails("not signed in");
  const failed = await api.models.catalog(input);
  expect(failed.status).toBe("error");
  expect(failed.models).toEqual([]);
  const failedCount = sdk.queries.length;

  sdk.setModelsFails(undefined);
  // Automatic reads back off after an error; an explicit refresh bypasses the backoff.
  expect((await api.models.catalog(input)).status).toBe("error");
  expect(sdk.queries).toHaveLength(failedCount);

  const ready = await api.models.catalog({ ...input, refresh: true });
  expect(ready.status).toBe("ready");
  expect(ready.models.map((model) => model.id)).toEqual(["default", "sonnet"]);

  sdk.setModelsFails("offline");
  const stale = await api.models.catalog({ ...input, refresh: true });
  expect(stale.status).toBe("stale");
  expect(stale.models).toEqual(ready.models);

  await server.restart();
  sdk.setModelsFails("offline");
  const resumed = await server.rpc();
  const count = sdk.queries.length;
  const saved = await resumed.models.catalog({ ...input, interim: true });
  expect(saved).toEqual({ ...ready, checking: true });
  const cached = await resumed.models.catalog(input);
  expect(cached.status).toBe("stale");
  expect(cached.models).toEqual(ready.models);
  expect(await resumed.models.catalog({ ...input, interim: true })).toEqual(cached);
  expect(sdk.queries).toHaveLength(count + 1);
  for (const failure of ["offline again", undefined]) {
    sdk.setModelsFails(failure);
    expect(await resumed.models.catalog({ ...input, refresh: true, interim: true })).toEqual({
      ...cached,
      checking: true,
    });
    const outcome = await resumed.models.catalog(input);
    expect(outcome.status).toBe(failure ? "stale" : "ready");
    expect(outcome.checking).toBeUndefined();
  }
  expect(sdk.queries).toHaveLength(count + 3);
});
