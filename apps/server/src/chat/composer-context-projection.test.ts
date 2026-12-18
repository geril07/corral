import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import type { ChatItem } from "@corral/protocol/chat";
import { AcpDriver } from "./acp-driver.ts";
import { ClaudeDriver } from "./claude-driver.ts";
import { PiDriver } from "./pi-driver.ts";
import type { ChatDispatchAttachment } from "./chat-driver.ts";
import { ChatTimeline } from "./timeline.ts";
import { FAKE_BIN, useFakeAgents } from "../../test/fake-agents.ts";
import { FakeClaudeSdk } from "../../test/fake-agents/fake-claude-sdk.ts";

useFakeAgents();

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
    const blocks = sdk.onlyQuery.received[0]?.message.content as Array<{
      type: string;
      text?: string;
    }>;
    const wire = blocks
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
