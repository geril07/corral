import type { ChatItem, ChatProviderSwitch, ChatSessionState } from "@corral/protocol/chat";
import { ACCESS_TOKEN_HEADER } from "@corral/protocol/handshake";
import { CHAT_ATTACHMENTS_PATH } from "@corral/protocol/rpc";
import { expect, test, vi } from "vite-plus/test";
import { rm } from "node:fs/promises";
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
  driver: ChatDriver;
  settleNext?: (() => void) | undefined;
}

function createScriptedHarness() {
  const launches: ScriptedLaunch[] = [];
  const sentByConversation = new Map<string, string[]>();
  let failNextClaudeSend = false;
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
    orderedTurnBoundaries: true,
    args: () => [],
    create(launch: ChatDriverStart): ChatDriver {
      const timeline: ChatTimeline = launch.timeline;
      const record: ScriptedLaunch = {
        kind,
        launch,
        sent: [],
        driver: null as unknown as ChatDriver,
      };
      let closed = false;
      let msgSeq = 0;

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
        async whenReady() {},
        async stop() {
          if (closed) return;
          closed = true;
          launch.onExit(null);
        },
        send(text) {
          record.sent.push(text);
          const convKey = launch.agentSessionId ?? launch.sessionId;
          sentByConversation.set(convKey, [...(sentByConversation.get(convKey) ?? []), text]);
          if (kind === "claude" && failNextClaudeSend) {
            failNextClaudeSend = false;
            throw new Error("simulated claude dispatch failure");
          }
          const userId = `${kind}-u-${++msgSeq}`;
          const assistantId = `${kind}-a-${msgSeq}`;
          timeline.put({ kind: "user-message", id: userId, text });
          timeline.setState({ turn: "working" });

          const finish = () => {
            if (closed) return;
            timeline.put({
              kind: "assistant-message",
              id: assistantId,
              text: `${kind} reply: ${text.slice(-30)}`,
              streaming: false,
            });
            timeline.setState({ turn: "settled" });
          };

          if (kind === "pi" && holdPiTurn) {
            holdPiTurn = false;
            record.settleNext = finish;
          } else {
            queueMicrotask(finish);
          }

          return { id: userId, outcome: Promise.resolve(null) };
        },
        async abort() {
          timeline.setState({ turn: "aborted" });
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
        "SELECT id, text, selection, switch_target, attachment_ids, status FROM chat_queue WHERE session_id = ? ORDER BY rowid",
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

test("single main agent invariant refuses a second agent on the same task while allowing shells", async () => {
  vi.stubEnv("SHELL", "/bin/sh");
  const { api, task } = await addTask(server, "Single agent");
  const primary = await api.sessions.start({
    taskId: task.id,
    kind: "pi",
    view: "chat",
    size: SIZE,
  });

  await expect(
    api.sessions.start({ taskId: task.id, kind: "claude", view: "chat", size: SIZE }),
  ).rejects.toMatchObject({
    code: "TASK_AGENT_EXISTS",
    data: { taskId: task.id, sessionId: primary.id },
  });

  // Plain shells remain unrestricted alongside the single main agent.
  const shell1 = await api.sessions.start({ taskId: task.id, kind: "shell", size: SIZE });
  const shell2 = await api.sessions.start({ taskId: task.id, kind: "shell", size: SIZE });
  expect([shell1.kind, shell2.kind]).toEqual(["shell", "shell"]);
});

test("chat.switchProvider cuts over under the same sessionId, hands off history, and scopes chat.reload to active run", async () => {
  harness.launches.length = 0;
  const { api, task } = await addTask(server, "Switch idle");
  const session = await api.sessions.start({
    taskId: task.id,
    kind: "pi",
    view: "chat",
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
    view: "chat",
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
    view: "chat",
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

test("a staged provider target survives a restart without switching the running provider", async () => {
  harness.launches.length = 0;
  const { api, task } = await addTask(server, "Staged switch");
  const session = await api.sessions.start({
    taskId: task.id,
    kind: "pi",
    view: "chat",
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
  expect(readStaged()).toEqual(target);
  expect((await sessionsOf(api)).find((s) => s.id === session.id)?.kind).toBe("pi");

  await server.restart();
  const after = await server.rpc();
  expect(readStaged()).toEqual(target);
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
    view: "chat",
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

test("in-place chat.setModel persists on chat_runs and survives server restart (#351)", async () => {
  harness.launches.length = 0;
  const { api, task } = await addTask(server, "Model persistence");
  const session = await api.sessions.start({
    taskId: task.id,
    kind: "pi",
    view: "chat",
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
    view: "chat",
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
