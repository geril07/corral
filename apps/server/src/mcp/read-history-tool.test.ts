import type { ChatItem } from "@corral/protocol/chat";
import type { Project } from "@corral/protocol/rpc";
import { beforeEach, expect, test, vi } from "vite-plus/test";
import { SqliteChatTimelineStore } from "../chat/chat-timeline-store.ts";
import type { ChatDriver, ChatDriverRegistration, ChatDriverStart } from "../chat/chat-driver.ts";
import { openDatabase } from "../storage/database.ts";
import { useFakeAgents } from "../../test/fake-agents.ts";
import { addProject, addTask } from "../../test/project-fixture.ts";
import { useServer } from "../../test/server-fixture.ts";
import { launchesOf, sessionsOf } from "../../test/session-helpers.ts";

const SIZE = { cols: 80, rows: 24 };
const HISTORY_TOOL = "corral_read_history";

interface Answer {
  status: number;
  body: {
    result?: {
      content?: Array<{ type: string; text?: string }>;
      isError?: boolean;
      tools?: Array<{ name: string }>;
    };
    error?: unknown;
  };
}

/** A claude chat driver that journals the launch's MCP token, so the test can act as the agent. */
function createTokenRecordingDriver() {
  const tokens = new Map<string, string>();
  const registration: ChatDriverRegistration = {
    capabilities: {
      steer: false,
      followUp: false,
      approvals: false,
      modelSwitch: false,
      reasoningLevels: false,
    },
    args: () => [],
    create(launch: ChatDriverStart): ChatDriver {
      const token = launch.env["CORRAL_MCP_TOKEN"];
      if (token !== undefined) tokens.set(launch.sessionId, token);
      let closed = false;
      return {
        sessionId: launch.sessionId,
        timeline: launch.timeline,
        get state() {
          return launch.timeline.state;
        },
        get closed() {
          return closed;
        },
        start() {},
        async stop() {
          if (closed) return;
          closed = true;
          launch.onExit(null);
        },
        send(text) {
          const id = `fake-${launch.sessionId}-${Date.now()}`;
          launch.timeline.put({
            kind: "assistant-message",
            id,
            text: `ack: ${text}`,
            streaming: false,
          });
          return { id, outcome: Promise.resolve(null) };
        },
        async abort() {},
        respond() {},
        async setModel() {},
        async setReasoning() {},
      };
    },
  };
  return { tokens, registration };
}

const harness = createTokenRecordingDriver();
const server = useServer({ chat: { drivers: { claude: harness.registration } } });
const agents = useFakeAgents();

beforeEach(() => {
  // The fake agent's journal keeps the sentinel, so the test can act as the agent it launched.
  vi.stubEnv("FAKE_AGENT_LOG_ENV", "CORRAL_MCP_TOKEN");
});

function mcpUrl(): string {
  return `${server.agentUrl}/mcp`;
}

function mcpRequest(token: string, method: string, params: unknown): Promise<Answer> {
  return fetch(mcpUrl(), {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }).then(async (response) => {
    const text = await response.text();
    return { status: response.status, body: text === "" ? {} : JSON.parse(text) };
  });
}

function toolNames(answer: Answer): string[] {
  return (answer.body.result?.tools ?? []).map((tool) => tool.name);
}

function callTool(token: string, args: Record<string, unknown>): Promise<Answer> {
  return mcpRequest(token, "tools/call", { name: HISTORY_TOOL, arguments: args });
}

function textOf(answer: Answer): string {
  return answer.body.result?.content?.[0]?.text ?? "";
}

/** Writes rows into the session's root scope the way a live projection would have. */
function seedItems(sessionId: string, items: ChatItem[]): void {
  const db = openDatabase(server.dataDir);
  try {
    const store = new SqliteChatTimelineStore(db, server.dataDir);
    const scope = store.getOrCreateRootScope(sessionId);
    for (const item of items) store.putItem(scope.id, item);
  } finally {
    db.close();
  }
}

async function chatSession(options: { project?: Project; title: string }) {
  const api = await server.rpc();
  const task = await api.tasks.create({
    projectId: options.project?.id ?? null,
    title: options.title,
    agent: { kind: "claude", view: "chat" },
    workspace: options.project === undefined ? { type: "scratch" } : { type: "main-worktree" },
  });
  const session = (await sessionsOf(api)).find((entry) => entry.id === task.primarySessionId);
  expect(session, "the task's primary chat session").toBeDefined();
  const token = harness.tokens.get(session!.id);
  expect(token, "the chat launch received an MCP token").toBeDefined();
  return { api, session: session!, token: token! };
}

test("a chat session advertises and answers corral_read_history only once it has persisted rows", async () => {
  const { project } = await addProject(server);
  const { session, token } = await chatSession({ project, title: "History" });

  expect(toolNames(await mcpRequest(token, "tools/list", {}))).not.toContain(HISTORY_TOOL);

  seedItems(session.id, [
    { kind: "user-message", id: "u1", text: "old question" },
    {
      kind: "tool-call",
      id: "t1",
      name: "bash",
      arguments: '{"cmd":"cat .env"}',
      status: "done",
      output: "GITHUB_TOKEN=ghp_1234567890abcdef1234567890abcdef1234",
      diff: null,
    },
    {
      kind: "assistant-message",
      id: "a1",
      text: `long answer ${"x".repeat(400)}`,
      streaming: false,
    },
  ]);

  const names = toolNames(await mcpRequest(token, "tools/list", {}));
  expect(names).toContain(HISTORY_TOOL);

  const byId = JSON.parse(textOf(await callTool(token, { itemId: "t1" })));
  expect(byId.items).toHaveLength(1);
  expect(byId.items[0]).toMatchObject({ seq: 2, itemId: "t1", kind: "tool-call", textOffset: 0 });
  expect(byId.items[0].text).toContain("Tool bash (done)");
  expect(byId.items[0].text).not.toContain("ghp_1234567890");
  expect(byId.next).toBeNull();

  const page = JSON.parse(textOf(await callTool(token, { fromSeq: 1, limit: 2 })));
  expect(page.items.map((item: { itemId: string }) => item.itemId)).toEqual(["u1", "t1"]);
  expect(page.next).toEqual({ fromSeq: 3 });

  const firstChunk = JSON.parse(textOf(await callTool(token, { itemId: "a1", maxChars: 200 })));
  expect(firstChunk.items[0].textOffset).toBe(0);
  expect(firstChunk.items[0].nextTextOffset).toBe(200);
  expect(firstChunk.items[0].text).toBe(`long answer ${"x".repeat(188)}`);
  expect(firstChunk.next).toEqual({ itemId: "a1", textOffset: 200 });

  const secondChunk = JSON.parse(
    textOf(await callTool(token, { itemId: "a1", maxChars: 200, textOffset: 200 })),
  );
  expect(secondChunk.items[0].textOffset).toBe(200);
  expect(secondChunk.items[0].text).toBe("x".repeat(200));
  expect(secondChunk.items[0].nextTextOffset).toBe(400);
});

test("a read cannot reach another session's row and names an unknown or retired id as absent", async () => {
  const { project } = await addProject(server);
  const first = await chatSession({ project, title: "First" });
  const second = await chatSession({ title: "Second" });
  seedItems(first.session.id, [{ kind: "user-message", id: "only-first", text: "first secret" }]);
  seedItems(second.session.id, [
    { kind: "user-message", id: "only-second", text: "second secret" },
  ]);
  const db = openDatabase(server.dataDir);
  try {
    db.prepare("UPDATE chat_items SET retired_by = 99 WHERE item_id = 'only-second'").run();
  } finally {
    db.close();
  }

  const other = await callTool(first.token, { itemId: "only-second" });
  expect(other.body.result?.isError).toBe(true);
  expect(textOf(other)).toContain("No active chat history item");
  expect(textOf(other)).not.toContain("second secret");

  const own = JSON.parse(textOf(await callTool(first.token, { fromSeq: 1 })));
  expect(own.items.map((item: { itemId: string }) => item.itemId)).toEqual(["only-first"]);
  expect(own.items[0].text).toBe("first secret");
});

test("a terminal session is never shown the history tool", async () => {
  const { api, task } = await addTask(server, "Terminal");
  await api.sessions.start({ taskId: task.id, kind: "claude", size: SIZE });
  const [launch] = await launchesOf(agents, "claude", 1);
  const token = launch!.envSentinels["CORRAL_MCP_TOKEN"];
  expect(token).toMatch(/^[A-Za-z0-9_-]{40,}$/);

  const names = toolNames(await mcpRequest(token!, "tools/list", {}));
  expect(names).not.toContain(HISTORY_TOOL);
  expect(names).toContain("corral_attach_worktree");
});
