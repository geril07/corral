import { DatabaseSync } from "node:sqlite";
import { DATABASE_FILE } from "../storage/database.ts";
import { DelegationManager } from "./delegation-manager.ts";
import type { ChatSessionState, ChatStreamMessage, ChatSwitchTarget } from "@corral/protocol/chat";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import type { ChatDriver, ChatDriverRegistration, ChatDriverStart } from "./chat-driver.ts";
import type { ChatTimeline } from "./timeline.ts";
import { useFakeAgents } from "../../test/fake-agents.ts";
import { addProject } from "../../test/project-fixture.ts";
import { useServer } from "../../test/server-fixture.ts";
import { sessionsOf } from "../../test/session-helpers.ts";

interface ScriptedLaunch {
  kind: "pi" | "claude" | "opencode" | "antigravity";
  launch: ChatDriverStart;
  sent: string[];
  finish?: (() => void) | undefined;
}

/**
 * A provider stand-in whose turns settle immediately unless a test holds them, so the branch
 * procedures are tested without a real CLI or model.
 */
function createScriptedHarness() {
  const launches: ScriptedLaunch[] = [];
  let holdNextTurns = 0;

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
      };
      let closed = false;
      let messageSeq = 0;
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
          launch.sendInitialPrompt?.(null);
          timeline.setState({
            turn: "idle",
            model: {
              provider: kind === "claude" ? null : "stub",
              id: `${kind}-model-1`,
              name: `${kind}-model-1`,
            },
            models: [
              {
                provider: kind === "claude" ? null : "stub",
                id: `${kind}-model-1`,
                name: `${kind}-model-1`,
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
        send(text, mode, _selection, _attachments, acceptedAt) {
          record.sent.push(text);
          const userId = `${kind}-u-${++messageSeq}`;
          const assistantId = `${kind}-a-${messageSeq}`;
          timeline.put({
            kind: "user-message",
            id: userId,
            text,
            ...(acceptedAt === undefined ? {} : { acceptedAt }),
            ...(mode === "steer" ? { steer: true as const } : {}),
          });
          timeline.setState({ turn: "working" });
          const boundary =
            mode === "prompt" ? Promise.withResolvers<"settled" | "aborted">() : undefined;
          if (boundary !== undefined) activeBoundary = boundary;
          const finish = () => {
            if (closed) return;
            timeline.putFinal({
              kind: "assistant-message",
              id: assistantId,
              text: `${kind} reply to ${text.slice(-24)}`,
              streaming: false,
            });
            timeline.setState({ turn: "settled" });
            if (boundary !== undefined) {
              boundary.resolve("settled");
              if (activeBoundary === boundary) activeBoundary = undefined;
            }
          };
          if (holdNextTurns > 0) {
            holdNextTurns -= 1;
            record.finish = finish;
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
          timeline.setState({ model: { provider: model.provider, id: model.id, name: model.id } });
        },
        async setReasoning(level) {
          timeline.setState({ reasoning: level });
        },
      };
      launches.push(record);
      return driver;
    },
  });

  return {
    launches,
    drivers: {
      pi: makeDriver("pi"),
      claude: makeDriver("claude"),
      opencode: makeDriver("opencode"),
      antigravity: makeDriver("antigravity"),
    },
    holdNextTurn: () => {
      holdNextTurns += 1;
    },
  };
}

const harness = createScriptedHarness();
const server = useServer({ chat: { drivers: harness.drivers } });
useFakeAgents();
vi.setConfig({ testTimeout: 20_000 });

type Api = Awaited<ReturnType<typeof server.rpc>>;
type ChatHistory = Awaited<ReturnType<Api["chat"]["history"]>>;

/** A snapshot message from a typed-by-erasure event iterator. */
function isSnapshot(value: unknown): value is Extract<ChatStreamMessage, { type: "snapshot" }> {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    value.type === "snapshot" &&
    "snapshot" in value
  );
}

async function chatTask(prompt = "Plan the release", projectName = "app") {
  const { project, repo } = await addProject(server, projectName);
  const api = await server.rpc();
  const task = await api.tasks.create({
    projectId: project.id,
    prompt,
    agent: { kind: "pi" },
    workspace: { type: "main-worktree" },
  });
  const session = (await sessionsOf(api)).find(
    (candidate) => candidate.id === task.primarySessionId,
  );
  expect(session, "the task's primary chat session").toBeDefined();
  return { api, project, repo, task, session: session! };
}

async function history(api: Api, sessionId: string): Promise<ChatHistory> {
  return api.chat.history({ sessionId });
}

async function waitForItems(api: Api, sessionId: string, count: number): Promise<ChatHistory> {
  await vi.waitFor(async () => {
    const page = await history(api, sessionId);
    if (page.items.length < count)
      throw new Error(`expected ${count} items, got ${page.items.length}`);
  });
  return history(api, sessionId);
}

async function send(api: Api, sessionId: string, text: string): Promise<void> {
  await api.chat.send({ sessionId, text, mode: "prompt" });
  await vi.waitFor(async () => {
    const page = await history(api, sessionId);
    if (
      !page.items.some(
        (entry) => entry.item.kind === "user-message" && entry.item.text.includes(text),
      )
    )
      throw new Error("the prompt has not landed");
  });
  await vi.waitFor(async () => {
    const page = await history(api, sessionId);
    const last = page.items.at(-1);
    if (last?.item.kind !== "assistant-message" || last.item.streaming)
      throw new Error("the reply has not settled");
  });
}

test("chat.search covers live and stopped sessions, scopes to project and task, and ignores retired rows", async () => {
  const { api, project, task, session } = await chatTask("Find the blue marlin", "search-app");
  await send(api, session.id, "the marlin migration");
  const liveHits = await api.chat.search({ query: "marlin" });
  expect(liveHits.results.map((hit) => hit.sessionId)).toContain(session.id);
  expect(liveHits.results.every((hit) => hit.taskId !== "")).toBe(true);
  expect(await api.chat.search({ query: "marlin", projectId: project.id })).toEqual(liveHits);
  expect(await api.chat.search({ query: "marlin", taskId: task.id })).toEqual(liveHits);
  expect((await api.chat.search({ query: "marlin", taskId: "other-task" })).results).toEqual([]);
  expect((await api.chat.search({ query: "!!! (((" })).results).toEqual([]);

  await api.sessions.stop({ id: session.id });
  const stoppedHits = await api.chat.search({ query: "marlin" });
  expect(stoppedHits.results).toEqual(liveHits.results);

  const page = await history(api, session.id);
  const rewind = await api.chat.rewind({
    sessionId: session.id,
    itemId: page.items[0]!.item.id,
    epoch: page.epoch,
  });
  expect(rewind.retiredCount).toBe(2);
  expect((await api.chat.search({ query: "marlin" })).results).toEqual([]);

  await api.sessions.remove({ id: session.id });
  expect((await api.chat.search({ query: "blue" })).results).toEqual([]);
});

test("chat.fork copies only the conversation up to the message and leaves the source untouched", async () => {
  const { api, task, session } = await chatTask("Plan the release", "fork-app");
  await send(api, session.id, "first message");
  await send(api, session.id, "second message");
  const source = await waitForItems(api, session.id, 4);
  const fork = await api.chat.fork({
    sessionId: session.id,
    itemId: source.items[1]!.item.id,
    epoch: source.epoch,
    title: "Release plan fork",
  });

  expect(fork.task.projectId).toBe(task.projectId);
  expect(fork.task.workspacePath).toBe(task.workspacePath);
  expect(fork.task.ownsWorktree).toBe(false);
  expect(fork.task.primarySessionId).toBe(fork.session.id);
  expect(fork.session.state).toBe("stopped");

  const copied = await history(api, fork.session.id);
  // The fork copied the source's confirmed model, so its stopped composer can name it.
  expect(source.selection).toBeNull();
  expect(copied.selection).toEqual({
    model: { provider: "stub", id: "pi-model-1" },
    level: null,
  });
  expect(source.items[0]?.item).toMatchObject({
    acceptedAt: expect.any(Number),
    turn: { startedAt: expect.any(Number), endedAt: expect.any(Number), outcome: "settled" },
  });
  expect(source.items[1]?.item).toMatchObject({ receivedAt: expect.any(Number) });
  expect(copied.items.map(({ item }) => item)).toEqual(
    source.items.slice(0, 2).map(({ item }) => item),
  );
  // Sequence numbers restart in the fork's own scope while the order is the source's.
  expect(copied.items.map((entry) => entry.seq)).toEqual([1, 2]);

  const afterFork = await history(api, session.id);
  expect(afterFork).toEqual(source);

  await send(api, fork.session.id, "continue the fork");
  const forkLaunch = harness.launches.find((launch) => launch.launch.sessionId === fork.session.id);
  expect(forkLaunch?.sent[0]).toContain("<chat-history-summary>");
  expect(forkLaunch?.sent[0]).toContain("Plan the release");
  expect(forkLaunch?.sent[0]).toContain("first message");
  expect(forkLaunch?.sent[0]).not.toContain("second message");
  expect(forkLaunch?.sent[0]).toContain("continue the fork");
});

test("cold chat history returns the stored next-turn selection of a stopped session", async () => {
  const { api, session } = await chatTask("Stopped choice", "history-selection-app");
  await send(api, session.id, "prime the driver");
  await api.chat.setModel({
    sessionId: session.id,
    model: { provider: "stub", id: "pi-model-1" },
    level: "high",
  });
  await api.sessions.stop({ id: session.id });
  const page = await history(api, session.id);
  expect(page.selection).toEqual({
    model: { provider: "stub", id: "pi-model-1" },
    level: "high",
  });
});

test("chat.fork can start the copy on another provider and its first prompt carries the handoff", async () => {
  const { api, session } = await chatTask("Plan the release", "fork-switch-app");
  await send(api, session.id, "first message");
  const source = await waitForItems(api, session.id, 2);
  const target: ChatSwitchTarget = {
    kind: "claude",
    profileId: null,
    profileRevision: null,
    model: null,
    level: null,
  };
  const fork = await api.chat.fork({
    sessionId: session.id,
    itemId: source.items[1]!.item.id,
    epoch: source.epoch,
    target,
  });
  expect(fork.session.kind).toBe("claude");

  await send(api, fork.session.id, "answer on claude");
  const launch = harness.launches.find(
    (candidate) => candidate.launch.sessionId === fork.session.id,
  );
  expect(launch?.kind).toBe("claude");
  expect(launch?.sent[0]).toContain("Conversation history before switching from pi to claude");
  expect(launch?.sent[0]).toContain("first message");
});

test("deleting a forked task keeps the source worktree on disk", async () => {
  const { project } = await addProject(server, "fork-worktree-app");
  const api = await server.rpc();
  const task = await api.tasks.create({
    projectId: project.id,
    prompt: "Worktree branch",
    agent: { kind: "pi" },
    workspace: { type: "new-branch" },
  });
  const session = (await sessionsOf(api)).find(
    (candidate) => candidate.id === task.primarySessionId,
  )!;
  await send(api, session.id, "first message");
  const source = await waitForItems(api, session.id, 2);
  const fork = await api.chat.fork({
    sessionId: session.id,
    itemId: source.items[1]!.item.id,
    epoch: source.epoch,
  });
  expect(task.ownsWorktree).toBe(true);
  expect(fork.task.ownsWorktree).toBe(false);
  expect(existsSync(task.workspacePath)).toBe(true);

  await api.tasks.remove({ id: fork.task.id, workspaceRevision: fork.task.workspaceRevision });
  expect(existsSync(task.workspacePath)).toBe(true);
});

test("chat.rewind retires later turns, rotates the epoch, clears search and hands off only the kept items", async () => {
  const { api, task, session } = await chatTask("Keep this plan", "rewind-app");
  await send(api, session.id, "first kept turn");
  await send(api, session.id, "second rolled back turn");
  const before = await waitForItems(api, session.id, 4);
  const workspaceFile = join(task.workspacePath, "work-in-progress.txt");
  writeFileSync(workspaceFile, "untouched\n");

  const rewind = await api.chat.rewind({
    sessionId: session.id,
    itemId: before.items[2]!.item.id,
    epoch: before.epoch,
  });
  expect(rewind.retiredCount).toBe(2);
  expect(rewind.epoch).not.toBe(before.epoch);
  const after = await history(api, session.id);
  expect(after.epoch).toBe(rewind.epoch);
  expect(after.items.map((entry) => entry.item.id)).toEqual(
    before.items.slice(0, 2).map((entry) => entry.item.id),
  );
  expect(existsSync(workspaceFile)).toBe(true);
  expect((await api.chat.search({ query: "rolled back" })).results).toEqual([]);
  expect((await api.chat.search({ query: "first kept" })).results.length).toBeGreaterThan(0);

  await send(api, session.id, "fresh after rewind");
  const launch = harness.launches.findLast(
    (candidate) => candidate.launch.sessionId === session.id,
  );
  expect(launch?.sent[0]).toContain("<chat-history-summary>");
  expect(launch?.sent[0]).toContain("first kept turn");
  expect(launch?.sent[0]).not.toContain("second rolled back turn");
  expect(launch?.sent[0]).toContain("fresh after rewind");
});

test("chat.rewind refuses a working turn and both branch procedures reject a stale epoch", async () => {
  const { api, session } = await chatTask("Guard the branch", "guard-app");
  await send(api, session.id, "first message");
  const source = await waitForItems(api, session.id, 2);

  harness.holdNextTurn();
  await api.chat.send({ sessionId: session.id, text: "hold this turn", mode: "prompt" });
  await expect(
    api.chat.rewind({
      sessionId: session.id,
      itemId: source.items[0]!.item.id,
      epoch: source.epoch,
    }),
  ).rejects.toMatchObject({ code: "TURN_ACTIVE" });

  // Release the held turn, then rotate the scope with a rewind so the old epoch is stale.
  const held = harness.launches.findLast((candidate) => candidate.launch.sessionId === session.id);
  held?.finish?.();
  await vi.waitFor(async () => {
    const page = await history(api, session.id);
    if (page.items.at(-1)?.item.kind !== "assistant-message")
      throw new Error("the held turn has not settled");
  });
  const current = await history(api, session.id);
  await api.chat.rewind({
    sessionId: session.id,
    itemId: current.items[2]!.item.id,
    epoch: current.epoch,
  });
  await expect(
    api.chat.fork({ sessionId: session.id, itemId: source.items[0]!.item.id, epoch: source.epoch }),
  ).rejects.toMatchObject({ code: "STALE_EPOCH" });
  await expect(
    api.chat.rewind({
      sessionId: session.id,
      itemId: source.items[0]!.item.id,
      epoch: source.epoch,
    }),
  ).rejects.toMatchObject({ code: "STALE_EPOCH" });
});

test("chat.rewind resyncs an open watch with the rotated epoch before the frontend stops", async () => {
  const { api, session } = await chatTask("Resync the watch", "resync-app");
  await send(api, session.id, "first resync turn");
  const source = await waitForItems(api, session.id, 2);
  const stream = await api.chat.watch({ sessionId: session.id });
  const iterator = stream[Symbol.asyncIterator]();
  const first = await iterator.next();
  expect(first.done).toBe(false);
  const opened = isSnapshot(first.value) ? first.value.snapshot.epoch : undefined;
  expect(opened).toBe(source.epoch);

  const rewind = api.chat.rewind({
    sessionId: session.id,
    itemId: source.items[0]!.item.id,
    epoch: source.epoch,
  });
  let resynced: string | undefined;
  for (let i = 0; i < 10; i += 1) {
    // oxlint-disable-next-line no-await-in-loop -- one message at a time is the point of the stream
    const next = await iterator.next();
    if (next.done === true) break;
    if (isSnapshot(next.value) && next.value.snapshot.epoch !== opened) {
      resynced = next.value.snapshot.epoch;
      break;
    }
  }
  const result = await rewind;
  expect(resynced).toBe(result.epoch);
  await iterator.return?.();
});

test("rewind resolves the first visible and older messages across a gap and provider switch", async () => {
  const { api, session } = await chatTask();
  const sessionId = session.id;
  await send(api, sessionId, "first");
  const timeline = harness.launches.at(-1)!.launch.timeline;
  for (let n = 3; n <= 150; n++)
    timeline.put({ kind: "user-message", id: `row-${n}`, text: `prompt ${n}` });
  const page = await api.chat.history({ sessionId, limit: 100 });
  expect(page.oldestSeq).toBe(51);
  const olderFork = await api.chat.fork({ sessionId, epoch: page.epoch, itemId: "pi-a-1" });
  expect((await history(api, olderFork.session.id)).items).toHaveLength(2);
  const input = { sessionId, epoch: page.epoch, itemId: page.items[0]!.item.id };
  const rewind = await api.chat.rewind(input);
  expect(rewind).toMatchObject({
    keepUpToSeq: 50,
    retiredCount: 100,
    restored: { text: "prompt 51", attachments: [] },
  });
  const kept = await api.chat.history({ sessionId, limit: 100 });
  expect(kept.items.map((row) => row.seq)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
  await expect(api.chat.rewind({ ...input, epoch: rewind.epoch })).rejects.toMatchObject({
    code: "CHAT_INVALID_BOUNDARY",
  });
  await expect(api.chat.fork({ ...input, epoch: rewind.epoch })).rejects.toMatchObject({
    code: "CHAT_INVALID_BOUNDARY",
  });
  await expect(
    api.chat.rewind({ ...input, epoch: rewind.epoch, itemId: kept.items[1]!.item.id }),
  ).rejects.toMatchObject({ code: "CHAT_INVALID_BOUNDARY" });
  expect(await api.chat.history({ sessionId, limit: 100 })).toEqual(kept);
  await api.chat.switchProvider({ sessionId, target: { kind: "claude" }, text: "after gap" });
  await expect.poll(async () => (await history(api, sessionId)).newestSeq).toBeGreaterThan(153);
  const switched = await history(api, sessionId);
  const divider = switched.items.find((row) => row.item.kind === "provider-switch")!;
  expect(divider.seq).toBeGreaterThan(150);
  const later = await api.chat.rewind({
    sessionId,
    epoch: switched.epoch,
    itemId: switched.items.at(-2)!.item.id,
  });
  expect(later.keepUpToSeq).toBe(divider.seq);
  const first = await api.chat.rewind({
    sessionId,
    epoch: later.epoch,
    itemId: kept.items[0]!.item.id,
  });
  expect(first.keepUpToSeq).toBe(0);
  expect((await history(api, sessionId)).items).toEqual([]);
});

test.each(["queued", "uncertain", "boundary-unknown", "sending", "accepted"])(
  "rewind preserves history and a %s row added after confirmation opened",
  async (status) => {
    const { api, session } = await chatTask();
    const sessionId = session.id;
    await send(api, sessionId, "keep me");
    const before = await history(api, sessionId);
    const db = new DatabaseSync(join(server.dataDir, DATABASE_FILE));
    try {
      db.prepare(
        "INSERT INTO chat_queue(id,session_id,text,status,created_at) VALUES ('late',?,'do not lose',?,1)",
      ).run(sessionId, status);
      const queue = () => db.prepare("SELECT * FROM chat_queue WHERE session_id=?").all(sessionId);
      const pending = queue();
      await expect(
        api.chat.rewind({ sessionId, epoch: before.epoch, itemId: before.items[0]!.item.id }),
      ).rejects.toMatchObject({
        code: status === "queued" ? "CHAT_REWIND_QUEUE_PENDING" : "CHAT_REWIND_DELIVERY_BLOCKED",
      });
      expect(queue()).toEqual(pending);
      expect(await history(api, sessionId)).toEqual(before);
    } finally {
      db.close();
    }
  },
);

test.each([
  [1, 0],
  [0, 1],
])(
  "rewind refuses delegate activity (running %i, waiting %i)",
  async (runningCount, pendingRequestCount) => {
    const { api, session } = await chatTask();
    await send(api, session.id, "keep me");
    const before = await history(api, session.id);
    const activity = vi
      .spyOn(DelegationManager.prototype, "sessionActivity")
      .mockReturnValue({ runningCount, pendingRequestCount, pendingRequestAt: 1 });
    try {
      await expect(
        api.chat.rewind({
          sessionId: session.id,
          epoch: before.epoch,
          itemId: before.items[0]!.item.id,
        }),
      ).rejects.toMatchObject({ code: "TURN_ACTIVE" });
      expect(await history(api, session.id)).toEqual(before);
    } finally {
      activity.mockRestore();
    }
  },
);

test("rewind respects a live send block even without a queued message", async () => {
  const { api, session } = await chatTask();
  await send(api, session.id, "keep me");
  const before = await history(api, session.id);
  harness.launches.at(-1)!.launch.timeline.setState({
    sendBlocked: { reason: "boundary-unknown", message: "Unconfirmed" },
  });
  await expect(
    api.chat.rewind({
      sessionId: session.id,
      epoch: before.epoch,
      itemId: before.items[0]!.item.id,
    }),
  ).rejects.toMatchObject({ code: "CHAT_REWIND_DELIVERY_BLOCKED" });
  expect(await history(api, session.id)).toEqual(before);
});
