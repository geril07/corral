import type { ChatItem } from "@corral/protocol/chat";
import type { AgentStatus } from "@corral/protocol/rpc";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { AcpDriver, type AcpDriverRequest } from "./acp-driver.ts";
import { ChatModelUnsupportedError, ChatReasoningUnsupportedError } from "./chat-errors.ts";
import { ChatTimeline } from "./timeline.ts";

const SCRIPT = join(import.meta.dirname, "../../test/fake-agents/acp-agent.mjs");
const PROCESS_ENV = Object.fromEntries(
  Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
);

interface Harness {
  driver: AcpDriver;
  timeline: ChatTimeline;
  cwd: string;
  logPath: string;
  statuses: AgentStatus[];
  recordedPids: number[];
  agentSessionIds: string[];
  initialPrompts: (string | null)[];
  exited: Promise<string | null>;
  released(): boolean;
  requests(): Promise<{ method: string; params: Record<string, unknown> }[]>;
  items(): ChatItem[];
  stop(): Promise<void>;
}

function item<K extends ChatItem["kind"]>(
  timeline: ChatTimeline,
  kind: K,
): Extract<ChatItem, { kind: K }> | undefined {
  return timeline
    .snapshot()
    .items.map((entry) => entry.item)
    .find((candidate): candidate is Extract<ChatItem, { kind: K }> => candidate.kind === kind);
}

async function harness(
  options: {
    how?: "start" | "resume";
    agentSessionId?: string | null;
    prompt?: string | null;
    hasPersistedHistory?: boolean;
    env?: Record<string, string>;
    sendInitialPrompt?: (text: string | null) => void;
    readyTimeoutMs?: number;
    /** The name the driver reports in its own messages; `antigravity` unless a custom entry. */
    name?: string;
  } = {},
): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "corral-antigravity-"));
  const logPath = join(root, "requests.jsonl");
  const timeline = new ChatTimeline(0);
  const statuses: AgentStatus[] = [];
  const recordedPids: number[] = [];
  const agentSessionIds: string[] = [];
  const initialPrompts: (string | null)[] = [];
  const exit = Promise.withResolvers<string | null>();
  const released = { value: false };
  const request: AcpDriverRequest = {
    sessionId: "corral-session-1",
    timeline,
    command: process.execPath,
    args: [SCRIPT],
    cwd: root,
    env: {
      ...PROCESS_ENV,
      FAKE_ACP_LOG: logPath,
      ...options.env,
    },
    model: null,
    how: options.how ?? "start",
    prompt: options.prompt ?? null,
    agentSessionId: options.agentSessionId ?? null,
    ...(options.hasPersistedHistory === undefined
      ? {}
      : { hasPersistedHistory: options.hasPersistedHistory }),
    onAgentSessionId: (id) => agentSessionIds.push(id),
    ...(options.sendInitialPrompt === undefined
      ? {}
      : {
          sendInitialPrompt: (text: string | null) => {
            initialPrompts.push(text);
            options.sendInitialPrompt?.(text);
          },
        }),
    writer: {
      record: (pid) => recordedPids.push(pid),
      release: () => {
        released.value = true;
      },
    },
    dialogTimeoutMs: 3_000,
    readyTimeoutMs: options.readyTimeoutMs ?? 5_000,
    exitGraceMs: 500,
    onStatus: (status) => statuses.push(status),
    onExit: (reason) => exit.resolve(reason),
  };
  const driver = new AcpDriver(request, options.name ?? "antigravity");
  return {
    driver,
    timeline,
    cwd: root,
    logPath,
    statuses,
    recordedPids,
    agentSessionIds,
    initialPrompts,
    exited: exit.promise,
    released: () => released.value,
    async requests() {
      const text = await readFile(logPath, "utf8").catch(() => "");
      return text
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown> });
    },
    items() {
      return timeline.snapshot().items.map((entry) => entry.item);
    },
    async stop() {
      await driver.stop();
      await rm(root, { recursive: true, force: true });
    },
  };
}

async function until(
  predicate: () => boolean,
  description: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${description}`);
    // oxlint-disable-next-line no-await-in-loop -- one poll per tick until the signal arrives
    await new Promise((settle) => setTimeout(settle, 5));
  }
}

test("initialize and session/new carry the launch cwd and Corral's MCP server", async () => {
  const h = await harness({
    env: {
      CORRAL_MCP_URL: "http://127.0.0.1:1234/mcp",
      CORRAL_MCP_TOKEN: "tool-token-sentinel",
    },
  });
  try {
    h.driver.start();
    await h.driver.whenReady();
    const requests = await h.requests();
    const initialize = requests.find((entry) => entry.method === "initialize");
    expect(initialize?.params).toMatchObject({
      protocolVersion: 1,
      clientInfo: { name: "corral" },
    });
    const created = requests.find((entry) => entry.method === "session/new");
    expect(created?.params["cwd"]).toBe(h.cwd);
    expect(created?.params["mcpServers"]).toEqual([
      {
        type: "http",
        name: "corral",
        url: "http://127.0.0.1:1234/mcp",
        headers: [{ name: "Authorization", value: "Bearer tool-token-sentinel" }],
      },
    ]);
    expect(h.driver.state.models.map((model) => model.id)).toEqual([
      "gemini-test-low",
      "gemini-test-high",
    ]);
    expect(h.driver.state.reasoningLevels).toEqual(["low", "medium", "high"]);
    expect(h.agentSessionIds).toEqual(["acp-session-new"]);
    expect(h.recordedPids).toHaveLength(1);
  } finally {
    await h.stop();
  }
});

test("a resumed conversation loads its id and imports replayed history", async () => {
  const h = await harness({
    how: "resume",
    agentSessionId: "old-session",
    hasPersistedHistory: false,
    sendInitialPrompt: () => undefined,
    env: { FAKE_ACP_LOAD_REPLAY: "1" },
  });
  try {
    h.driver.start();
    await h.driver.whenReady();
    const requests = await h.requests();
    expect(requests.find((entry) => entry.method === "session/load")?.params).toMatchObject({
      sessionId: "old-session",
    });
    expect(requests.some((entry) => entry.method === "session/new")).toBe(false);
    expect(item(h.timeline, "user-message")).toMatchObject({ text: "earlier question" });
    expect(item(h.timeline, "assistant-message")).toMatchObject({
      text: "earlier answer",
      streaming: false,
    });
    expect(h.initialPrompts).toEqual([null]);
  } finally {
    await h.stop();
  }
});

test("persisted history suppresses the replay but still loads the conversation", async () => {
  const h = await harness({
    how: "resume",
    agentSessionId: "old-session",
    hasPersistedHistory: true,
    sendInitialPrompt: () => undefined,
    env: { FAKE_ACP_LOAD_REPLAY: "1" },
  });
  try {
    h.driver.start();
    await h.driver.whenReady();
    expect((await h.requests()).some((entry) => entry.method === "session/load")).toBe(true);
    expect(h.items()).toEqual([]);
    expect(h.initialPrompts).toEqual([null]);
  } finally {
    await h.stop();
  }
});

test("streams text, reasoning and an edit diff; the prompt response settles the turn", async () => {
  const h = await harness();
  try {
    h.driver.start();
    await h.driver.whenReady();
    const receipt = h.driver.send("please edit a file", "prompt");
    await expect(receipt.outcome).resolves.toBeNull();
    await until(() => h.timeline.state.turn === "settled", "the settled turn");
    expect(item(h.timeline, "reasoning")).toMatchObject({
      text: "thinking about it",
      streaming: false,
    });
    expect(item(h.timeline, "assistant-message")).toMatchObject({
      text: "reply:please edit a file",
      streaming: false,
    });
    const call = item(h.timeline, "tool-call");
    expect(call).toMatchObject({
      id: "tool-call-1",
      name: "Edit a file",
      status: "done",
      output: "edited",
      diff: { path: "/repo/src/a.ts" },
    });
    expect(call?.diff?.text).toContain("-two");
    expect(call?.diff?.text).toContain("+TWO");
    await expect(receipt.boundary).resolves.toBe("settled");
    expect(h.statuses.at(-1)).toMatchObject({ state: "done" });
  } finally {
    await h.stop();
  }
});

test("cancel answers session/cancel and the turn ends aborted", async () => {
  const h = await harness({ env: { FAKE_ACP_HANG_PROMPT: "1" } });
  try {
    h.driver.start();
    await h.driver.whenReady();
    const receipt = h.driver.send("please hang", "prompt");
    await until(() => h.timeline.state.turn === "working", "the running turn");
    await h.driver.abort();
    await until(() => h.timeline.state.turn === "aborted", "the aborted turn");
    await expect(receipt.outcome).resolves.toBeNull();
    await expect(receipt.boundary).resolves.toBe("aborted");
    const cancel = (await h.requests()).find((entry) => entry.method === "session/cancel");
    expect(cancel?.params["sessionId"]).toBe("acp-session-new");
    expect(item(h.timeline, "assistant-message")).toMatchObject({ streaming: false });
  } finally {
    await h.stop();
  }
});

test("a permission request becomes a select item and its answer reaches the agent", async () => {
  const h = await harness();
  try {
    h.driver.start();
    await h.driver.whenReady();
    const receipt = h.driver.send("permission please", "prompt");
    await until(() => item(h.timeline, "user-request") !== undefined, "the permission request");
    const request = item(h.timeline, "user-request")!;
    expect(request).toMatchObject({
      request: "select",
      title: "Run a command",
      status: "pending",
    });
    expect(request.options.map((option) => option.value)).toEqual(["allow-once", "deny-once"]);
    expect(h.statuses.some((status) => status.kind === "permission")).toBe(true);
    h.driver.respond(request.id, "allow-once");
    await until(
      () => item(h.timeline, "assistant-message")?.text.includes("selected:allow-once") === true,
      "the agent's answer",
    );
    await expect(receipt.outcome).resolves.toBeNull();
    expect(item(h.timeline, "user-request")).toMatchObject({
      status: "answered",
      answer: "allow-once",
    });
  } finally {
    await h.stop();
  }
});

test("setModel and setReasoning write the session config options and report the result", async () => {
  const h = await harness();
  try {
    h.driver.start();
    await h.driver.whenReady();
    await h.driver.setModel({ provider: null, id: "gemini-test-high" });
    expect(h.driver.state.model).toMatchObject({ id: "gemini-test-high" });
    await h.driver.setReasoning("high");
    expect(h.driver.state.reasoning).toBe("high");
    const writes = (await h.requests()).filter(
      (entry) => entry.method === "session/set_config_option",
    );
    expect(writes.map((entry) => entry.params)).toEqual([
      { sessionId: "acp-session-new", configId: "model", value: "gemini-test-high" },
      { sessionId: "acp-session-new", configId: "thought_level", value: "high" },
    ]);
    await expect(h.driver.setModel({ provider: null, id: "missing" })).rejects.toBeInstanceOf(
      ChatModelUnsupportedError,
    );
    await expect(h.driver.setReasoning("missing")).rejects.toBeInstanceOf(
      ChatReasoningUnsupportedError,
    );
  } finally {
    await h.stop();
  }
});

test("the launch prompt is handed over only when the conversation is empty", async () => {
  const h = await harness({ prompt: "first work" });
  try {
    h.driver.start();
    await until(
      () => item(h.timeline, "assistant-message")?.text === "reply:first work",
      "the first turn",
    );
    await until(() => h.timeline.state.turn === "settled", "the settled first turn");
    expect(item(h.timeline, "user-message")).toMatchObject({ text: "first work" });
    expect(item(h.timeline, "assistant-message")).toMatchObject({
      text: "reply:first work",
      streaming: false,
    });
  } finally {
    await h.stop();
  }
});

test("a stopped driver rejects work and releases its writer record", async () => {
  const h = await harness();
  try {
    h.driver.start();
    await h.driver.whenReady();
    await h.stop();
    expect(h.driver.closed).toBe(true);
    expect(h.released()).toBe(true);
    expect(() => h.driver.send("after stop", "prompt")).toThrow("the chat frontend is not running");
    await expect(h.exited).resolves.toBeNull();
  } finally {
    await h.stop();
  }
});

test("a configured ACP agent's own id names it in the driver's refusals", async () => {
  const h = await harness({ name: "my-acp" });
  try {
    h.driver.start();
    await h.driver.whenReady();
    expect(() => h.driver.send("more", "steer")).toThrow(
      "my-acp does not steer a running turn; queue a follow-up",
    );
  } finally {
    await h.stop();
  }
});

test("forwards images as ACP image blocks and files as resource links", async () => {
  const h = await harness();
  const imagePath = join(h.cwd, "shot.png");
  const filePath = join(h.cwd, "notes.txt");
  await writeFile(imagePath, "png-bytes");
  await writeFile(filePath, "hello");
  try {
    h.driver.start();
    await h.driver.whenReady();
    const receipt = h.driver.send("look", "prompt", undefined, [
      {
        id: "att-image",
        mimeType: "image/png",
        filename: "shot.png",
        byteSize: 9,
        storagePath: imagePath,
      },
      {
        id: "att-file",
        mimeType: "text/plain",
        filename: "notes.txt",
        byteSize: 5,
        storagePath: filePath,
      },
    ]);
    await expect(receipt.outcome).resolves.toBeNull();
    const prompt = (await h.requests()).find((entry) => entry.method === "session/prompt");
    expect(prompt?.params["prompt"]).toEqual([
      { type: "text", text: "look" },
      {
        type: "image",
        mimeType: "image/png",
        data: Buffer.from("png-bytes").toString("base64"),
      },
      {
        type: "resource_link",
        uri: `file://${filePath}`,
        name: "notes.txt",
        mimeType: "text/plain",
      },
    ]);
    expect(item(h.timeline, "user-message")?.attachments).toHaveLength(2);
  } finally {
    await h.stop();
  }
});

test("modelCatalog respects a passed shared deadline and returns unprobed models as partial", async () => {
  const h = await harness();
  try {
    h.driver.start();
    await h.driver.whenReady();
    const expired = Date.now() - 1;
    const before = (await h.requests()).length;
    const result = await h.driver.modelCatalog(expired);
    expect(result.partial).toBe(true);
    expect(result.models).toEqual([
      { provider: null, id: "gemini-test-low", name: "Gemini Test Low" },
      { provider: null, id: "gemini-test-high", name: "Gemini Test High" },
    ]);
    await h.driver.discardSession(expired - Date.now());
    // No probing, restore, or cleanup requests should be issued after the shared deadline expired.
    expect((await h.requests()).length).toBe(before);
  } finally {
    await h.stop();
  }
});
