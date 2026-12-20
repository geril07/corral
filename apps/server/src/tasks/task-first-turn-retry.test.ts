import type { ChatSessionState } from "@corral/protocol/chat";
import { ACCESS_TOKEN_HEADER } from "@corral/protocol/handshake";
import { CHAT_ATTACHMENTS_PATH, Task } from "@corral/protocol/rpc";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { z } from "zod";
import type { ChatDriver, ChatDriverRegistration, ChatDriverStart } from "../chat/chat-driver.ts";
import { useFakeAgents } from "../../test/fake-agents.ts";
import { connectRpc } from "../../test/rpc-client.ts";
import { useServer } from "../../test/server-fixture.ts";
import { sessionsOf } from "../../test/session-helpers.ts";

type ScriptedKind = "pi" | "claude";

interface ScriptedLaunch {
  kind: ScriptedKind;
  launch: ChatDriverStart;
  sent: string[];
  attachments: string[][];
}

function createScriptedHarness() {
  const launches: ScriptedLaunch[] = [];
  let failNextCreate: ScriptedKind | null = null;
  let exitAfterStart = false;

  const makeDriver = (kind: ScriptedKind): ChatDriverRegistration => ({
    capabilities: {
      steer: true,
      followUp: true,
      approvals: false,
      modelSwitch: true,
      reasoningLevels: true,
    },
    args: () => [],
    create(launch: ChatDriverStart): ChatDriver {
      if (failNextCreate === kind) {
        failNextCreate = null;
        throw new Error("stub launch failed before dispatch");
      }
      const timeline = launch.timeline;
      const record: ScriptedLaunch = { kind, launch, sent: [], attachments: [] };
      let closed = false;
      let message = 0;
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
          timeline.setState({
            turn: "idle",
            model: {
              provider: launch.expectedModel?.provider ?? "stub",
              id: launch.model ?? `${kind}-model-1`,
              name: launch.model ?? `${kind}-model-1`,
            },
            models: [
              {
                provider: "stub",
                id: `${kind}-model-1`,
                name: `${kind}-model-1`,
                reasoningLevels: ["low", "high"],
              },
              {
                provider: "stub",
                id: `${kind}-model-2`,
                name: `${kind}-model-2`,
                reasoningLevels: ["low", "high"],
              },
            ],
            reasoning: "low",
            reasoningLevels: ["low", "high"],
          });
          launch.sendInitialPrompt?.(launch.prompt);
          if (exitAfterStart) {
            exitAfterStart = false;
            setTimeout(() => launch.onExit("dispatch outcome unknown"), 5);
          }
        },
        async whenReady() {},
        async stop() {
          if (closed) return;
          closed = true;
          launch.onExit(null);
        },
        send(text, mode, _selection, attachments) {
          record.sent.push(text);
          record.attachments.push((attachments ?? []).map((attachment) => attachment.id));
          const id = `${kind}-u-${++message}`;
          timeline.put({
            kind: "user-message",
            id,
            text,
            ...(attachments === undefined
              ? {}
              : {
                  attachments: attachments.map((attachment) => ({
                    id: attachment.id,
                    mimeType: attachment.mimeType,
                    ...(attachment.filename === undefined ? {} : { filename: attachment.filename }),
                    byteSize: attachment.byteSize,
                  })),
                }),
          });
          timeline.setState({ turn: "working" });
          const boundary =
            mode === "prompt" ? Promise.withResolvers<"settled" | "aborted">() : undefined;
          queueMicrotask(() => {
            if (closed) return;
            timeline.put({
              kind: "assistant-message",
              id: `${kind}-a-${message}`,
              text: `${kind} reply`,
              streaming: false,
            });
            timeline.setState({ turn: "settled" });
            boundary?.resolve("settled");
          });
          return {
            id,
            outcome: Promise.resolve(null),
            ...(boundary === undefined ? {} : { boundary: boundary.promise }),
          };
        },
        async abort() {
          timeline.setState({ turn: "aborted" });
        },
        respond() {},
        async setModel(model) {
          timeline.setState({ model: { ...model, name: model.id } });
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
    drivers: { pi: makeDriver("pi"), claude: makeDriver("claude") },
    failNext(kind: ScriptedKind) {
      failNextCreate = kind;
    },
    failAfterStart() {
      exitAfterStart = true;
    },
  };
}

const harness = createScriptedHarness();
const server = useServer({
  chat: { drivers: harness.drivers, dialogTimeoutMs: 600, readyTimeoutMs: 4000, exitGraceMs: 400 },
});
vi.setConfig({ testTimeout: 20_000 });
useFakeAgents();
const SIZE = { cols: 80, rows: 24 };

const UploadAnswer = z.object({ attachment: z.object({ id: z.string() }) });

async function upload(filename: string, mimeType: string, bytes: string) {
  const url = new URL(CHAT_ATTACHMENTS_PATH, server.url.replace(/^ws/, "http"));
  url.searchParams.set("draftId", `draft-${filename}`);
  url.searchParams.set("filename", filename);
  const response = await fetch(url, {
    method: "POST",
    headers: { [ACCESS_TOKEN_HEADER]: server.accessToken, "content-type": mimeType },
    body: new Blob([bytes], { type: mimeType }),
  });
  expect(response.status).toBe(201);
  const answer = UploadAnswer.parse(await response.json());
  return answer.attachment.id;
}

async function sessionsOfTask(api: Awaited<ReturnType<typeof server.rpc>>, taskId: string) {
  const sessions = await sessionsOf(api);
  return sessions.filter((session) => session.taskId === taskId);
}

async function listTasks(api: Awaited<ReturnType<typeof server.rpc>>) {
  const updates = await api.tasks.watch();
  const first = await updates.next();
  await updates.return?.();
  return z.array(Task).parse(first.value);
}

test("a file-only launch failure keeps one task and its claimed file for an explicit retry", async () => {
  const api = await server.rpc();
  const ref = await upload("notes.txt", "text/plain", "hello");
  harness.failNext("pi");
  const task = await api.tasks.create({
    projectId: null,
    agent: { kind: "pi" },
    attachmentIds: [ref],
    workspace: { type: "scratch" },
  });

  expect(task.primarySessionId).not.toBeNull();
  expect((await listTasks(api)).filter((candidate) => candidate.id === task.id)).toHaveLength(1);
  const [failed] = await sessionsOfTask(api, task.id);
  expect(failed).toMatchObject({
    state: "stopped",
    kind: "pi",
    pendingFirstTurn: {
      text: "",
      attachmentIds: [ref],
      target: { kind: "pi", model: null },
    },
  });
  expect(failed?.launchError).toContain("stub launch failed");

  // A reload keeps the pending turn and never turns it into a second task.
  await server.restart();
  const afterRestart = await server.rpc();
  expect(
    (await listTasks(afterRestart)).filter((candidate) => candidate.id === task.id),
  ).toHaveLength(1);
  const [reloaded] = await sessionsOfTask(afterRestart, task.id);
  expect(reloaded?.pendingFirstTurn).toMatchObject({
    text: "",
    attachmentIds: [ref],
  });
});

test("mixed text, image and file retry sends exactly one first prompt with every reference", async () => {
  const api = await server.rpc();
  const image = await upload("shot.png", "image/png", "png-bytes");
  const file = await upload("notes.txt", "text/plain", "hello");
  harness.failNext("pi");
  const task = await api.tasks.create({
    projectId: null,
    prompt: "Look at both",
    agent: { kind: "pi" },
    attachmentIds: [image, file],
    workspace: { type: "scratch" },
  });
  const [failed] = await sessionsOfTask(api, task.id);
  expect(failed?.pendingFirstTurn?.attachmentIds).toEqual([image, file]);

  await api.chat.retryFirstTurn({ sessionId: failed!.id });

  await expect
    .poll(() => harness.launches.filter((launch) => launch.sent.length > 0).length)
    .toBe(1);
  const sent = harness.launches.find((launch) => launch.sent.length > 0);
  expect(sent?.sent).toEqual(["Look at both"]);
  expect(sent?.attachments).toEqual([[image, file]]);
  expect((await listTasks(api)).filter((candidate) => candidate.id === task.id)).toHaveLength(1);
  const [running] = await sessionsOfTask(api, task.id);
  expect(running).toMatchObject({ state: "running", pendingFirstTurn: null });

  // The explicit retry was the only dispatch: no automatic replay followed it.
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(harness.launches.flatMap((launch) => launch.sent)).toEqual(["Look at both"]);
});

test("a switched target before retry runs the first turn on that target", async () => {
  const api = await server.rpc();
  harness.failNext("pi");
  const task = await api.tasks.create({
    projectId: null,
    prompt: "Run elsewhere",
    agent: { kind: "pi" },
    workspace: { type: "scratch" },
  });
  const [failed] = await sessionsOfTask(api, task.id);

  await api.chat.retryFirstTurn({
    sessionId: failed!.id,
    target: {
      kind: "claude",
      profileId: null,
      profileRevision: null,
      model: { provider: "stub", id: "claude-model-2" },
      level: "high",
    },
  });

  await expect
    .poll(
      () =>
        harness.launches.filter((launch) => launch.kind === "claude" && launch.sent.length > 0)
          .length,
    )
    .toBe(1);
  const claude = harness.launches.find(
    (launch) => launch.kind === "claude" && launch.sent.length > 0,
  );
  expect(claude?.sent).toEqual(["Run elsewhere"]);
  const [running] = await sessionsOfTask(api, task.id);
  expect(running).toMatchObject({
    kind: "claude",
    state: "running",
    pendingFirstTurn: null,
    launch: { model: "claude-model-2", provider: "stub" },
  });
  expect((await listTasks(api)).filter((candidate) => candidate.id === task.id)).toHaveLength(1);
});

test("an ambiguous post-start failure leaves no one-click replay", async () => {
  const api = await server.rpc();
  harness.failAfterStart();
  const task = await api.tasks.create({
    projectId: null,
    prompt: "Maybe delivered",
    agent: { kind: "pi" },
    workspace: { type: "scratch" },
  });

  await expect
    .poll(async () => (await sessionsOfTask(api, task.id))[0]?.state, { timeout: 5_000 })
    .toBe("stopped");
  const [failed] = await sessionsOfTask(api, task.id);
  expect(failed?.pendingFirstTurn ?? null).toBeNull();
  await expect(api.chat.retryFirstTurn({ sessionId: failed!.id })).rejects.toMatchObject({
    code: "CHAT_UNAVAILABLE",
  });
});

test("restart, reload and composer send cannot bypass a kept first turn", async () => {
  const api = await server.rpc();
  const ref = await upload("bypass.txt", "text/plain", "hello");
  harness.failNext("pi");
  const task = await api.tasks.create({
    projectId: null,
    agent: { kind: "pi" },
    attachmentIds: [ref],
    workspace: { type: "scratch" },
  });
  const [failed] = await sessionsOfTask(api, task.id);

  await expect(api.sessions.restart({ id: failed!.id, size: SIZE })).rejects.toMatchObject({
    code: "CHAT_UNAVAILABLE",
  });
  await expect(api.chat.reload({ sessionId: failed!.id })).rejects.toMatchObject({
    code: "CHAT_UNAVAILABLE",
  });
  await expect(
    api.chat.send({ sessionId: failed!.id, text: "Send instead", mode: "prompt" }),
  ).rejects.toMatchObject({ code: "CHAT_UNAVAILABLE" });
  await expect(
    api.chat.switchProvider({
      sessionId: failed!.id,
      target: {
        kind: "claude",
        profileId: null,
        profileRevision: null,
        model: null,
        level: null,
      },
      text: "Switch instead",
    }),
  ).rejects.toMatchObject({ code: "CHAT_UNAVAILABLE" });
  const [stillPending] = await sessionsOfTask(api, task.id);
  expect(stillPending?.pendingFirstTurn).toMatchObject({ attachmentIds: [ref] });
  expect(
    harness.launches
      .filter((launch) => launch.launch.sessionId === failed!.id)
      .flatMap((launch) => launch.sent),
  ).toEqual([]);

  // The reason is durable, so a new server process can still explain the kept turn.
  await server.restart();
  const afterRestart = await server.rpc();
  const [reloaded] = await sessionsOfTask(afterRestart, task.id);
  expect(reloaded).toMatchObject({
    state: "stopped",
    launchError: null,
    pendingFirstTurn: {
      attachmentIds: [ref],
      error: expect.stringContaining("stub launch failed"),
    },
  });

  await afterRestart.chat.retryFirstTurn({ sessionId: reloaded!.id });
  await expect
    .poll(
      () =>
        harness.launches
          .filter((launch) => launch.launch.sessionId === failed!.id)
          .flatMap((launch) => launch.sent).length,
    )
    .toBe(1);
  const [running] = await sessionsOfTask(afterRestart, task.id);
  expect(running).toMatchObject({ state: "running", pendingFirstTurn: null });
});

test("a missing blob keeps the pending turn and reports the failure", async () => {
  const api = await server.rpc();
  const ref = await upload("gone.txt", "text/plain", "hello");
  harness.failNext("pi");
  const task = await api.tasks.create({
    projectId: null,
    agent: { kind: "pi" },
    attachmentIds: [ref],
    workspace: { type: "scratch" },
  });
  const [failed] = await sessionsOfTask(api, task.id);
  await rm(join(server.dataDir, "attachments", "blobs"), { recursive: true, force: true });

  await expect(api.chat.retryFirstTurn({ sessionId: failed!.id })).rejects.toMatchObject({
    code: "CHAT_ATTACHMENT_UNKNOWN",
  });
  const [still] = await sessionsOfTask(api, task.id);
  expect(still).toMatchObject({
    state: "stopped",
    pendingFirstTurn: { attachmentIds: [ref] },
  });
  expect(harness.launches.filter((launch) => launch.launch.sessionId === failed!.id)).toHaveLength(
    0,
  );
});

test("repeated retries dispatch once and never create a second task", async () => {
  const api = await server.rpc();
  harness.failNext("pi");
  const task = await api.tasks.create({
    projectId: null,
    prompt: "Send once",
    agent: { kind: "pi" },
    workspace: { type: "scratch" },
  });
  const [failed] = await sessionsOfTask(api, task.id);
  const other = await connectRpc(server.url, server.accessToken);
  const results = await Promise.allSettled([
    api.chat.retryFirstTurn({ sessionId: failed!.id }),
    other.api.chat.retryFirstTurn({ sessionId: failed!.id }),
  ]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
  await expect
    .poll(
      () =>
        harness.launches
          .filter((launch) => launch.launch.sessionId === failed!.id)
          .flatMap((launch) => launch.sent).length,
    )
    .toBe(1);
  expect((await listTasks(api)).filter((candidate) => candidate.id === task.id)).toHaveLength(1);
});
