import type { ChatItem, ChatSessionState, ChatStreamMessage } from "@corral/protocol/chat";
import { ConfigState } from "@corral/protocol/config";
import { readFile } from "node:fs/promises";
import { expect, test, vi } from "vite-plus/test";
import { useFakeAgents } from "../../test/fake-agents.ts";
import { addProject } from "../../test/project-fixture.ts";
import { launchesOf, sessionsOf } from "../../test/session-helpers.ts";
import { useServer, within } from "../../test/server-fixture.ts";

const server = useServer();
const agents = useFakeAgents();

async function acpRequests(): Promise<{ method: string; params: Record<string, unknown> }[]> {
  const text = await readFile(agents.acpLog, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown> });
}

/** Reads a chat stream until the assistant's answer is visible and the turn has settled. */
async function settledAnswer(
  updates: AsyncGenerator<ChatStreamMessage>,
  text: string,
): Promise<ChatSessionState> {
  const items = new Map<string, ChatItem>();
  let state: ChatSessionState | undefined;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- a stream is read one message at a time
    const message = await updates.next();
    if (message.done) throw new Error("the chat watch ended");
    const value = message.value;
    if (value.type === "snapshot") {
      for (const entry of value.snapshot.items) items.set(entry.item.id, entry.item);
      state = value.snapshot.state;
    } else if (value.event.type === "item") {
      items.set(value.event.item.id, value.event.item);
    } else if (value.event.type === "delta") {
      const item = items.get(value.event.itemId);
      if (item?.kind === "assistant-message" || item?.kind === "reasoning") {
        items.set(item.id, { ...item, text: item.text + value.event.text });
      }
    } else if (value.event.type === "state") {
      state = value.event.state;
    }
    const answered = [...items.values()].some(
      (item) => item.kind === "assistant-message" && item.text === text && !item.streaming,
    );
    if (answered && state?.turn === "settled") return state;
  }
}

test("an antigravity chat task launches agy acp, persists its session id and streams a turn", async () => {
  const { project } = await addProject(server);
  const api = await server.rpc();
  const task = await api.tasks.create({
    projectId: project.id,
    prompt: "Say hello",
    agent: { kind: "antigravity", view: "chat" },
    workspace: { type: "main-worktree" },
  });
  const session = (await sessionsOf(api)).find(
    (candidate) => candidate.id === task.primarySessionId,
  );
  expect(session).toMatchObject({
    kind: "antigravity",
    view: "chat",
    state: "running",
    terminalId: null,
  });

  const [launch] = await launchesOf(agents, "antigravity", 1);
  expect(launch?.argv).toEqual(["acp"]);

  await expect
    .poll(async () => (await acpRequests()).some((entry) => entry.method === "session/new"), {
      timeout: 10_000,
      message: "the ACP session",
    })
    .toBe(true);
  const requests = await acpRequests();
  expect(requests.find((entry) => entry.method === "initialize")?.params).toMatchObject({
    protocolVersion: 1,
    clientInfo: { name: "corral" },
  });
  const created = requests.find((entry) => entry.method === "session/new");
  expect(created?.params["cwd"]).toBe(task.workspacePath);
  expect(created?.params["mcpServers"]).toMatchObject([
    { type: "http", name: "corral", url: expect.stringContaining("/mcp") },
  ]);

  await expect
    .poll(
      async () =>
        (await sessionsOf(api)).find((candidate) => candidate.id === session!.id)?.agentSessionId,
      { timeout: 10_000, message: "the recorded ACP session id" },
    )
    .toBe("acp-session-new");

  const updates = await api.chat.watch({ sessionId: session!.id });
  try {
    const state = await within(settledAnswer(updates, "reply:Say hello"), "the antigravity turn");
    expect(state.turn).toBe("settled");
  } finally {
    await updates.return?.();
  }

  const config = await api.config.watch();
  const first = await within(config.next(), "the config");
  await config.return?.();
  expect(
    ConfigState.parse(first.value).agents.find((agent) => agent.kind === "antigravity"),
  ).toMatchObject({ found: true, chatDriver: true });

  // Pre-launch discovery reads the same ACP config options and caches them per launch context.
  const scope = { kind: "antigravity" as const, profileId: null };
  const catalog = await api.models.catalog({ scope, context: { taskId: task.id } });
  expect(catalog.status).toBe("ready");
  expect(catalog.models.map((model) => model.id)).toEqual(["gemini-test-low", "gemini-test-high"]);
  const launches = (await agents.launches()).filter((entry) => entry.agent === "antigravity");
  const again = await api.models.catalog({ scope, context: { taskId: task.id } });
  expect(again.status).toBe("ready");
  expect((await agents.launches()).filter((entry) => entry.agent === "antigravity")).toHaveLength(
    launches.length,
  );
  // Antigravity advertises `session/close`, not `session/delete`; the discovery session is closed.
  expect((await acpRequests()).filter((entry) => entry.method === "session/close")).toHaveLength(1);
});

test("discovery closes a metadata session and trims levels the model refuses", async () => {
  vi.stubEnv("FAKE_ACP_CLOSE_ONLY", "1");
  vi.stubEnv("FAKE_ACP_PER_MODEL_LEVELS", "1");
  const { project } = await addProject(server);
  const api = await server.rpc();
  const task = await api.tasks.create({
    projectId: project.id,
    title: "Discovery close",
    agent: { kind: "antigravity", view: "chat" },
    workspace: { type: "main-worktree" },
  });
  const catalog = await api.models.catalog({
    scope: { kind: "antigravity", profileId: null },
    context: { taskId: task.id },
  });
  expect(catalog.status).toBe("ready");
  expect(catalog.models.map((model) => [model.id, model.reasoningLevels])).toEqual([
    ["gemini-test-low", ["low", "medium"]],
    ["gemini-test-high", ["low", "medium", "high"]],
  ]);
  const requests = await acpRequests();
  expect(requests.filter((entry) => entry.method === "session/close")).toHaveLength(1);
  expect(requests.filter((entry) => entry.method === "session/delete")).toHaveLength(0);
});

test("an antigravity first turn applies the chosen model and thinking before the prompt", async () => {
  const { project } = await addProject(server);
  const api = await server.rpc();
  const task = await api.tasks.create({
    projectId: project.id,
    prompt: "Say hello",
    agent: {
      kind: "antigravity",
      view: "chat",
      expectedModel: { provider: null, id: "gemini-test-high" },
      thinking: { model: { provider: null, id: "gemini-test-high" }, level: "high" },
    },
    workspace: { type: "main-worktree" },
  });
  const session = (await sessionsOf(api)).find(
    (candidate) => candidate.id === task.primarySessionId,
  );
  const updates = await api.chat.watch({ sessionId: session!.id });
  try {
    const state = await within(settledAnswer(updates, "reply:Say hello"), "the first turn");
    expect(state.model).toMatchObject({ id: "gemini-test-high" });
    expect(state.reasoning).toBe("high");
  } finally {
    await updates.return?.();
  }
  const requests = await acpRequests();
  const promptAt = requests.findIndex((entry) => entry.method === "session/prompt");
  expect(promptAt).toBeGreaterThan(0);
  const before = requests.slice(0, promptAt);
  expect(
    before.some(
      (entry) =>
        entry.method === "session/set_config_option" &&
        entry.params["configId"] === "model" &&
        entry.params["value"] === "gemini-test-high",
    ),
  ).toBe(true);
  expect(
    before.some(
      (entry) =>
        entry.method === "session/set_config_option" &&
        entry.params["configId"] === "thought_level" &&
        entry.params["value"] === "high",
    ),
  ).toBe(true);
});

test("an expected-model-only antigravity launch applies the model before the first prompt", async () => {
  const { project } = await addProject(server);
  const api = await server.rpc();
  const task = await api.tasks.create({
    projectId: project.id,
    prompt: "Say hello",
    agent: {
      kind: "antigravity",
      view: "chat",
      expectedModel: { provider: null, id: "gemini-test-high" },
    },
    workspace: { type: "main-worktree" },
  });
  const session = (await sessionsOf(api)).find(
    (candidate) => candidate.id === task.primarySessionId,
  );
  const updates = await api.chat.watch({ sessionId: session!.id });
  try {
    const state = await within(settledAnswer(updates, "reply:Say hello"), "the first turn");
    expect(state.model).toMatchObject({ id: "gemini-test-high" });
  } finally {
    await updates.return?.();
  }
});

test("a resumed antigravity session re-applies an expected-model-only launch", async () => {
  const { project } = await addProject(server);
  const api = await server.rpc();
  const task = await api.tasks.create({
    projectId: project.id,
    title: "Resume expected model",
    agent: {
      kind: "antigravity",
      view: "chat",
      expectedModel: { provider: null, id: "gemini-test-high" },
    },
    workspace: { type: "main-worktree" },
  });
  const session = (await sessionsOf(api)).find(
    (candidate) => candidate.id === task.primarySessionId,
  );
  await expect
    .poll(
      async () =>
        (await sessionsOf(api)).find((candidate) => candidate.id === session!.id)?.agentSessionId,
      { timeout: 10_000, message: "the ACP session id" },
    )
    .toBe("acp-session-new");
  await api.sessions.stop({ id: session!.id });
  const modelSetsBefore = (await acpRequests()).filter(
    (entry) =>
      entry.method === "session/set_config_option" &&
      entry.params["configId"] === "model" &&
      entry.params["value"] === "gemini-test-high",
  ).length;
  await api.sessions.restart({
    id: session!.id,
    size: { cols: 80, rows: 24 },
  });
  await expect
    .poll(
      async () =>
        (await acpRequests()).filter(
          (entry) =>
            entry.method === "session/set_config_option" &&
            entry.params["configId"] === "model" &&
            entry.params["value"] === "gemini-test-high",
        ).length,
      { timeout: 10_000, message: "the resumed model application" },
    )
    .toBeGreaterThan(modelSetsBefore);
  const updates = await api.chat.watch({ sessionId: session!.id });
  try {
    const state = await within(
      (async () => {
        await api.chat.send({
          sessionId: session!.id,
          text: "After resume",
          mode: "prompt",
        });
        return settledAnswer(updates, "reply:After resume");
      })(),
      "the resumed turn",
    );
    expect(state.model).toMatchObject({ id: "gemini-test-high" });
  } finally {
    await updates.return?.();
  }
  const requests = await acpRequests();
  const promptAt = requests.findLastIndex((entry) => entry.method === "session/prompt");
  expect(promptAt).toBeGreaterThan(0);
  expect(
    requests
      .slice(0, promptAt)
      .some(
        (entry) =>
          entry.method === "session/set_config_option" &&
          entry.params["configId"] === "model" &&
          entry.params["value"] === "gemini-test-high",
      ),
  ).toBe(true);
});

test("an ACP catalog with no configuration options is empty, not a failure", async () => {
  vi.stubEnv("FAKE_ACP_NO_CONFIG", "1");
  const { project } = await addProject(server);
  const api = await server.rpc();
  const task = await api.tasks.create({
    projectId: project.id,
    title: "No config options",
    agent: { kind: "antigravity", view: "chat" },
    workspace: { type: "main-worktree" },
  });
  const catalog = await api.models.catalog({
    scope: { kind: "antigravity", profileId: null },
    context: { taskId: task.id },
  });
  expect(catalog).toMatchObject({ status: "ready", models: [] });
});

test("an interrupted level read is partial, not a model with no levels", async () => {
  vi.stubEnv("FAKE_ACP_LEVEL_EXIT", "1");
  const { project } = await addProject(server);
  const api = await server.rpc();
  const task = await api.tasks.create({
    projectId: project.id,
    title: "Partial discovery",
    agent: { kind: "antigravity", view: "chat" },
    workspace: { type: "main-worktree" },
  });
  const catalog = await api.models.catalog({
    scope: { kind: "antigravity", profileId: null },
    context: { taskId: task.id },
  });
  expect(catalog.status).toBe("partial");
  expect(catalog.models.map((model) => model.id)).toEqual(["gemini-test-low", "gemini-test-high"]);
  expect(catalog.models.every((model) => model.reasoningLevels === undefined)).toBe(true);
});
