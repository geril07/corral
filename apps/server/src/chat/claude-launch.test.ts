import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { ClaudeDriver, claudeChatDriver } from "./claude-driver.ts";
import { ChatService } from "./chat-service.ts";
import type { ChatDriverRegistration, ChatLaunchRequest } from "./chat-driver.ts";
import { FAKE_BIN } from "../../test/fake-agents.ts";
import {
  FakeClaudeSdk,
  assistantText,
  resultSuccess,
} from "../../test/fake-agents/fake-claude-sdk.ts";

const COMMAND = join(FAKE_BIN, "claude");
const SESSION_ID = "11111111-2222-4333-8444-555555555555";

function processEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
}

test("a pre-launch Claude model and effort are applied before the first prompt", async () => {
  const root = await mkdtemp(join(tmpdir(), "corral-claude-launch-"));
  const state: { model: string | undefined; efforts: unknown[] } = {
    model: undefined,
    efforts: [],
  };
  const sdk = new FakeClaudeSdk({
    turn: (query, text) => {
      state.model = query.options.model;
      state.efforts = [...query.effortCalls];
      query.emit(assistantText("first-answer", `Echo: ${text}`));
      query.emit(resultSuccess());
    },
  });
  // The server's own chat registry uses the build SDK; this keeps the same driver over the seam
  // a driver unit test uses, so the service's launch path is what the assertion exercises.
  const registration: ChatDriverRegistration = {
    ...claudeChatDriver,
    create: (launch) => new ClaudeDriver(launch, sdk),
  };
  const service = new ChatService({
    dataDir: root,
    drivers: { claude: registration },
    timeouts: { readyTimeoutMs: 5000, exitGraceMs: 400, writerWaitMs: 1000, dialogTimeoutMs: 1000 },
  });
  const sessionId = "claude-launch";
  const request: ChatLaunchRequest = {
    sessionId,
    kind: "claude",
    command: COMMAND,
    cwd: root,
    env: processEnv(),
    model: "sonnet",
    provider: null,
    expectedModel: { provider: null, id: "sonnet" },
    profileId: null,
    agentSessionId: SESSION_ID,
    how: "start",
    prompt: "claude first turn",
    onStatus: () => undefined,
    onExit: () => undefined,
  };
  try {
    // This is what the session service does before the frontend exists: the explicit picker
    // choice is stored first, so the first prompt cannot outrun it.
    service.initializeSelection(
      sessionId,
      { kind: "claude", profileId: null },
      { model: { provider: null, id: "sonnet" }, level: "high" },
      true,
    );
    await service.launch(request);

    const deadline = Date.now() + 5000;
    while (sdk.queries.length === 0) {
      if (Date.now() > deadline) throw new Error("the driver did not open its SDK query");
      // oxlint-disable-next-line no-await-in-loop -- the driver opens the query asynchronously
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await sdk.onlyQuery.whenPrompted(1);
    expect(sdk.onlyQuery.received[0]?.message).toMatchObject({ content: "claude first turn" });
    // The launch options carry the model, and the accepted effort reached the same query before
    // the text did.
    expect(state.model).toBe("sonnet");
    expect(state.efforts).toContain("high");
  } finally {
    await service.closeAll();
    await rm(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
}, 20_000);
