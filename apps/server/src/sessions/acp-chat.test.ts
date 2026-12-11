import type { ChatItem, ChatSessionState, ChatStreamMessage } from "@corral/protocol/chat";
import { ConfigState } from "@corral/protocol/config";
import type { Session } from "@corral/protocol/rpc";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { useFakeAgents } from "../../test/fake-agents.ts";
import { addProject } from "../../test/project-fixture.ts";
import { launchesOf, sessionsOf } from "../../test/session-helpers.ts";
import { useServer, within } from "../../test/server-fixture.ts";

const server = useServer();
const agents = useFakeAgents();

const ACP_SCRIPT = join(import.meta.dirname, "../../test/fake-agents/acp-agent.mjs");
const AGENT = {
  label: "My ACP Agent",
  command: process.execPath,
  args: [ACP_SCRIPT],
};

type Api = Awaited<ReturnType<typeof server.rpc>>;

async function configureAcp(api: Api, definitions: Record<string, object> = { "my-acp": AGENT }) {
  await mkdir(server.configDir, { recursive: true });
  await writeFile(
    join(server.configDir, "settings.json"),
    JSON.stringify({ acpAgents: definitions }),
  );
  // The watcher debounces the write; its own state is the fact the server launches from.
  await expect
    .poll(
      async () => {
        const updates = await api.config.watch();
        const first = ConfigState.parse((await within(updates.next(), "the config")).value);
        await updates.return?.();
        return Object.keys(first.config.acpAgents);
      },
      { timeout: 5_000, message: "the ACP config" },
    )
    .toEqual(Object.keys(definitions));
}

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
  predicate: (item: ChatItem) => boolean,
): Promise<{ state: ChatSessionState; items: ChatItem[] }> {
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
    const visible = [...items.values()].some(predicate);
    if (visible && state?.turn === "settled") return { state, items: [...items.values()] };
  }
}

const isAnswer =
  (text: string) =>
  (item: ChatItem): boolean =>
    item.kind === "assistant-message" && item.text === text && !item.streaming;

const sessionOf = async (api: Api, id: string) =>
  (await sessionsOf(api)).find((candidate) => candidate.id === id);

test("a configured ACP agent runs a chat turn, streams models and keeps its session id", async () => {
  const { project } = await addProject(server);
  const api = await server.rpc();
  await configureAcp(api);

  const task = await api.tasks.create({
    projectId: project.id,
    prompt: "Say hello",
    agent: { kind: "acp", acpAgentId: "my-acp" },
    workspace: { type: "main-worktree" },
  });
  const session = (await sessionOf(api, task.primarySessionId!)) as Session;
  expect(session).toMatchObject({
    kind: "acp",
    view: "chat",
    state: "running",
    terminalId: null,
    acpAgentId: "my-acp",
  });
  expect(session.launch).toMatchObject({ kind: "acp", acpAgentId: "my-acp", env: [] });

  const [launch] = await launchesOf(agents, "antigravity", 1);
  expect(launch?.argv).toEqual([]);
  expect(launch?.cwd).toBe(task.workspacePath);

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
    .poll(async () => (await sessionOf(api, session.id))?.agentSessionId, {
      timeout: 10_000,
      message: "the recorded ACP session id",
    })
    .toBe("acp-session-new");

  const updates = await api.chat.watch({ sessionId: session.id });
  try {
    const { state } = await within(
      settledAnswer(updates, isAnswer("reply:Say hello")),
      "the ACP turn",
    );
    expect(state.turn).toBe("settled");
    expect(state.models.map((model) => model.id)).toEqual(["gemini-test-low", "gemini-test-high"]);
    expect(state.reasoningLevels).toEqual(["low", "medium", "high"]);
  } finally {
    await updates.return?.();
  }
});

test("an ACP agent receives its environment references, and the session stores names only", async () => {
  const { project } = await addProject(server);
  const api = await server.rpc();
  vi.stubEnv("ACP_TOKEN_SOURCE", "acp-sentinel-value");
  await configureAcp(api, {
    "my-acp": {
      ...AGENT,
      env: [{ targetName: "ACP_TOKEN", fromEnv: "ACP_TOKEN_SOURCE" }],
    },
  });
  const task = await api.tasks.create({
    projectId: project.id,
    prompt: "env",
    agent: { kind: "acp", acpAgentId: "my-acp" },
    workspace: { type: "main-worktree" },
  });
  const session = (await sessionOf(api, task.primarySessionId!)) as Session;

  const [launch] = await launchesOf(agents, "antigravity", 1);
  expect(launch?.env.ACP_TOKEN).toBe("acp-sentinel-value");
  expect(session.launch?.env).toEqual([{ targetName: "ACP_TOKEN", fromEnv: "ACP_TOKEN_SOURCE" }]);
  expect(JSON.stringify(session)).not.toContain("acp-sentinel-value");
});

test("an ACP permission request reaches the client and its answer reaches the agent", async () => {
  const { project } = await addProject(server);
  const api = await server.rpc();
  await configureAcp(api);
  const task = await api.tasks.create({
    projectId: project.id,
    prompt: "wait",
    agent: { kind: "acp", acpAgentId: "my-acp" },
    workspace: { type: "main-worktree" },
  });
  const session = (await sessionOf(api, task.primarySessionId!)) as Session;
  const updates = await api.chat.watch({ sessionId: session.id });
  try {
    await within(settledAnswer(updates, isAnswer("reply:wait")), "the first turn");
  } finally {
    await updates.return?.();
  }

  await api.chat.send({ sessionId: session.id, text: "permission please", mode: "prompt" });
  let request: ChatItem | undefined;
  await expect
    .poll(
      async () => {
        const history = await api.chat.history({ sessionId: session.id });
        request = history.items
          .map((entry) => entry.item)
          .find((item) => item.kind === "user-request");
        return request?.kind === "user-request" ? request.status : undefined;
      },
      { timeout: 10_000, message: "the permission request" },
    )
    .toBe("pending");
  if (request?.kind !== "user-request") throw new Error("no permission request");
  expect(request.options.map((option) => option.value)).toEqual(["allow-once", "deny-once"]);
  await api.chat.respond({ sessionId: session.id, requestId: request.id, value: "allow-once" });
  await expect
    .poll(
      async () => {
        const history = await api.chat.history({ sessionId: session.id });
        const answered = history.items
          .map((entry) => entry.item)
          .find((item) => item.id === request!.id);
        return answered?.kind === "user-request" ? answered.status : undefined;
      },
      { timeout: 10_000, message: "the answered request" },
    )
    .toBe("answered");
});

test("a stopped ACP session resumes through session/load with its recorded id", async () => {
  const { project } = await addProject(server);
  const api = await server.rpc();
  await configureAcp(api);
  const task = await api.tasks.create({
    projectId: project.id,
    prompt: "hello",
    agent: { kind: "acp", acpAgentId: "my-acp" },
    workspace: { type: "main-worktree" },
  });
  const session = (await sessionOf(api, task.primarySessionId!)) as Session;
  await expect
    .poll(async () => (await sessionOf(api, session.id))?.agentSessionId, {
      timeout: 10_000,
      message: "the ACP session id",
    })
    .toBe("acp-session-new");

  await api.sessions.stop({ id: session.id });
  await api.sessions.restart({ id: session.id, size: { cols: 80, rows: 24 } });
  await expect
    .poll(async () => (await acpRequests()).some((entry) => entry.method === "session/load"), {
      timeout: 10_000,
      message: "the resumed ACP session",
    })
    .toBe(true);
  const load = (await acpRequests()).find((entry) => entry.method === "session/load");
  expect(load?.params).toMatchObject({ sessionId: "acp-session-new" });
});

test("a chat switches to a configured ACP agent in place", async () => {
  const { project } = await addProject(server);
  const api = await server.rpc();
  await configureAcp(api);
  const task = await api.tasks.create({
    projectId: project.id,
    prompt: "first",
    agent: { kind: "antigravity", view: "chat" },
    workspace: { type: "main-worktree" },
  });
  const session = (await sessionOf(api, task.primarySessionId!)) as Session;
  const updates = await api.chat.watch({ sessionId: session.id });
  try {
    await within(settledAnswer(updates, isAnswer("reply:first")), "the first turn");
  } finally {
    await updates.return?.();
  }

  await api.chat.switchProvider({
    sessionId: session.id,
    target: { kind: "acp", acpAgentId: "my-acp" },
    text: "continue here",
  });

  const switched = (await sessionOf(api, session.id)) as Session;
  expect(switched).toMatchObject({ kind: "acp", acpAgentId: "my-acp" });
  const history = await api.chat.history({ sessionId: session.id });
  const divider = history.items
    .map((entry) => entry.item)
    .find((item) => item.kind === "provider-switch");
  expect(divider).toMatchObject({
    fromKind: "antigravity",
    toKind: "acp",
    toLabel: "My ACP Agent",
  });

  const next = await api.chat.watch({ sessionId: session.id });
  try {
    const { items } = await within(
      settledAnswer(
        next,
        (item) => item.kind === "assistant-message" && item.text.endsWith("continue here"),
      ),
      "the ACP switch turn",
    );
    expect(
      items.some((item) => item.kind === "user-request" || item.kind === "assistant-message"),
    ).toBe(true);
  } finally {
    await next.return?.();
  }
  expect(await sessionOf(api, session.id)).toMatchObject({ kind: "acp", state: "running" });
});

test("an ACP launch refuses a terminal view and an unknown agent id", async () => {
  const { project } = await addProject(server);
  const api = await server.rpc();
  await configureAcp(api);
  const task = await api.tasks.create({
    projectId: project.id,
    title: "No agent",
    workspace: { type: "main-worktree" },
  });

  const terminal: unknown = await api.sessions
    .start({
      taskId: task.id,
      kind: "acp",
      acpAgentId: "my-acp",
      view: "terminal",
      size: { cols: 80, rows: 24 },
    })
    .catch((error: unknown) => error);
  expect(terminal).toMatchObject({ code: "LAUNCH_VIEW_UNSUPPORTED" });

  const unknown: unknown = await api.sessions
    .start({
      taskId: task.id,
      kind: "acp",
      acpAgentId: "missing",
      size: { cols: 80, rows: 24 },
    })
    .catch((error: unknown) => error);
  expect(unknown).toMatchObject({
    code: "LAUNCH_FAILED",
    data: { kind: "acp", message: expect.stringContaining("missing") },
  });
});
