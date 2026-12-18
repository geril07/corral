import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import type { ChatItem } from "@corral/protocol/chat";
import { ConfigState } from "@corral/protocol/config";
import { CHAT_DRIVER_REGISTRY } from "./chat-drivers.ts";
import { ClaudeDriver, claudeChatDriver } from "./claude-driver.ts";
import { FAKE_BIN, useFakeAgents } from "../../test/fake-agents.ts";
import { FakeClaudeSdk } from "../../test/fake-agents/fake-claude-sdk.ts";
import { useServer, within } from "../../test/server-fixture.ts";

useFakeAgents();

const claudeSdk = new FakeClaudeSdk({
  commands: [{ name: "compact", description: "Compact", argumentHint: "" }],
});
const server = useServer({
  claudeSdk,
  chat: {
    readyTimeoutMs: 5000,
    dialogTimeoutMs: 2000,
    exitGraceMs: 400,
    drivers: {
      ...CHAT_DRIVER_REGISTRY,
      claude: {
        ...claudeChatDriver,
        create: (launch) => new ClaudeDriver(launch, claudeSdk),
      },
    },
  },
});

async function waitForItems(
  api: Awaited<ReturnType<typeof server.rpc>>,
  sessionId: string,
  predicate: (items: ChatItem[]) => boolean,
): Promise<ChatItem[]> {
  let latest: ChatItem[] = [];
  await expect
    .poll(
      async () => {
        const page = await api.chat.history({ sessionId, limit: 100 });
        latest = page.items.map((entry) => entry.item);
        return predicate(latest);
      },
      { timeout: 10_000 },
    )
    .toBe(true);
  return latest;
}

test("switching provider dispatches a queued $skill prompt with the executing provider's rules and ignores handoff mentions", async () => {
  const piHome = join(server.scratchDir, "pi-home");
  const claudeConfig = join(server.scratchDir, "claude-config");
  await mkdir(piHome, { recursive: true });
  await mkdir(join(claudeConfig, "skills", "review"), { recursive: true });
  await mkdir(join(claudeConfig, "skills", "old"), { recursive: true });
  await writeFile(
    join(claudeConfig, "skills", "review", "SKILL.md"),
    "---\ndescription: Review skill\n---\nBody\n",
  );
  await writeFile(
    join(claudeConfig, "skills", "old", "SKILL.md"),
    "---\ndescription: Old skill\n---\nBody\n",
  );
  await mkdir(server.configDir, { recursive: true });
  const api = await server.rpc();
  const configStream = await api.config.watch();
  const configIter = configStream[Symbol.asyncIterator]();
  await configIter.next();
  await writeFile(
    join(server.configDir, "settings.json"),
    JSON.stringify({
      agents: {
        pi: { command: join(FAKE_BIN, "pi") },
        claude: { command: join(FAKE_BIN, "claude") },
      },
    }),
  );
  ConfigState.parse((await within(configIter.next(), "switch config")).value);
  await configIter.return?.();

  vi.stubEnv("FAKE_PI_RPC_HOME", piHome);
  vi.stubEnv("FAKE_PI_RPC_DIALOG", "none");
  vi.stubEnv("FAKE_PI_RPC_DELAY_MS", "10");
  vi.stubEnv("CLAUDE_CONFIG_DIR", claudeConfig);

  const task = await api.tasks.create({
    projectId: null,
    title: "Switch skill dispatch",
    prompt: "first mention $old on pi",
    agent: { kind: "pi" },
    workspace: { type: "scratch" },
  });
  const sessionId = task.primarySessionId!;

  // Wait for the initial Pi turn to settle so provider switch cuts over cleanly.
  await waitForItems(api, sessionId, (items) =>
    items.some((item) => item.kind === "assistant-message" && !item.streaming),
  );

  // Switch to Claude with a prompt containing $review; the handoff contains "$old" from Pi.
  await api.chat.switchProvider({
    sessionId,
    target: { kind: "claude", profileId: null, profileRevision: null, model: null, level: null },
    text: "now run $review",
    mode: "prompt",
  });

  await expect.poll(() => claudeSdk.queries.length, { timeout: 10_000 }).toBe(1);
  await claudeSdk.onlyQuery.whenPrompted(1);

  const wireContent = claudeSdk.onlyQuery.received[0]!.message.content;
  expect(Array.isArray(wireContent)).toBe(true);
  const blocks = wireContent as Array<{ type: string; text?: string }>;
  // Final block expands only the live $review mention; handoff's $old stays untouched plain text.
  expect(blocks.at(-1)).toEqual({ type: "text", text: "/review" });
  expect(blocks[0]?.text).toContain("$old");
  expect(blocks[0]?.text).not.toContain("/old");

  // Projected timeline preserves the canonical `$review` wording.
  const items = await waitForItems(api, sessionId, (rows) =>
    rows.some((item) => item.kind === "user-message" && item.text.includes("$review")),
  );
  expect(
    items.some((item) => item.kind === "user-message" && item.text.includes("now run $review")),
  ).toBe(true);
});
