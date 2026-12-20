import type { ChatItem, ChatProviderSwitch, ChatSessionState } from "@corral/protocol/chat";
import type { ReviewCommentRecord } from "@corral/protocol/composer-context";
import { ConfigState } from "@corral/protocol/config";
import { ACCESS_TOKEN_HEADER } from "@corral/protocol/handshake";
import { CHAT_ATTACHMENTS_PATH } from "@corral/protocol/rpc";
import { expect, test } from "vite-plus/test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DATABASE_FILE } from "../storage/database.ts";
import { SqliteChatRunStore } from "./chat-runs.ts";
import type { ChatDriver, ChatDriverRegistration, ChatDriverStart } from "./chat-driver.ts";
import { ChatTimeline } from "./timeline.ts";
import { useFakeAgents } from "../../test/fake-agents.ts";
import { addTask } from "../../test/project-fixture.ts";
import { useServer } from "../../test/server-fixture.ts";
import { sessionsOf } from "../../test/session-helpers.ts";

const SIZE = { cols: 80, rows: 24 };

interface ScriptedLaunch {
  kind: "pi" | "claude" | "opencode" | "antigravity";
  launch: ChatDriverStart;
  sent: string[];
  sentReviewComments: Array<readonly ReviewCommentRecord[] | undefined>;
  driver: ChatDriver;
  settleNext?: (() => void) | undefined;
}

function createScriptedHarness() {
  const launches: ScriptedLaunch[] = [];
  const sentByConversation = new Map<string, string[]>();
  let failNextClaudeSend = false;
  let failNextClaudeStart = false;
  let holdPiTurn = false;

  const makeDriver = (
    kind: "pi" | "claude" | "opencode" | "antigravity",
  ): ChatDriverRegistration => ({
    capabilities: {
      steer: true,
      followUp: true,
      approvals: false,
      modelSwitch: true,
      reasoningLevels: true,
    },
    args: () => [],
    create(launch: ChatDriverStart): ChatDriver {
      const timeline: ChatTimeline = launch.timeline;
      const record: ScriptedLaunch = {
        kind,
        launch,
        sent: [],
        sentReviewComments: [],
        driver: null as unknown as ChatDriver,
      };
      let closed = false;
      let msgSeq = 0;
      let activeBoundary: PromiseWithResolvers<"settled" | "aborted"> | undefined;

      const driver: ChatDriver = {
        sessionId: launch.sessionId,
        timeline,
        get state(): ChatSessionState {
          return timeline.state;
        },
        get closed(): boolean {
          return closed;
        },
        start() {
          if (kind === "antigravity" && launch.agentSessionId === null) {
            launch.onAgentSessionId?.("acp-session-discovered-1");
          }
          timeline.setState({
            turn: "idle",
            model: {
              provider: kind === "claude" ? null : "stub",
              id: launch.model ?? `${kind}-model-1`,
              name: launch.model ?? `${kind}-model-1`,
            },
            models: [
              {
                provider: kind === "claude" ? null : "stub",
                id: `${kind}-model-1`,
                name: `${kind}-model-1`,
                reasoningLevels: ["low", "high"],
              },
              {
                provider: kind === "claude" ? null : "stub",
                id: `${kind}-model-2`,
                name: `${kind}-model-2`,
                reasoningLevels: ["low", "high"],
              },
            ],
            reasoning: "low",
            reasoningLevels: ["low", "high"],
          });
        },
        async whenReady() {
          if (kind === "claude" && failNextClaudeStart) {
            failNextClaudeStart = false;
            throw new Error("simulated claude startup failure");
          }
        },
        async stop() {
          if (closed) return;
          closed = true;
          launch.onExit(null);
        },
        send(text, mode, _selection, _attachments, acceptedAt, reviewComments) {
          record.sent.push(text);
          record.sentReviewComments.push(reviewComments);
          const convKey = launch.agentSessionId ?? launch.sessionId;
          sentByConversation.set(convKey, [...(sentByConversation.get(convKey) ?? []), text]);
          if (kind === "claude" && failNextClaudeSend) {
            failNextClaudeSend = false;
            throw new Error("simulated claude dispatch failure");
          }
          const userId = `${kind}-u-${++msgSeq}`;
          const assistantId = `${kind}-a-${msgSeq}`;
          timeline.put({
            kind: "user-message",
            id: userId,
            text,
            ...(acceptedAt === undefined ? {} : { acceptedAt }),
            ...(reviewComments === undefined || reviewComments.length === 0
              ? {}
              : { reviewComments: [...reviewComments] }),
          });
          timeline.setState({ turn: "working" });
          const boundary =
            mode === "prompt" ? Promise.withResolvers<"settled" | "aborted">() : undefined;
          if (boundary !== undefined) activeBoundary = boundary;

          const finish = () => {
            if (closed) return;
            timeline.put({
              kind: "assistant-message",
              id: assistantId,
              text: `${kind} reply: ${text.slice(-30)}`,
              streaming: false,
            });
            timeline.setState({ turn: "settled" });
            if (boundary !== undefined) {
              boundary.resolve("settled");
              if (activeBoundary === boundary) activeBoundary = undefined;
            }
          };

          if (kind === "pi" && holdPiTurn) {
            holdPiTurn = false;
            record.settleNext = finish;
          } else {
            queueMicrotask(finish);
          }

          return {
            id: userId,
            outcome: Promise.resolve(null),
            ...(boundary === undefined ? {} : { boundary: boundary.promise }),
          };
        },
        async abort() {
          timeline.setState({ turn: "aborted" });
          activeBoundary?.resolve("aborted");
          activeBoundary = undefined;
        },
        respond() {},
        async setModel(model) {
          timeline.setState({
            model: { provider: model.provider, id: model.id, name: model.id },
          });
        },
        async setReasoning(level) {
          timeline.setState({ reasoning: level });
        },
        async readHistory() {
          const convKey = launch.agentSessionId ?? launch.sessionId;
          const convSent = sentByConversation.get(convKey) ?? [];
          return {
            turns: [
              {
                prompt: {
                  kind: "user-message",
                  id: `${kind}-u-1`,
                  text: convSent[0] ?? "",
                },
                nativeId: null,
                items: [
                  {
                    kind: "assistant-message",
                    id: `${kind}-a-1`,
                    text: `${kind} reply`,
                    streaming: false,
                  },
                ],
              },
              {
                prompt: {
                  kind: "user-message",
                  id: `${kind}-external-u`,
                  text: "external trailing turn",
                },
                nativeId: null,
                items: [
                  {
                    kind: "assistant-message",
                    id: `${kind}-external-a`,
                    text: "external trailing reply",
                    streaming: false,
                  },
                ],
              },
            ],
          };
        },
      };
      record.driver = driver;
      launches.push(record);
      return driver;
    },
  });

  return {
    launches,
    failClaudeStart: () => {
      failNextClaudeStart = true;
    },
    setFailNextClaudeSend: (value: boolean) => {
      failNextClaudeSend = value;
    },
    setHoldPiTurn: (value: boolean) => {
      holdPiTurn = value;
    },
    drivers: {
      pi: makeDriver("pi"),
      claude: makeDriver("claude"),
      opencode: makeDriver("opencode"),
      antigravity: makeDriver("antigravity"),
    },
  };
}

const harness = createScriptedHarness();
const server = useServer({ chat: { drivers: harness.drivers } });
useFakeAgents();

function readRuns(dataDir: string, sessionId: string) {
  const db = new DatabaseSync(join(dataDir, DATABASE_FILE));
  try {
    return new SqliteChatRunStore(db).list(sessionId);
  } finally {
    db.close();
  }
}

function readQueue(dataDir: string, sessionId: string) {
  const db = new DatabaseSync(join(dataDir, DATABASE_FILE));
  try {
    return db
      .prepare(
        "SELECT id, text, selection, switch_target, attachment_ids, status, created_at FROM chat_queue WHERE session_id = ? ORDER BY rowid",
      )
      .all(sessionId);
  } finally {
    db.close();
  }
}

async function uploadAttachment(sessionId: string): Promise<string> {
  const url = new URL(CHAT_ATTACHMENTS_PATH, server.url.replace(/^ws/, "http"));
  url.searchParams.set("sessionId", sessionId);
  url.searchParams.set("filename", "switch-note.txt");
  const response = await fetch(url, {
    method: "POST",
    headers: {
      [ACCESS_TOKEN_HEADER]: server.accessToken,
      "content-type": "text/plain",
    },
    body: new Blob([Uint8Array.from(Buffer.from("switch this file"))]),
  });
  expect([200, 201]).toContain(response.status);
  const body = (await response.json()) as { attachment: { id: string } };
  return body.attachment.id;
}

/** Writes the server config and waits for the watcher to report the expected state. */
async function writeConfig(
  value: unknown,
  until: (state: ConfigState) => boolean,
): Promise<ConfigState> {
  await mkdir(server.configDir, { recursive: true });
  await writeFile(join(server.configDir, "settings.json"), JSON.stringify(value));
  const api = await server.rpc();
  const updates = await api.config.watch();
  try {
    for await (const raw of updates) {
      const state = ConfigState.parse(raw);
      if (until(state)) return state;
    }
    throw new Error("config.watch ended before the expected state");
  } finally {
    await updates.return?.();
  }
}

test("single main agent invariant refuses a second agent on the same task while allowing shells", async () => {
  const { api, task } = await addTask(server, "Single agent");
  const primary = await api.sessions.start({
    taskId: task.id,
    kind: "pi",
    size: SIZE,
  });

  await expect(
    api.sessions.start({ taskId: task.id, kind: "claude", size: SIZE }),
  ).rejects.toMatchObject({
    code: "TASK_AGENT_EXISTS",
    data: { taskId: task.id, sessionId: primary.id },
  });

  // Task terminals remain unrestricted alongside the single main agent.
  const term1 = await api.terminals.create({ taskId: task.id, size: SIZE });
  const term2 = await api.terminals.create({ taskId: task.id, size: SIZE });
  expect([term1.taskId, term2.taskId]).toEqual([task.id, task.id]);
});

test("chat.switchProvider cuts over under the same sessionId, hands off history, and scopes chat.reload to active run", async () => {
  harness.launches.length = 0;
  const { api, task } = await addTask(server, "Switch idle");
  const session = await api.sessions.start({
    taskId: task.id,
    kind: "pi",
    size: SIZE,
  });

  await api.chat.send({ sessionId: session.id, text: "First pi prompt", mode: "prompt" });
  await expect
    .poll(async () => (await api.chat.history({ sessionId: session.id })).items.length)
    .toBe(2);

  // Switch pi -> claude while idle.
  await api.chat.switchProvider({
    sessionId: session.id,
    target: { kind: "claude", model: { provider: null, id: "claude-model-2" } },
    text: "Continue in Claude",
  });

  await expect
    .poll(async () => (await api.chat.history({ sessionId: session.id })).items.length)
    .toBe(5);

  const history = await api.chat.history({ sessionId: session.id });
  const kinds = history.items.map((entry) => entry.item.kind);
  expect(kinds).toEqual([
    "user-message",
    "assistant-message",
    "provider-switch",
    "user-message",
    "assistant-message",
  ]);
  const divider = history.items[2]!.item as ChatProviderSwitch;
  expect(divider).toMatchObject({
    kind: "provider-switch",
    fromKind: "pi",
    toKind: "claude",
    toModel: { provider: null, id: "claude-model-2" },
    status: "switched",
    handoff: { includedItems: 2, omittedItems: 0, truncated: false },
  });

  const claudeLaunch = harness.launches.find((l) => l.kind === "claude")!;
  expect(claudeLaunch.sent[0]).toContain("<chat-history-summary>");
  expect(claudeLaunch.sent[0]).toContain("User: First pi prompt");
  expect(claudeLaunch.sent[0]).toContain("Continue in Claude");

  // Session projection reflects the new provider under the exact same sessionId.
  const listed = (await sessionsOf(api)).filter((s) => s.taskId === task.id);
  expect(listed).toHaveLength(1);
  expect(listed[0]).toMatchObject({
    id: session.id,
    kind: "claude",
    state: "running",
  });

  // chat_runs has ordinal 1 (ended) and ordinal 2 (active).
  const runs = readRuns(server.dataDir, session.id);
  expect(runs.map((r) => [r.ordinal, r.kind, r.status])).toEqual([
    [1, "pi", "ended"],
    [2, "claude", "active"],
  ]);

  // chat.reload scopes strictly to active run 2 without touching run 1's items.
  const reload = await api.chat.reload({ sessionId: session.id });
  expect(reload).toEqual({ status: "appended", addedCount: 2 });
  const afterReload = await api.chat.history({ sessionId: session.id });
  expect(afterReload.items.map((e) => e.item.id)).toContain("claude-external-u");
  expect(afterReload.items[0]!.item).toMatchObject({
    kind: "user-message",
    text: "First pi prompt",
  });
});

test("preflight failure keeps previous driver running; post-cutover failure retries without duplicating handoff", async () => {
  harness.launches.length = 0;
  const { api, task } = await addTask(server, "Preflight and retry");
  const session = await api.sessions.start({
    taskId: task.id,
    kind: "pi",
    size: SIZE,
  });
  await api.chat.send({ sessionId: session.id, text: "Before switch", mode: "prompt" });
  await expect
    .poll(async () => (await api.chat.history({ sessionId: session.id })).items.length)
    .toBe(2);

  // Preflight failure (unknown profile) leaves pi running and untouched.
  await expect(
    api.chat.switchProvider({
      sessionId: session.id,
      target: { kind: "claude", profileId: "missing-profile" },
      text: "Should not cut over",
    }),
  ).rejects.toMatchObject({ code: "LAUNCH_PROFILE_UNKNOWN" });
  expect((await sessionsOf(api)).find((s) => s.id === session.id)?.kind).toBe("pi");
  expect(harness.launches.filter((l) => l.kind === "claude")).toHaveLength(0);

  // Post-cutover dispatch failure records status = 'failed' and preserves prior items.
  harness.setFailNextClaudeSend(true);
  await expect(
    api.chat.switchProvider({
      sessionId: session.id,
      target: { kind: "claude" },
      text: "Retryable prompt",
    }),
  ).rejects.toMatchObject({ code: "CHAT_UNAVAILABLE" });

  const failedRuns = readRuns(server.dataDir, session.id);
  expect(failedRuns.map((r) => [r.ordinal, r.kind, r.status])).toEqual([
    [1, "pi", "ended"],
    [2, "claude", "failed"],
  ]);
  const failedHistory = await api.chat.history({ sessionId: session.id });
  const failedDivider = failedHistory.items.find(
    (entry): entry is { seq: number; item: ChatProviderSwitch } =>
      entry.item.kind === "provider-switch",
  )?.item;
  expect(failedDivider).toMatchObject({
    status: "failed",
    error: expect.any(String),
  });
  expect(failedDivider!.error!.length).toBeGreaterThan(0);

  // Retrying succeeds without duplicating the divider or the handoff wrapper.
  await api.chat.retrySwitch({ sessionId: session.id });
  await expect
    .poll(async () =>
      (await api.chat.history({ sessionId: session.id })).items.some(
        (entry) =>
          entry.item.kind === "assistant-message" && entry.item.text.includes("claude reply:"),
      ),
    )
    .toBe(true);
  const retriedHistory = await api.chat.history({ sessionId: session.id });
  const dividers = retriedHistory.items.filter((entry) => entry.item.kind === "provider-switch");
  expect(dividers).toHaveLength(1);
  expect((dividers[0]!.item as ChatProviderSwitch).status).toBe("switched");
  const claudeLaunches = harness.launches.filter((l) => l.kind === "claude");
  const lastPrompt = claudeLaunches.at(-1)!.sent[0]!;
  expect(lastPrompt.match(/<chat-history-summary>/g)).toHaveLength(1);
  expect(lastPrompt).toContain("Retryable prompt");
});

test("chat.switchProvider while working queues the switch behind the active turn without interrupting it", async () => {
  harness.launches.length = 0;
  harness.setHoldPiTurn(true);
  const { api, task } = await addTask(server, "Queued switch");
  const session = await api.sessions.start({
    taskId: task.id,
    kind: "pi",
    size: SIZE,
  });

  await api.chat.send({ sessionId: session.id, text: "Working turn", mode: "prompt" });
  const piLaunch = harness.launches.find((l) => l.kind === "pi")!;
  expect(piLaunch.driver.state.turn).toBe("working");

  // Queue provider switch while pi is still working.
  const queuedId = await api.chat.switchProvider({
    sessionId: session.id,
    target: { kind: "claude" },
    text: "Run after pi finishes",
    mode: "follow-up",
  });
  expect(queuedId).toMatch(/^queued:/);
  // Still on pi until the working turn finishes.
  expect((await sessionsOf(api)).find((s) => s.id === session.id)?.kind).toBe("pi");

  // Settle the pi turn; the queued switch should execute automatically.
  piLaunch.settleNext?.();
  await expect
    .poll(async () => (await sessionsOf(api)).find((s) => s.id === session.id)?.kind)
    .toBe("claude");
  await expect
    .poll(async () =>
      (await api.chat.history({ sessionId: session.id })).items.some(
        (entry: { item: ChatItem }) =>
          entry.item.kind === "assistant-message" && entry.item.text.includes("claude reply:"),
      ),
    )
    .toBe(true);
});

test("queued switch retry after restart preserves acceptance", async () => {
  harness.launches.length = 0;
  harness.setHoldPiTurn(true);
  const { api, task } = await addTask(server, "Queued retry");
  const { id: sessionId } = await api.sessions.start({ taskId: task.id, kind: "pi", size: SIZE });
  await api.chat.send({ sessionId, text: "Working", mode: "prompt" });
  const id = await api.chat.switchProvider({
    sessionId,
    target: { kind: "claude" },
    text: "Retry me",
    mode: "follow-up",
  });
  const acceptedAt = readQueue(server.dataDir, sessionId).find((row) => row["id"] === id)?.[
    "created_at"
  ];
  expect(acceptedAt).toEqual(expect.any(Number));
  harness.failClaudeStart();
  harness.launches[0]!.settleNext?.();
  await expect.poll(() => readRuns(server.dataDir, sessionId).at(-1)?.status).toBe("failed");
  const run = readRuns(server.dataDir, sessionId).at(-1)!;
  expect(run.handoffMeta?.pendingAcceptedAt).toBe(acceptedAt);
  await server.restart();
  const after = await server.rpc();
  await after.chat.retrySwitch({ sessionId });
  const history = await after.chat.history({ sessionId });
  const prompt = history.items.find(
    ({ item }) => item.kind === "user-message" && item.text.includes("Retry me"),
  )?.item;
  expect(prompt).toBeDefined();
  expect(prompt?.kind === "user-message" && prompt.acceptedAt).toBe(acceptedAt);
});

test("a staged provider target survives a restart without switching the running provider", async () => {
  harness.launches.length = 0;
  const { api, task } = await addTask(server, "Staged switch");
  const session = await api.sessions.start({
    taskId: task.id,
    kind: "pi",
    size: SIZE,
  });
  const target = {
    kind: "claude" as const,
    profileId: null,
    profileRevision: null,
    model: { provider: null, id: "claude-model-2" },
    level: null,
  };
  await api.chat.stageSwitch({ sessionId: session.id, target });
  const other = await server.rpc();
  const secondTarget = {
    ...target,
    kind: "claude" as const,
    model: { provider: null, id: "other-model" },
  };
  await other.chat.stageSwitch({ sessionId: session.id, target: secondTarget });

  const readStaged = () => {
    const db = new DatabaseSync(join(server.dataDir, DATABASE_FILE));
    try {
      const row = db
        .prepare("SELECT target FROM chat_staged_switches WHERE session_id = ?")
        .get(session.id);
      return typeof row?.["target"] === "string" ? JSON.parse(row["target"]) : null;
    } finally {
      db.close();
    }
  };
  // The last client's target is the server value both clients read.
  expect(readStaged()).toEqual(secondTarget);
  expect((await sessionsOf(api)).find((s) => s.id === session.id)?.kind).toBe("pi");

  await server.restart();
  const after = await server.rpc();
  expect(readStaged()).toEqual(secondTarget);
  expect((await sessionsOf(after)).find((s) => s.id === session.id)?.kind).toBe("pi");
  await after.chat.stageSwitch({ sessionId: session.id, target: null });
  expect(readStaged()).toBeNull();
});

test("a queued switch refused at the boundary keeps its text, file and target, and stays on the old provider", async () => {
  harness.launches.length = 0;
  harness.setHoldPiTurn(true);
  const { api, task } = await addTask(server, "Queued switch refusal");
  const session = await api.sessions.start({
    taskId: task.id,
    kind: "pi",
    size: SIZE,
  });

  await api.chat.send({ sessionId: session.id, text: "Working turn", mode: "prompt" });
  const piLaunch = harness.launches.find((l) => l.kind === "pi")!;
  const attachmentId = await uploadAttachment(session.id);

  const queuedId = await api.chat.switchProvider({
    sessionId: session.id,
    target: {
      kind: "claude",
      profileId: null,
      profileRevision: null,
      model: { provider: null, id: "claude-model-2" },
      level: null,
    },
    text: "Keep this with its file",
    mode: "follow-up",
    attachmentIds: [attachmentId],
  });

  // The target existed when queued; by the boundary its workspace is gone, so preflight refuses.
  await rm(task.workspacePath, { recursive: true, force: true });
  piLaunch.settleNext?.();

  await expect
    .poll(() => readQueue(server.dataDir, session.id).map((row) => [row["id"], row["status"]]))
    .toEqual([[queuedId, "undelivered"]]);
  const [row] = readQueue(server.dataDir, session.id);
  expect(row).toMatchObject({
    text: "Keep this with its file",
    attachment_ids: JSON.stringify([attachmentId]),
  });
  expect(JSON.parse(String(row!["switch_target"]))).toMatchObject({
    kind: "claude",
    model: { provider: null, id: "claude-model-2" },
  });
  expect((await sessionsOf(api)).find((s) => s.id === session.id)?.kind).toBe("pi");
  expect(harness.launches.filter((l) => l.kind === "claude")).toHaveLength(0);

  // A restart keeps the same recoverable row; it is never dispatched on its own.
  await server.restart();
  const after = await server.rpc();
  expect(readQueue(server.dataDir, session.id).map((entry) => entry["status"])).toEqual([
    "undelivered",
  ]);
  expect((await sessionsOf(after)).find((s) => s.id === session.id)?.kind).toBe("pi");
});

test("an explicit retry of a refused queued switch sends its captured payload once after recovery", async () => {
  harness.launches.length = 0;
  harness.setHoldPiTurn(true);
  const { api, task } = await addTask(server, "Retry refused switch");
  const session = await api.sessions.start({
    taskId: task.id,
    kind: "pi",
    size: SIZE,
  });
  await api.chat.send({ sessionId: session.id, text: "Working turn", mode: "prompt" });
  const piLaunch = harness.launches.find((l) => l.kind === "pi")!;
  const attachmentId = await uploadAttachment(session.id);
  const queuedId = await api.chat.switchProvider({
    sessionId: session.id,
    target: {
      kind: "claude",
      profileId: null,
      profileRevision: null,
      model: { provider: null, id: "claude-model-2" },
      level: null,
    },
    text: "Retry this switch",
    mode: "follow-up",
    attachmentIds: [attachmentId],
  });

  await rm(task.workspacePath, { recursive: true, force: true });
  piLaunch.settleNext?.();
  await expect
    .poll(() => readQueue(server.dataDir, session.id).map((row) => row["status"]))
    .toEqual(["undelivered"]);
  expect(harness.launches.filter((l) => l.kind === "claude")).toHaveLength(0);

  // Retrying while the target is still invalid does not auto-resubmit or start a cutover.
  await expect(
    api.chat.retryQueuedSwitch({ sessionId: session.id, id: queuedId }),
  ).resolves.toBeUndefined();
  await expect
    .poll(() => readQueue(server.dataDir, session.id).map((row) => row["status"]))
    .toEqual(["undelivered"]);
  expect(harness.launches.filter((l) => l.kind === "claude")).toHaveLength(0);

  // Once the target is valid again, the explicit retry carries the same text and file once.
  await mkdir(task.workspacePath, { recursive: true });
  await api.chat.retryQueuedSwitch({ sessionId: session.id, id: queuedId });
  await expect.poll(() => harness.launches.filter((l) => l.kind === "claude").length).toBe(1);
  await expect.poll(() => readQueue(server.dataDir, session.id)).toEqual([]);
  const claude = harness.launches.find((l) => l.kind === "claude")!;
  expect(claude.sent.filter((text) => text.includes("Retry this switch"))).toHaveLength(1);
  const history = await api.chat.history({ sessionId: session.id });
  expect(history.items.some((entry) => entry.item.id === `chat:queue:${queuedId}`)).toBe(false);
  expect(
    history.items.some(
      (entry) =>
        entry.item.kind === "error" && entry.item.text.includes("This queued message was not sent"),
    ),
  ).toBe(false);
});

test("a queued profile switch refuses at the boundary when its revision changed", async () => {
  harness.launches.length = 0;
  harness.setHoldPiTurn(true);
  const firstConfig = await writeConfig(
    {
      profiles: {
        "switch-target": {
          name: "Switch target",
          agent: "claude",
          model: "claude-sonnet-4-5",
        },
      },
    },
    (state) => state.profiles.some((profile) => profile.id === "switch-target"),
  );
  const profile = firstConfig.profiles.find((entry) => entry.id === "switch-target")!;

  const { api, task } = await addTask(server, "Changed switch profile");
  const session = await api.sessions.start({
    taskId: task.id,
    kind: "pi",
    size: SIZE,
  });
  await api.chat.send({ sessionId: session.id, text: "Working turn", mode: "prompt" });
  const piLaunch = harness.launches.find((l) => l.kind === "pi")!;
  const queuedId = await api.chat.switchProvider({
    sessionId: session.id,
    target: {
      kind: "claude",
      profileId: profile.id,
      profileRevision: profile.revision,
      model: null,
      level: null,
    },
    text: "Use the profile I picked",
    mode: "follow-up",
  });

  await writeConfig(
    {
      profiles: {
        "switch-target": {
          name: "Switch target",
          agent: "claude",
          model: "claude-sonnet-4-5",
          env: [{ targetName: "ANTHROPIC_AUTH_TOKEN", fromEnv: "PROFILE_CHANGED_TOKEN" }],
        },
      },
    },
    (state) => state.profiles[0]?.revision !== profile.revision,
  );
  piLaunch.settleNext?.();

  await expect
    .poll(() => readQueue(server.dataDir, session.id).map((row) => [row["id"], row["status"]]))
    .toEqual([[queuedId, "undelivered"]]);
  expect((await sessionsOf(api)).find((s) => s.id === session.id)?.kind).toBe("pi");
  expect(harness.launches.filter((l) => l.kind === "claude")).toHaveLength(0);
});

test("in-place chat.setModel persists on chat_runs and survives server restart (#351)", async () => {
  harness.launches.length = 0;
  const { api, task } = await addTask(server, "Model persistence");
  const session = await api.sessions.start({
    taskId: task.id,
    kind: "pi",
    size: SIZE,
  });

  await api.chat.setModel({
    sessionId: session.id,
    model: { provider: "stub", id: "pi-model-2" },
  });

  expect(readRuns(server.dataDir, session.id)[0]).toMatchObject({
    model: "pi-model-2",
    provider: "stub",
  });
  expect((await sessionsOf(api)).find((s) => s.id === session.id)?.launch).toMatchObject({
    model: "pi-model-2",
    provider: "stub",
  });

  await server.restart();
  const after = await server.rpc();
  expect((await sessionsOf(after)).find((s) => s.id === session.id)?.launch).toMatchObject({
    model: "pi-model-2",
    provider: "stub",
  });
  expect(readRuns(server.dataDir, session.id)[0]).toMatchObject({
    model: "pi-model-2",
    provider: "stub",
  });
});

test("switching into Antigravity persists onAgentSessionId on both sessions and active chat_runs", async () => {
  harness.launches.length = 0;
  const { api, task } = await addTask(server, "Antigravity switch");
  const session = await api.sessions.start({
    taskId: task.id,
    kind: "pi",
    size: SIZE,
  });
  await api.chat.send({ sessionId: session.id, text: "Start in pi", mode: "prompt" });
  await expect
    .poll(async () => (await api.chat.history({ sessionId: session.id })).items.length)
    .toBe(2);

  await api.chat.switchProvider({
    sessionId: session.id,
    target: { kind: "antigravity" },
    text: "Continue in Antigravity",
  });

  await expect
    .poll(async () => (await sessionsOf(api)).find((s) => s.id === session.id)?.agentSessionId)
    .toBe("acp-session-discovered-1");

  const runs = readRuns(server.dataDir, session.id);
  expect(runs.map((r) => [r.ordinal, r.kind, r.status, r.agentSessionId])).toEqual([
    [1, "pi", "ended", session.agentSessionId],
    [2, "antigravity", "active", "acp-session-discovered-1"],
  ]);
});

const SWITCH_REVIEW_COMMENT: ReviewCommentRecord = {
  id: "rc_switch_1",
  path: "src/index.ts",
  source: "file",
  scope: "selection",
  section: "File comment",
  comment: "Handle empty input before parsing.",
  excerpt: "export function parse(input: string) {",
  fenceLanguage: "ts",
  startLine: 10,
  endLine: 14,
};

test("chat.switchProvider preserves reviewComments across immediate cutover with empty text", async () => {
  harness.launches.length = 0;
  const { api, task } = await addTask(server, "Switch review comments immediate");
  const session = await api.sessions.start({
    taskId: task.id,
    kind: "pi",
    size: SIZE,
  });
  await api.chat.switchProvider({
    sessionId: session.id,
    target: { kind: "claude" },
    text: "",
    reviewComments: [SWITCH_REVIEW_COMMENT],
  });

  const claudeImmediate = harness.launches.find((l) => l.kind === "claude")!;
  expect(claudeImmediate.sentReviewComments).toEqual([[SWITCH_REVIEW_COMMENT]]);
  const immediateHistory = await api.chat.history({ sessionId: session.id });
  const immediateUser = immediateHistory.items.find((entry) => entry.item.kind === "user-message");
  expect(immediateUser?.item).toMatchObject({
    kind: "user-message",
    reviewComments: [SWITCH_REVIEW_COMMENT],
  });
});

test("chat.switchProvider preserves reviewComments across queued cutover behind a working turn", async () => {
  harness.launches.length = 0;
  const { api, task } = await addTask(server, "Switch review comments queued");
  const queuedSession = await api.sessions.start({
    taskId: task.id,
    kind: "pi",
    size: SIZE,
  });
  harness.setHoldPiTurn(true);
  await api.chat.send({ sessionId: queuedSession.id, text: "Working turn", mode: "prompt" });
  const piLaunch = harness.launches.find((l) => l.kind === "pi")!;

  await api.chat.switchProvider({
    sessionId: queuedSession.id,
    target: { kind: "claude" },
    text: "Fix [index.ts · L10–14](corral-context://v1/review-comment/rc_switch_1)",
    mode: "follow-up",
    reviewComments: [SWITCH_REVIEW_COMMENT],
  });
  piLaunch.settleNext?.();

  await expect.poll(() => harness.launches.filter((l) => l.kind === "claude").length).toBe(1);
  const claudeQueued = harness.launches.find((l) => l.kind === "claude")!;
  await expect.poll(() => claudeQueued.sentReviewComments.length).toBe(1);
  expect(claudeQueued.sentReviewComments[0]).toEqual([SWITCH_REVIEW_COMMENT]);
});

test("chat.retrySwitch preserves pendingReviewComments after a failed cutover", async () => {
  harness.launches.length = 0;
  const { api, task } = await addTask(server, "Switch review comments retry");
  const retrySession = await api.sessions.start({
    taskId: task.id,
    kind: "pi",
    size: SIZE,
  });
  harness.setFailNextClaudeSend(true);
  await expect(
    api.chat.switchProvider({
      sessionId: retrySession.id,
      target: { kind: "claude" },
      text: "Retry this review",
      reviewComments: [SWITCH_REVIEW_COMMENT],
    }),
  ).rejects.toThrow("CHAT_UNAVAILABLE");

  const failedRun = readRuns(server.dataDir, retrySession.id).at(-1);
  expect(failedRun?.status).toBe("failed");
  expect(failedRun?.handoffMeta?.pendingReviewComments).toEqual([SWITCH_REVIEW_COMMENT]);

  await api.chat.retrySwitch({ sessionId: retrySession.id });
  const claudeRetried = harness.launches.filter((l) => l.kind === "claude").at(-1)!;
  expect(claudeRetried.sentReviewComments).toEqual([[SWITCH_REVIEW_COMMENT]]);
});
