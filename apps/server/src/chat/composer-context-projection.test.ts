import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import type { ChatItem } from "@corral/protocol/chat";
import type { ReviewCommentRecord } from "@corral/protocol/composer-context";
import { AcpDriver } from "./acp-driver.ts";
import { ClaudeDriver } from "./claude-driver.ts";
import { OpenCodeDriver } from "./opencode-driver.ts";
import { OpenCodeServers } from "./opencode-server.ts";
import { PiDriver } from "./pi-driver.ts";
import type { ChatDispatchAttachment } from "./chat-driver.ts";
import { ChatTimeline } from "./timeline.ts";
import { FAKE_BIN, useFakeAgents } from "../../test/fake-agents.ts";
import { FakeClaudeSdk } from "../../test/fake-agents/fake-claude-sdk.ts";

const agents = useFakeAgents();

const ACP_SCRIPT = join(import.meta.dirname, "../../test/fake-agents/acp-agent.mjs");
const PROCESS_ENV = Object.fromEntries(
  Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
);

const tempRoots: string[] = [];
afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempAttachment(
  prefix: string,
  filename: string,
  mimeType: string,
  content: Buffer,
): Promise<{ root: string; attachment: ChatDispatchAttachment }> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  tempRoots.push(root);
  const storagePath = join(root, filename);
  await writeFile(storagePath, content);
  return {
    root,
    attachment: {
      id: "att-file-1",
      filename,
      mimeType,
      byteSize: content.byteLength,
      storagePath,
    },
  };
}

function userMessages(timeline: ChatTimeline): Extract<ChatItem, { kind: "user-message" }>[] {
  return timeline
    .snapshot()
    .items.map((entry) => entry.item)
    .filter(
      (item): item is Extract<ChatItem, { kind: "user-message" }> => item.kind === "user-message",
    );
}

test("ClaudeDriver projects inline context on wire while keeping canonical text in timeline", async () => {
  const { root, attachment } = await makeTempAttachment(
    "corral-ctx-claude-",
    "report.pdf",
    "application/pdf",
    Buffer.from("%PDF-1.4"),
  );
  const sdk = new FakeClaudeSdk();
  const timeline = new ChatTimeline(0);
  const driver = new ClaudeDriver(
    {
      sessionId: "s-claude",
      timeline,
      command: join(FAKE_BIN, "claude"),
      args: [],
      cwd: root,
      env: PROCESS_ENV,
      model: null,
      how: "start",
      prompt: null,
      agentSessionId: "11111111-2222-4333-8444-555555555555",
      writer: { record: () => undefined, release: () => undefined },
      onStatus: () => undefined,
      onExit: () => undefined,
      dialogTimeoutMs: 2000,
      readyTimeoutMs: 5000,
      exitGraceMs: 400,
    },
    sdk,
  );
  try {
    driver.start();
    await driver.whenReady();
    const canonical = "Summarize [report.pdf](corral-context://v1/file/att-file-1) please";
    driver.send(canonical, "prompt", undefined, [attachment]);
    await sdk.onlyQuery.whenPrompted(1);

    // Timeline stores the canonical Markdown link — never the provider envelope.
    const users = userMessages(timeline);
    expect(users).toHaveLength(1);
    expect(users[0]?.text).toBe(canonical);

    // Wire payload replaces the inline link and appends the metadata envelope.
    const rawContent = sdk.onlyQuery.received[0]?.message.content;
    const wire =
      typeof rawContent === "string"
        ? rawContent
        : (rawContent as Array<{ type: string; text?: string }>)
            .filter((block) => block.type === "text")
            .map((block) => block.text ?? "")
            .join("\n");
    expect(wire).toContain("[File: report.pdf; ref=att-file-1]");
    expect(wire).toContain('<corral_context version="1">');
    expect(wire).toContain("attachmentId: att-file-1");
    expect(wire).not.toContain("corral-context://v1/file/att-file-1");
  } finally {
    await driver.stop();
  }
});

test("AcpDriver projects inline context on wire while keeping canonical text in timeline", async () => {
  const { root, attachment } = await makeTempAttachment(
    "corral-ctx-acp-",
    "notes.txt",
    "text/plain",
    Buffer.from("hello"),
  );
  const logPath = join(root, "acp.jsonl");
  const timeline = new ChatTimeline(0);
  const driver = new AcpDriver(
    {
      sessionId: "s-acp",
      timeline,
      command: process.execPath,
      args: [ACP_SCRIPT],
      cwd: root,
      env: { ...PROCESS_ENV, FAKE_ACP_LOG: logPath },
      model: null,
      how: "start",
      prompt: null,
      agentSessionId: null,
      writer: { record: () => undefined, release: () => undefined },
      onStatus: () => undefined,
      onExit: () => undefined,
      dialogTimeoutMs: 2000,
      readyTimeoutMs: 5000,
      exitGraceMs: 400,
    },
    "antigravity",
  );
  try {
    driver.start();
    await driver.whenReady();
    const canonical = "Read [notes.txt](corral-context://v1/file/att-file-1)";
    const receipt = driver.send(canonical, "prompt", undefined, [attachment]);
    await expect(receipt.outcome).resolves.toBeNull();

    const users = userMessages(timeline);
    expect(users).toHaveLength(1);
    expect(users[0]?.text).toBe(canonical);

    const log = await readFile(logPath, "utf8");
    const promptLine = log
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown> })
      .find((entry) => entry.method === "session/prompt");
    const blocks = promptLine?.params["prompt"] as Array<{ type: string; text?: string }>;
    const wire = blocks.find((block) => block.type === "text")?.text ?? "";
    expect(wire).toContain("[File: notes.txt; ref=att-file-1]");
    expect(wire).toContain('<corral_context version="1">');
    expect(wire).toContain("attachmentId: att-file-1");
    expect(wire).not.toContain("corral-context://v1/file/att-file-1");
  } finally {
    await driver.stop();
  }
});

test("PiDriver projects inline context on wire while keeping canonical text in timeline", async () => {
  const { root, attachment } = await makeTempAttachment(
    "corral-ctx-pi-",
    "spec.txt",
    "text/plain",
    Buffer.from("spec body"),
  );
  const timeline = new ChatTimeline(0);
  const driver = new PiDriver({
    sessionId: "s-pi",
    timeline,
    command: join(FAKE_BIN, "pi"),
    args: ["--no-extensions", "--mode", "rpc", "--session-id", "pi-ctx-test"],
    cwd: root,
    env: {
      ...PROCESS_ENV,
      FAKE_PI_RPC_HOME: root,
      FAKE_PI_RPC_DIALOG: "none",
      FAKE_PI_RPC_DELAY_MS: "5",
    },
    model: null,
    how: "start",
    prompt: null,
    agentSessionId: "pi-ctx-test",
    writer: { record: () => undefined, release: () => undefined },
    onStatus: () => undefined,
    onExit: () => undefined,
    dialogTimeoutMs: 2000,
    readyTimeoutMs: 5000,
    exitGraceMs: 400,
  });
  try {
    driver.start();
    await driver.whenReady();
    const canonical = "Inspect [spec.txt](corral-context://v1/file/att-file-1)";
    const receipt = driver.send(canonical, "prompt", undefined, [attachment]);
    await expect(receipt.outcome).resolves.toBeNull();

    const users = userMessages(timeline);
    expect(users).toHaveLength(1);
    expect(users[0]?.text).toBe(canonical);

    const commandsFile = join(root, "pi-ctx-test.commands.json");
    let promptMessage = "";
    await expect
      .poll(async () => {
        try {
          const parsed = JSON.parse(await readFile(commandsFile, "utf8")) as Array<{
            text?: string;
          }>;
          promptMessage = parsed[0]?.text ?? "";
          return promptMessage.length > 0;
        } catch {
          return false;
        }
      })
      .toBe(true);
    expect(promptMessage).toContain("[File: spec.txt; ref=att-file-1]");
    expect(promptMessage).toContain('<corral_context version="1">');
    expect(promptMessage).toContain("attachmentId: att-file-1");
    expect(promptMessage).not.toContain("corral-context://v1/file/att-file-1");
  } finally {
    await driver.stop();
  }
});

test("ClaudeDriver projects reviewComments on wire while preserving canonical text and records in timeline", async () => {
  const root = await mkdtemp(join(tmpdir(), "corral-rc-claude-"));
  tempRoots.push(root);
  const sdk = new FakeClaudeSdk();
  const timeline = new ChatTimeline(0);
  const driver = new ClaudeDriver(
    {
      sessionId: "s-claude-rc",
      timeline,
      command: join(FAKE_BIN, "claude"),
      args: [],
      cwd: root,
      env: PROCESS_ENV,
      model: null,
      how: "start",
      prompt: null,
      agentSessionId: "11111111-2222-4333-8444-555555555556",
      writer: { record: () => undefined, release: () => undefined },
      onStatus: () => undefined,
      onExit: () => undefined,
      dialogTimeoutMs: 2000,
      readyTimeoutMs: 5000,
      exitGraceMs: 400,
    },
    sdk,
  );
  const reviewComment: ReviewCommentRecord = {
    id: "rc_1",
    path: "src/app.ts",
    source: "file",
    scope: "selection",
    section: "File comment",
    comment: "Avoid mutating input array.",
    excerpt: "items.sort();",
    fenceLanguage: "ts",
    startLine: 10,
    endLine: 12,
  };
  try {
    driver.start();
    await driver.whenReady();
    const canonical = "Fix [app.ts · L10–12](corral-context://v1/review-comment/rc_1)";
    driver.send(canonical, "prompt", undefined, undefined, Date.now(), [reviewComment]);
    await sdk.onlyQuery.whenPrompted(1);

    const users = userMessages(timeline);
    expect(users).toHaveLength(1);
    expect(users[0]?.text).toBe(canonical);
    expect(users[0]?.reviewComments).toEqual([reviewComment]);

    const rawContent = sdk.onlyQuery.received[0]?.message.content;
    const wire =
      typeof rawContent === "string"
        ? rawContent
        : (rawContent as Array<{ type: string; text?: string }>)
            .filter((block) => block.type === "text")
            .map((block) => block.text ?? "")
            .join("\n");
    expect(wire).toContain("[Review comment: app.ts · L10–12; ref=rc_1]");
    expect(wire).toContain('<corral_context version="1">');
    expect(wire).toContain('<context kind="review-comment" id="rc_1">');
    expect(wire).toContain("Avoid mutating input array.");
    expect(wire).not.toContain("corral-context://v1/review-comment/rc_1");
  } finally {
    await driver.stop();
  }
});

const SAMPLE_REVIEW_COMMENT: ReviewCommentRecord = {
  id: "rc_proj_1",
  path: "src/app.ts",
  source: "file",
  scope: "selection",
  section: "File comment",
  comment: "Avoid mutating input array.",
  excerpt: "items.sort();",
  fenceLanguage: "ts",
  startLine: 10,
  endLine: 12,
};

test("PiDriver projects reviewComments on wire while preserving canonical text and records in timeline", async () => {
  const root = await mkdtemp(join(tmpdir(), "corral-rc-pi-"));
  tempRoots.push(root);
  const timeline = new ChatTimeline(0);
  const driver = new PiDriver({
    sessionId: "s-pi-rc",
    timeline,
    command: join(FAKE_BIN, "pi"),
    args: ["--no-extensions", "--mode", "rpc", "--session-id", "pi-rc-test"],
    cwd: root,
    env: {
      ...PROCESS_ENV,
      FAKE_PI_RPC_HOME: root,
      FAKE_PI_RPC_DIALOG: "none",
      FAKE_PI_RPC_DELAY_MS: "5",
    },
    model: null,
    how: "start",
    prompt: null,
    agentSessionId: "pi-rc-test",
    writer: { record: () => undefined, release: () => undefined },
    onStatus: () => undefined,
    onExit: () => undefined,
    dialogTimeoutMs: 2000,
    readyTimeoutMs: 5000,
    exitGraceMs: 400,
  });
  try {
    driver.start();
    await driver.whenReady();
    const canonical = "Fix [app.ts · L10–12](corral-context://v1/review-comment/rc_proj_1)";
    const receipt = driver.send(canonical, "prompt", undefined, undefined, Date.now(), [
      SAMPLE_REVIEW_COMMENT,
    ]);
    await expect(receipt.outcome).resolves.toBeNull();

    const users = userMessages(timeline);
    expect(users).toHaveLength(1);
    expect(users[0]?.text).toBe(canonical);
    expect(users[0]?.reviewComments).toEqual([SAMPLE_REVIEW_COMMENT]);

    const commandsFile = join(root, "pi-rc-test.commands.json");
    let promptMessage = "";
    await expect
      .poll(async () => {
        try {
          const parsed = JSON.parse(await readFile(commandsFile, "utf8")) as Array<{
            text?: string;
          }>;
          promptMessage = parsed[0]?.text ?? "";
          return promptMessage.length > 0;
        } catch {
          return false;
        }
      })
      .toBe(true);
    expect(promptMessage).toContain("[Review comment: app.ts · L10–12; ref=rc_proj_1]");
    expect(promptMessage).toContain('<corral_context version="1">');
    expect(promptMessage).toContain('<context kind="review-comment" id="rc_proj_1">');
    expect(promptMessage).toContain("Avoid mutating input array.");
    expect(promptMessage).not.toContain("corral-context://v1/review-comment/rc_proj_1");
  } finally {
    await driver.stop();
  }
});

test("AcpDriver projects reviewComments on wire while preserving canonical text and records in timeline", async () => {
  const root = await mkdtemp(join(tmpdir(), "corral-rc-acp-"));
  tempRoots.push(root);
  const logPath = join(root, "acp.jsonl");
  const timeline = new ChatTimeline(0);
  const driver = new AcpDriver(
    {
      sessionId: "s-acp-rc",
      timeline,
      command: process.execPath,
      args: [ACP_SCRIPT],
      cwd: root,
      env: { ...PROCESS_ENV, FAKE_ACP_LOG: logPath },
      model: null,
      how: "start",
      prompt: null,
      agentSessionId: null,
      writer: { record: () => undefined, release: () => undefined },
      onStatus: () => undefined,
      onExit: () => undefined,
      dialogTimeoutMs: 2000,
      readyTimeoutMs: 5000,
      exitGraceMs: 400,
    },
    "antigravity",
  );
  try {
    driver.start();
    await driver.whenReady();
    const canonical = "Fix [app.ts · L10–12](corral-context://v1/review-comment/rc_proj_1)";
    const receipt = driver.send(canonical, "prompt", undefined, undefined, Date.now(), [
      SAMPLE_REVIEW_COMMENT,
    ]);
    await expect(receipt.outcome).resolves.toBeNull();

    const users = userMessages(timeline);
    expect(users).toHaveLength(1);
    expect(users[0]?.text).toBe(canonical);
    expect(users[0]?.reviewComments).toEqual([SAMPLE_REVIEW_COMMENT]);

    const log = await readFile(logPath, "utf8");
    const promptLine = log
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown> })
      .find((entry) => entry.method === "session/prompt");
    const blocks = promptLine?.params["prompt"] as Array<{ type: string; text?: string }>;
    const wire = blocks.find((block) => block.type === "text")?.text ?? "";
    expect(wire).toContain("[Review comment: app.ts · L10–12; ref=rc_proj_1]");
    expect(wire).toContain('<corral_context version="1">');
    expect(wire).toContain('<context kind="review-comment" id="rc_proj_1">');
    expect(wire).toContain("Avoid mutating input array.");
    expect(wire).not.toContain("corral-context://v1/review-comment/rc_proj_1");
  } finally {
    await driver.stop();
  }
});

test("OpenCodeDriver projects reviewComments on wire for both prompts and slash commands", async () => {
  const root = await mkdtemp(join(tmpdir(), "corral-rc-opencode-"));
  tempRoots.push(root);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
  const servers = new OpenCodeServers({ dataDir: root, readyTimeoutMs: 10_000, exitGraceMs: 500 });
  const server = await servers.acquire("chat:rc-test", {
    command: join(FAKE_BIN, "opencode"),
    cwd: root,
    env,
  });
  const timeline = new ChatTimeline(0);
  const driver = new OpenCodeDriver({
    sessionId: "s-opencode-rc",
    timeline,
    command: "opencode",
    args: [],
    cwd: root,
    env,
    model: null,
    how: "start",
    prompt: null,
    agentSessionId: "ses_rc000000000000000000000",
    server,
    writer: { record: () => undefined, release: () => undefined },
    dialogTimeoutMs: 3000,
    readyTimeoutMs: 5000,
    exitGraceMs: 500,
    onStatus: () => undefined,
    onExit: () => undefined,
  });
  try {
    driver.start();
    await driver.whenReady();

    // 1. Ordinary prompt with reviewComments.
    const canonical = "Fix [app.ts · L10–12](corral-context://v1/review-comment/rc_proj_1)";
    const receipt = driver.send(canonical, "prompt", undefined, undefined, Date.now(), [
      SAMPLE_REVIEW_COMMENT,
    ]);
    await expect(receipt.outcome).resolves.toBeNull();
    await receipt.boundary;

    const users = userMessages(timeline);
    expect(users[0]?.text).toBe(canonical);
    expect(users[0]?.reviewComments).toEqual([SAMPLE_REVIEW_COMMENT]);

    const readJournal = async () => {
      const raw = await readFile(agents.openCodeLog, "utf8").catch(() => "");
      return raw
        .trim()
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    };

    const promptEntry = (await readJournal()).find((entry) => entry["action"] === "prompt");
    const wire = typeof promptEntry?.["text"] === "string" ? promptEntry["text"] : "";
    expect(wire).toContain("[Review comment: app.ts · L10–12; ref=rc_proj_1]");
    expect(wire).toContain('<corral_context version="1">');
    expect(wire).toContain('<context kind="review-comment" id="rc_proj_1">');
    expect(wire).not.toContain("corral-context://v1/review-comment/rc_proj_1");
  } finally {
    await driver.stop();
    await servers.closeAll();
  }
});

test("OpenCodeDriver projects reviewComments into slash-command wireArgs", async () => {
  const root = await mkdtemp(join(tmpdir(), "corral-rc-opencode-cmd-"));
  tempRoots.push(root);
  const recordedCommands: Array<{ name?: string; text?: string }> = [];
  const sseClients = new Set<ServerResponse>();
  const httpServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.method === "GET" && url.pathname === "/api/event") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(`data: ${JSON.stringify({ type: "server.connected", data: {} })}\n\n`);
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/command") {
      json(200, { data: [{ name: "review", description: "Review code" }] });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/skill") {
      json(200, { data: [] });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/model") {
      json(200, { data: [] });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/session") {
      json(200, { data: { id: "ses_cmd00000000000000000000", time: { created: Date.now() } } });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/session/ses_cmd00000000000000000000") {
      json(200, { data: { id: "ses_cmd00000000000000000000", time: { created: Date.now() } } });
      return;
    }
    if (
      req.method === "GET" &&
      url.pathname === "/api/session/ses_cmd00000000000000000000/message"
    ) {
      json(200, { data: [], cursor: { next: null } });
      return;
    }
    if (
      req.method === "GET" &&
      url.pathname === "/api/session/ses_cmd00000000000000000000/permission"
    ) {
      json(200, { data: [] });
      return;
    }
    if (
      req.method === "POST" &&
      url.pathname === "/api/session/ses_cmd00000000000000000000/command"
    ) {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        recordedCommands.push(
          JSON.parse(Buffer.concat(chunks).toString("utf8")) as { name?: string; text?: string },
        );
        res.writeHead(204);
        res.end();
      });
      return;
    }
    json(404, { error: "not found" });
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
  const { port } = httpServer.address() as AddressInfo;

  const timeline = new ChatTimeline(0);
  const driver = new OpenCodeDriver({
    sessionId: "s-opencode-cmd-rc",
    timeline,
    command: "opencode",
    args: [],
    cwd: root,
    env: PROCESS_ENV,
    model: null,
    how: "start",
    prompt: null,
    agentSessionId: "ses_cmd00000000000000000000",
    server: { url: `http://127.0.0.1:${port}`, password: "test" },
    writer: { record: () => undefined, release: () => undefined },
    dialogTimeoutMs: 3000,
    readyTimeoutMs: 5000,
    exitGraceMs: 500,
    onStatus: () => undefined,
    onExit: () => undefined,
  });
  try {
    driver.start();
    await driver.whenReady();
    const slashText =
      "/review check [app.ts · L10–12](corral-context://v1/review-comment/rc_proj_1)";
    const receipt = driver.send(slashText, "prompt", undefined, undefined, Date.now(), [
      SAMPLE_REVIEW_COMMENT,
    ]);
    await expect(receipt.outcome).resolves.toBeNull();

    expect(recordedCommands).toHaveLength(1);
    expect(recordedCommands[0]?.name).toBe("review");
    expect(recordedCommands[0]?.text).toContain("[Review comment: app.ts · L10–12; ref=rc_proj_1]");
    expect(recordedCommands[0]?.text).toContain('<corral_context version="1">');
    expect(recordedCommands[0]?.text).toContain('<context kind="review-comment" id="rc_proj_1">');
    expect(recordedCommands[0]?.text).not.toContain("corral-context://v1/review-comment/rc_proj_1");
  } finally {
    await driver.stop();
    for (const res of sseClients) res.end();
    httpServer.closeAllConnections();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});
