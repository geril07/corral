import type { ChatAnswer, ChatItem, ChatSessionState } from "@corral/protocol/chat";
import { ConfigState } from "@corral/protocol/config";
import type { Project } from "@corral/protocol/rpc";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, expect, test, vi } from "vite-plus/test";
import type { ChatDriver, ChatDriverRegistration, ChatDriverStart } from "./chat-driver.ts";
import { MAX_SUBAGENT_REPLY_BYTES } from "./delegation-manager.ts";
import { SqliteChatTimelineStore } from "./chat-timeline-store.ts";
import { git } from "../git/git.ts";
import { listBranches } from "../git/repository.ts";
import {
  DELEGATE_TOOL,
  LIST_AGENTS_TOOL,
  SUBAGENT_CANCEL_TOOL,
  SUBAGENT_MESSAGE_TOOL,
  SUBAGENT_STATUS_TOOL,
} from "../mcp/session-tools.ts";
import { openDatabase } from "../storage/database.ts";
import { addProject } from "../../test/project-fixture.ts";
import { useServer } from "../../test/server-fixture.ts";
import { sessionsOf } from "../../test/session-helpers.ts";

interface McpAnswer {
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

interface StubDriverInstance {
  readonly sessionId: string;
  readonly kind: string;
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly how: "start" | "resume";
  readonly sentPrompts: string[];
  readonly responses: Array<{ itemId: string; value: ChatAnswer }>;
  readonly timeline: ChatDriverStart["timeline"];
  aborted: boolean;
  stopped: boolean;
  boundary?: PromiseWithResolvers<"settled" | "aborted"> | undefined;
  setWorking(): void;
  settleWith(text: string): void;
  failWith(text: string): void;
  emitUserRequest(id: string, title: string): void;
  resolveUserRequest(id: string, answer: ChatAnswer): void;
  exitSelf(reason: string | null): void;
}

/**
 * Controllable chat driver harness: records launches, MCP tokens, prompts, aborts, and responses
 * for any agent kind, and lets tests drive turn state transitions deterministically.
 */
function createControllableDriverHarness(kind: string) {
  const instances: StubDriverInstance[] = [];
  const bySession = new Map<string, StubDriverInstance>();
  let autoSettle = false;
  let customReply: ((text: string, instance: StubDriverInstance) => string) | undefined;

  const registration: ChatDriverRegistration = {
    capabilities: {
      steer: true,
      followUp: true,
      approvals: true,
      modelSwitch: false,
      reasoningLevels: false,
    },
    args: () => [],
    create(launch: ChatDriverStart): ChatDriver {
      let closed = false;
      let seq = 0;

      const setTurn = (turn: ChatSessionState["turn"]) => {
        if (closed) return;
        launch.timeline.setState({
          ...launch.timeline.state,
          turn,
          turnStartedAt: turn === "working" ? Date.now() : launch.timeline.state.turnStartedAt,
          turnEndedAt: turn === "settled" ? Date.now() : launch.timeline.state.turnEndedAt,
        });
      };

      const instance: StubDriverInstance = {
        sessionId: launch.sessionId,
        kind,
        cwd: launch.cwd,
        env: launch.env,
        how: launch.how,
        sentPrompts: [],
        responses: [],
        timeline: launch.timeline,
        aborted: false,
        stopped: false,
        setWorking() {
          setTurn("working");
          launch.onStatus({ state: "working", updatedAt: Date.now() });
        },
        settleWith(text: string) {
          seq += 1;
          launch.timeline.put({
            kind: "assistant-message",
            id: `${kind}-a-${seq}`,
            text,
            streaming: false,
          });
          setTurn("settled");
          instance.boundary?.resolve("settled");
          instance.boundary = undefined;
          launch.onStatus({ state: "done", updatedAt: Date.now() });
        },
        failWith(text: string) {
          seq += 1;
          launch.timeline.put({
            kind: "error",
            id: `${kind}-err-${seq}`,
            text,
          });
          setTurn("error");
          instance.boundary?.resolve("aborted");
          instance.boundary = undefined;
          launch.onStatus({ state: "error", message: text, updatedAt: Date.now() });
        },
        emitUserRequest(id: string, title: string) {
          launch.timeline.put({
            kind: "user-request",
            id,
            request: "confirm",
            title,
            body: null,
            options: [],
            placeholder: null,
            prefill: null,
            expiresAt: null,
            status: "pending",
          });
        },
        resolveUserRequest(id: string, answer: ChatAnswer) {
          launch.timeline.put({
            kind: "user-request",
            id,
            request: "confirm",
            title: "Resolved",
            body: null,
            options: [],
            placeholder: null,
            prefill: null,
            expiresAt: null,
            status: "answered",
            answer,
          });
        },
        exitSelf(reason: string | null) {
          if (closed) return;
          closed = true;
          instance.stopped = true;
          launch.onExit(reason);
        },
      };

      instances.push(instance);
      bySession.set(launch.sessionId, instance);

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
          instance.stopped = true;
          launch.onExit(null);
        },
        send(text, mode) {
          seq += 1;
          const id = `${kind}-u-${seq}`;
          instance.sentPrompts.push(text);
          launch.timeline.put({ kind: "user-message", id, text });
          setTurn("working");
          launch.onStatus({ state: "working", updatedAt: Date.now() });
          const boundary =
            mode === "prompt" ? Promise.withResolvers<"settled" | "aborted">() : undefined;
          if (boundary !== undefined) {
            instance.boundary = boundary;
          }
          if (autoSettle) {
            const reply = customReply ? customReply(text, instance) : `reply:${text}`;
            instance.settleWith(reply);
          }
          return {
            id,
            outcome: Promise.resolve(null),
            ...(boundary === undefined ? {} : { boundary: boundary.promise }),
          };
        },
        async abort() {
          instance.aborted = true;
          setTurn("aborted");
          instance.boundary?.resolve("aborted");
          instance.boundary = undefined;
        },
        respond(itemId, value) {
          instance.responses.push({ itemId, value });
          instance.resolveUserRequest(itemId, value);
        },
        async setModel() {},
        async setReasoning() {},
      };
    },
  };

  return {
    instances,
    bySession,
    registration,
    reset() {
      instances.length = 0;
      bySession.clear();
      autoSettle = false;
      customReply = undefined;
    },
    setAutoSettle(value: boolean, reply?: (text: string, instance: StubDriverInstance) => string) {
      autoSettle = value;
      customReply = reply;
    },
  };
}

const claudeHarness = createControllableDriverHarness("claude");
const piHarness = createControllableDriverHarness("pi");
const acpHarness = createControllableDriverHarness("acp");

const server = useServer({
  chat: {
    subagentCoalesceMs: 80,
    drivers: {
      claude: claudeHarness.registration,
      pi: piHarness.registration,
      acp: acpHarness.registration,
    },
  },
});

beforeEach(() => {
  claudeHarness.reset();
  piHarness.reset();
  acpHarness.reset();
  vi.stubEnv("FAKE_AGENT_LOG_ENV", "CORRAL_MCP_TOKEN");
});

function mcpUrl(): string {
  return `${server.agentUrl}/mcp`;
}

async function mcpRequest(token: string, method: string, params: unknown): Promise<McpAnswer> {
  const response = await fetch(mcpUrl(), {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await response.text();
  return { status: response.status, body: text === "" ? {} : JSON.parse(text) };
}

function toolNames(answer: McpAnswer): string[] {
  return (answer.body.result?.tools ?? []).map((tool) => tool.name);
}

function callTool(token: string, name: string, args: Record<string, unknown>): Promise<McpAnswer> {
  return mcpRequest(token, "tools/call", { name, arguments: args });
}

function textOf(answer: McpAnswer): string {
  return answer.body.result?.content?.[0]?.text ?? "";
}

async function createParentChat(options: { project?: Project; title: string }) {
  const api = await server.rpc();
  const task = await api.tasks.create({
    projectId: options.project?.id ?? null,
    title: options.title,
    agent: { kind: "claude" },
    workspace: options.project === undefined ? { type: "scratch" } : { type: "main-worktree" },
  });
  const session = (await sessionsOf(api)).find((entry) => entry.id === task.primarySessionId);
  expect(session).toBeDefined();
  const driver = claudeHarness.bySession.get(session!.id);
  expect(driver).toBeDefined();
  const token = driver!.env["CORRAL_MCP_TOKEN"];
  expect(token).toBeDefined();
  return { api, task, session: session!, driver: driver!, token: token! };
}

test("cross-provider delegation over /mcp lists built-in & custom ACP agents, spawns non-blocking child, persists scopes/runs without extra sessions, and redacts/bounds replies", async () => {
  const { project } = await addProject(server);
  const { api, session, token } = await createParentChat({ project, title: "Cross-provider" });

  // Configure a custom local ACP agent in settings.json so `corral_list_agents` includes it.
  await mkdir(server.configDir, { recursive: true });
  await writeFile(
    join(server.configDir, "settings.json"),
    JSON.stringify({
      acpAgents: {
        "local-bot": {
          label: "Local Bot",
          command: "claude",
          args: [],
        },
      },
    }),
  );
  await expect
    .poll(
      async () => {
        const stream = await api.config.watch();
        const first = ConfigState.parse((await stream.next()).value);
        await stream.return(undefined);
        return Object.keys(first.config.acpAgents);
      },
      { timeout: 5_000 },
    )
    .toContain("local-bot");

  const advertised = toolNames(await mcpRequest(token, "tools/list", {}));
  expect(advertised).toEqual(
    expect.arrayContaining([
      LIST_AGENTS_TOOL,
      DELEGATE_TOOL,
      SUBAGENT_STATUS_TOOL,
      SUBAGENT_MESSAGE_TOOL,
      SUBAGENT_CANCEL_TOOL,
    ]),
  );

  const listResult = JSON.parse(textOf(await callTool(token, LIST_AGENTS_TOOL, {})));
  expect(listResult.agents.some((entry: { kind: string }) => entry.kind === "pi")).toBe(true);
  expect(
    listResult.agents.some(
      (entry: { kind: string; acpAgentId: string | null }) =>
        entry.kind === "acp" && entry.acpAgentId === "local-bot",
    ),
  ).toBe(true);

  const delegated = JSON.parse(
    textOf(
      await callTool(token, DELEGATE_TOOL, {
        prompt: "Audit the module",
        title: "Pi Audit",
        kind: "pi",
      }),
    ),
  );
  expect(delegated).toMatchObject({
    status: "running",
    cwd: project.path,
    branch: null,
  });
  const subagentId: string = delegated.subagentId;
  expect(subagentId.length).toBeGreaterThan(0);

  // Child driver started asynchronously and received the prompt.
  await vi.waitFor(() => {
    const child = piHarness.bySession.get(subagentId);
    expect(child).toBeDefined();
    expect(child!.sentPrompts).toEqual(["Audit the module"]);
  });

  // ADR 0004 invariant: subagents NEVER create extra `sessions` rows.
  const db = openDatabase(server.dataDir);
  try {
    const sessionCount = db.prepare("SELECT COUNT(*) AS count FROM sessions").get();
    expect(sessionCount).toEqual({ count: 1 });
    const runRow = db
      .prepare("SELECT * FROM chat_subagent_runs WHERE subagent_id = ?")
      .get(subagentId);
    expect(runRow).toMatchObject({
      subagent_id: subagentId,
      session_id: session.id,
      kind: "pi",
      cwd: project.path,
      worktree_path: null,
      branch: null,
    });
  } finally {
    db.close();
  }

  // While child is running, parent session reflects Working status.
  await vi.waitFor(async () => {
    const current = (await sessionsOf(api)).find((entry) => entry.id === session.id);
    expect(current?.status?.state).toBe("working");
  });

  // Child finishes with an oversized reply containing a secret token; status redacts and caps at 16 KiB.
  const hugeReply = `TOKEN=ghp_1234567890abcdef1234567890abcdef1234 ${"a".repeat(25_000)}`;
  piHarness.bySession.get(subagentId)!.settleWith(hugeReply);

  const statusResult = JSON.parse(
    textOf(await callTool(token, SUBAGENT_STATUS_TOOL, { subagentId })),
  );
  expect(statusResult.status).toBe("completed");
  expect(statusResult.reply).not.toContain("ghp_1234567890");
  expect(new TextEncoder().encode(statusResult.reply).length).toBeLessThanOrEqual(
    MAX_SUBAGENT_REPLY_BYTES,
  );
  expect(statusResult.reply).toContain("[truncated]");
});

test("worktree isolation branches from task HEAD excluding uncommitted edits, refuses scratch tasks, includes worktreePath/branch in completion, and task removal deletes directory while preserving branch", async () => {
  // Non-Git scratch task refuses worktree isolation cleanly.
  const scratch = await createParentChat({ title: "Scratch" });
  const refused = await callTool(scratch.token, DELEGATE_TOOL, {
    prompt: "Isolate me",
    kind: "pi",
    isolation: "worktree",
  });
  expect(refused.body.result?.isError).toBe(true);
  expect(textOf(refused)).toContain("Git repository");

  // Git project with uncommitted edit in parent checkout.
  const { project } = await addProject(server);
  await writeFile(join(project.path, "dirty.txt"), "uncommitted parent edit\n");

  const {
    api,
    task,
    driver: parentDriver,
    token,
  } = await createParentChat({
    project,
    title: "Isolated",
  });
  const delegated = JSON.parse(
    textOf(
      await callTool(token, DELEGATE_TOOL, {
        prompt: "Work in isolated checkout",
        title: "Worktree Child",
        kind: "pi",
        isolation: "worktree",
      }),
    ),
  );
  expect(delegated.branch).toBe(`corral/subagent/${delegated.subagentId}`);
  expect(delegated.cwd).toContain(`/subagents/${delegated.subagentId}`);
  expect(existsSync(delegated.cwd)).toBe(true);
  // Uncommitted parent edit must stay out of the isolated worktree.
  expect(existsSync(join(delegated.cwd, "dirty.txt"))).toBe(false);

  // Make a commit in the subagent worktree so its branch has real work.
  await writeFile(join(delegated.cwd, "subagent.txt"), "child work\n");
  await git(delegated.cwd, ["add", "subagent.txt"]);
  await git(delegated.cwd, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-m",
    "subagent work",
  ]);

  await vi.waitFor(() => {
    expect(piHarness.bySession.get(delegated.subagentId)).toBeDefined();
  });
  piHarness.bySession.get(delegated.subagentId)!.settleWith("Committed child work");

  // Idle parent auto-wakes with completion envelope containing worktreePath and branch.
  await vi.waitFor(() => {
    expect(parentDriver.sentPrompts.length).toBeGreaterThanOrEqual(1);
  });
  const delivered = parentDriver.sentPrompts.at(-1)!;
  expect(delivered).toContain(delegated.cwd);
  expect(delivered).toContain(delegated.branch);
  expect(delivered).toContain("Committed child work");

  // Removing the task deletes the subagent worktree directory while preserving the Git branch!
  await api.tasks.remove({ id: task.id, force: true, workspaceRevision: task.workspaceRevision });
  expect(existsSync(delegated.cwd)).toBe(false);
  const branches = await listBranches(project.path);
  expect(branches.local).toContain(delegated.branch);
});

test("coalescing batching wakes idle parent once for concurrent completions and queues behind working parent until turn boundary", async () => {
  const { project } = await addProject(server);
  const { driver: parentDriver, token } = await createParentChat({
    project,
    title: "Coalesce",
  });

  // 1) Idle parent: two subagents finish within the quiet window -> single coalesced parent turn.
  const first = JSON.parse(
    textOf(await callTool(token, DELEGATE_TOOL, { prompt: "Task A", title: "A", kind: "pi" })),
  );
  const second = JSON.parse(
    textOf(await callTool(token, DELEGATE_TOOL, { prompt: "Task B", title: "B", kind: "pi" })),
  );
  await vi.waitFor(() => {
    expect(piHarness.bySession.get(first.subagentId)).toBeDefined();
    expect(piHarness.bySession.get(second.subagentId)).toBeDefined();
  });
  const waiting = parentDriver.timeline.state.waitingOnSubagents;
  expect(waiting?.subagentIds).toEqual([first.subagentId, second.subagentId]);
  piHarness.bySession.get(first.subagentId)!.settleWith("Result A");
  expect(parentDriver.timeline.state.waitingOnSubagents).toEqual({
    startedAt: waiting?.startedAt,
    subagentIds: [second.subagentId],
  });
  piHarness.bySession.get(second.subagentId)!.settleWith("Result B");

  await vi.waitFor(() => {
    expect(parentDriver.sentPrompts).toHaveLength(1);
  });
  expect(parentDriver.timeline.state.waitingOnSubagents).toBeNull();
  expect(parentDriver.timeline.snapshot().items.map(({ item }) => item.kind)).toEqual([
    "subagent-result",
    "subagent-result",
  ]);
  expect(parentDriver.sentPrompts[0]).toContain("Result A");
  expect(parentDriver.sentPrompts[0]).toContain("Result B");

  // 2) Working parent: completion is queued in `chat_queue` and delivered at next turn boundary.
  parentDriver.setWorking();
  const third = JSON.parse(
    textOf(await callTool(token, DELEGATE_TOOL, { prompt: "Task C", title: "C", kind: "pi" })),
  );
  await vi.waitFor(() => {
    expect(piHarness.bySession.get(third.subagentId)).toBeDefined();
  });
  expect(parentDriver.timeline.state.waitingOnSubagents).toBeNull();
  piHarness.bySession.get(third.subagentId)!.settleWith("Result C");

  // Still working -> not dispatched yet!
  await new Promise((resolve) => setTimeout(resolve, 120));
  expect(parentDriver.sentPrompts).toHaveLength(1);

  expect(parentDriver.timeline.state.queue).toEqual([]);
  // Parent finishes its turn -> queued completion is delivered automatically.
  parentDriver.settleWith("Parent turn done");
  await vi.waitFor(() => {
    expect(parentDriver.sentPrompts).toHaveLength(2);
  });
  expect(parentDriver.sentPrompts[1]).toContain("Result C");
  expect(JSON.stringify(parentDriver.timeline.snapshot())).not.toContain("<subagent-completion");
});

test("follow-up resumes a stopped child, cancel stops a running child, and parent stop cascades to all children", async () => {
  const { project } = await addProject(server);
  const { api, session, token, driver } = await createParentChat({ project, title: "Lifecycle" });

  const child1 = JSON.parse(
    textOf(
      await callTool(token, DELEGATE_TOOL, {
        prompt: "First pass",
        kind: "pi",
        notifyOnFinish: false,
      }),
    ),
  );
  await vi.waitFor(() => {
    expect(piHarness.bySession.get(child1.subagentId)?.sentPrompts).toEqual(["First pass"]);
  });
  const firstInstance = piHarness.bySession.get(child1.subagentId)!;
  expect(driver.timeline.state.waitingOnSubagents ?? null).toBeNull();
  firstInstance.settleWith("**Pass 1** done");
  const results = () =>
    driver.timeline
      .snapshot()
      .items.map(({ item }) => item)
      .filter((item) => item.kind === "subagent-result");
  const firstResult = results()[0];
  expect(firstResult).toMatchObject({
    status: "completed",
    resultPreview: "Pass 1 done",
    endedAt: expect.any(Number),
  });
  // Simulate child process exiting after settling.
  firstInstance.exitSelf(null);
  expect(firstInstance.stopped).toBe(true);

  // `corral_subagent_message` transparently resumes the stopped child.
  const msgResult = JSON.parse(
    textOf(
      await callTool(token, SUBAGENT_MESSAGE_TOOL, {
        subagentId: child1.subagentId,
        prompt: "Second pass",
      }),
    ),
  );
  expect(msgResult).toEqual({ subagentId: child1.subagentId, status: "running" });
  await vi.waitFor(() => {
    const resumed = piHarness.bySession.get(child1.subagentId);
    expect(resumed).toBeDefined();
    expect(resumed).not.toBe(firstInstance);
    expect(resumed!.how).toBe("resume");
    expect(resumed!.sentPrompts).toEqual(["Second pass"]);
  });

  // `corral_subagent_cancel` stops the running child cleanly.
  const cancelResult = JSON.parse(
    textOf(await callTool(token, SUBAGENT_CANCEL_TOOL, { subagentId: child1.subagentId })),
  );
  expect(cancelResult).toEqual({ subagentId: child1.subagentId, status: "canceled" });
  expect(piHarness.bySession.get(child1.subagentId)?.stopped).toBe(true);
  expect(results()).toEqual([
    firstResult,
    expect.objectContaining({ status: "canceled", resultPreview: null }),
  ]);

  // Spawn another running child and stop the parent -> child must cascade-stop (no orphans).
  const child2 = JSON.parse(
    textOf(
      await callTool(token, DELEGATE_TOOL, {
        prompt: "Long running work",
        kind: "pi",
        notifyOnFinish: false,
      }),
    ),
  );
  await vi.waitFor(() => {
    expect(piHarness.bySession.get(child2.subagentId)).toBeDefined();
  });
  const child2Instance = piHarness.bySession.get(child2.subagentId)!;
  expect(child2Instance.stopped).toBe(false);

  await api.sessions.stop({ id: session.id });
  expect(child2Instance.stopped).toBe(true);
});

test("security & depth=1 guard: child MCP tokens never receive delegation tools and cross-session access is rejected", async () => {
  const { project } = await addProject(server);
  const parentA = await createParentChat({ project, title: "Parent A" });
  const parentB = await createParentChat({ title: "Parent B" });

  // Spawn a claude child (which gets an MCP token) to verify depth=1.
  const delegated = JSON.parse(
    textOf(
      await callTool(parentA.token, DELEGATE_TOOL, {
        prompt: "Child task",
        kind: "claude",
        notifyOnFinish: false,
      }),
    ),
  );
  await vi.waitFor(() => {
    expect(claudeHarness.bySession.get(delegated.subagentId)).toBeDefined();
  });
  const childToken = claudeHarness.bySession.get(delegated.subagentId)!.env["CORRAL_MCP_TOKEN"];
  expect(childToken).toBeDefined();

  // Child's MCP tools list MUST NOT include any delegation tool.
  const childTools = toolNames(await mcpRequest(childToken!, "tools/list", {}));
  expect(childTools).not.toContain(DELEGATE_TOOL);
  expect(childTools).not.toContain(LIST_AGENTS_TOOL);
  expect(childTools).not.toContain(SUBAGENT_STATUS_TOOL);
  expect(childTools).not.toContain(SUBAGENT_MESSAGE_TOOL);
  expect(childTools).not.toContain(SUBAGENT_CANCEL_TOOL);

  // Cross-session token cannot inspect, message, or cancel parentA's subagent.
  const crossStatus = await callTool(parentB.token, SUBAGENT_STATUS_TOOL, {
    subagentId: delegated.subagentId,
  });
  expect(crossStatus.body.result?.isError).toBe(true);
  expect(textOf(crossStatus)).toBe("Subagent not found.");

  const crossUnknown = await callTool(parentB.token, SUBAGENT_STATUS_TOOL, {
    subagentId: "does-not-exist",
  });
  expect(crossUnknown.body.result?.isError).toBe(true);
  expect(textOf(crossUnknown)).toBe("Subagent not found.");

  const crossCancel = await callTool(parentB.token, SUBAGENT_CANCEL_TOOL, {
    subagentId: delegated.subagentId,
  });
  expect(crossCancel.body.result?.isError).toBe(true);
  expect(textOf(crossCancel)).toBe("Subagent not found.");
});

test("RPC chat.send/abort/respond with subagentId works for corral_managed, tracks pendingRequestCount/blocked status, refuses provider_native, and cold-opens after stop with zero launches", async () => {
  const { project } = await addProject(server);
  const { api, session, token } = await createParentChat({ project, title: "Interactive RPC" });

  // Seed a provider_native subagent scope to verify RPC refuses it cleanly.
  const db = openDatabase(server.dataDir);
  try {
    const store = new SqliteChatTimelineStore(db, server.dataDir);
    store.getOrCreateChildScope(
      session.id,
      "native-1",
      "provider_native",
      JSON.stringify({
        id: "native-1",
        parentSubagentId: null,
        origin: "provider_native",
        kind: "claude",
        runId: null,
        toolCallId: "toolu_native",
        title: "Native Child",
        subtitle: null,
        status: "running",
        createdAt: 1,
        updatedAt: 1,
      }),
    );
  } finally {
    db.close();
  }

  await expect(
    api.chat.send({
      sessionId: session.id,
      subagentId: "native-1",
      text: "Try to send",
      mode: "prompt",
    }),
  ).rejects.toMatchObject({ code: "CHAT_UNAVAILABLE" });
  await expect(
    api.chat.abort({ sessionId: session.id, subagentId: "native-1" }),
  ).rejects.toMatchObject({ code: "CHAT_UNAVAILABLE" });
  await expect(
    api.chat.respond({
      sessionId: session.id,
      subagentId: "native-1",
      requestId: "req-1",
      value: true,
    }),
  ).rejects.toMatchObject({ code: "CHAT_UNAVAILABLE" });

  // Spawn a corral_managed subagent.
  const delegated = JSON.parse(
    textOf(
      await callTool(token, DELEGATE_TOOL, {
        prompt: "Interactive work",
        title: "Managed Child",
        kind: "pi",
        notifyOnFinish: false,
      }),
    ),
  );
  await vi.waitFor(() => {
    expect(piHarness.bySession.get(delegated.subagentId)).toBeDefined();
  });
  const child = piHarness.bySession.get(delegated.subagentId)!;

  // Child emits a pending user-request -> descriptor pendingRequestCount becomes 1 and parent status is blocked.
  child.emitUserRequest("req-1", "Approve file write?");
  await vi.waitFor(async () => {
    const listed = await api.chat.subagents({ sessionId: session.id });
    const desc = listed.subagents.find((entry) => entry.id === delegated.subagentId);
    expect(desc).toMatchObject({
      pendingRequestCount: 1,
      status: "waiting",
      stoppable: true,
      startedAt: expect.any(Number),
    });
    const parentSession = (await sessionsOf(api)).find((entry) => entry.id === session.id);
    expect(parentSession?.status?.state).toBe("blocked");
    expect(parentSession?.activeSubagentCount).toBe(1);
  });

  // Answer via chat.respond({ subagentId }) -> forwarded to child driver and pendingRequestCount clears.
  await api.chat.respond({
    sessionId: session.id,
    subagentId: delegated.subagentId,
    requestId: "req-1",
    value: true,
  });
  expect(child.responses).toEqual([{ itemId: "req-1", value: true }]);
  await vi.waitFor(async () => {
    const listed = await api.chat.subagents({ sessionId: session.id });
    const desc = listed.subagents.find((entry) => entry.id === delegated.subagentId);
    expect(desc).toMatchObject({ pendingRequestCount: 0, status: "running" });
  });

  // Send a corrective prompt via chat.send({ subagentId }).
  await api.chat.send({
    sessionId: session.id,
    subagentId: delegated.subagentId,
    text: "Use strict mode",
    mode: "steer",
  });
  expect(child.sentPrompts).toContain("Use strict mode");

  // Abort via chat.abort({ subagentId }).
  await api.chat.abort({ sessionId: session.id, subagentId: delegated.subagentId });
  expect(child.aborted).toBe(true);

  // Cold open after stopping parent: chat.subagents & chat.history read SQLite with zero new driver launches.
  await api.sessions.stop({ id: session.id });
  const launchCountBefore = claudeHarness.instances.length + piHarness.instances.length;

  const coldSubagents = await api.chat.subagents({ sessionId: session.id });
  const coldDesc = coldSubagents.subagents.find((entry) => entry.id === delegated.subagentId);
  expect(coldDesc).toMatchObject({
    id: delegated.subagentId,
    origin: "corral_managed",
    title: "Managed Child",
    stoppable: false,
    status: "canceled",
    cwd: project.path,
    branch: null,
  });

  const coldHistory = await api.chat.history({
    sessionId: session.id,
    subagentId: delegated.subagentId,
  });
  const texts = coldHistory.items
    .map((entry: { item: ChatItem }) => (entry.item.kind === "user-message" ? entry.item.text : ""))
    .filter(Boolean);
  expect(texts).toContain("Interactive work");
  expect(texts).toContain("Use strict mode");

  expect(claudeHarness.instances.length + piHarness.instances.length).toBe(launchCountBefore);
});

test("the parent waits only between turns and only for notifying children", async () => {
  const { driver, token, api, session } = await createParentChat({ title: "Wait scope" });
  driver.setWorking();
  async function launch(prompt: string, notifyOnFinish: boolean): Promise<string> {
    const result = JSON.parse(
      textOf(await callTool(token, DELEGATE_TOOL, { prompt, kind: "pi", notifyOnFinish })),
    );
    await vi.waitFor(() =>
      expect(piHarness.bySession.get(result.subagentId)?.sentPrompts).toEqual([prompt]),
    );
    return result.subagentId;
  }
  const first = await launch("A", true);
  const second = await launch("B", true);
  const silent = await launch("C", false);
  expect(driver.timeline.state.waitingOnSubagents).toBeNull();
  driver.settleWith("Ready");
  const wait = driver.timeline.state.waitingOnSubagents;
  expect(wait?.subagentIds).toEqual([first, second]);
  await api.chat.abort({ sessionId: session.id, subagentId: first });
  expect(driver.timeline.state.waitingOnSubagents).toEqual({
    startedAt: wait?.startedAt,
    subagentIds: [second],
  });
  driver.setWorking();
  expect(driver.timeline.state.waitingOnSubagents).toBeNull();
  expect(piHarness.bySession.get(silent)?.stopped).toBe(false);
});
