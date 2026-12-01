import type { ChatSnapshot } from "@corral/protocol/chat";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, expect, test, vi } from "vite-plus/test";
import { resetCodexVersionCache } from "../agents/codex-version.ts";
import { useFakeAgents } from "../../test/fake-agents.ts";
import { addProject } from "../../test/project-fixture.ts";
import { frontendArgs, sessionsOf } from "../../test/session-helpers.ts";
import { isRecord } from "../../test/json.ts";
import { useServer, within } from "../../test/server-fixture.ts";
import type { Launch } from "../../test/fake-agents.ts";

const server = useServer({
  chat: { dialogTimeoutMs: 2000, readyTimeoutMs: 6000, exitGraceMs: 400, writerWaitMs: 2000 },
});
const agents = useFakeAgents();
const SIZE = { cols: 80, rows: 24 };

// The version is cached per executable; a test may swap it.
beforeEach(() => {
  resetCodexVersionCache();
});

type Api = Awaited<ReturnType<typeof server.rpc>>;

async function codexTask(view: "chat" | "terminal", prompt = "stream please", projectId?: string) {
  const project = projectId === undefined ? (await addProject(server)).project : { id: projectId };
  const api = await server.rpc();
  const task = await api.tasks.create({
    projectId: project.id,
    prompt,
    agent: { kind: "codex", view },
    workspace: { type: "new-branch" },
  });
  const session = (await sessionsOf(api)).find((each) => each.id === task.primarySessionId);
  expect(session, "the task's primary codex session").toBeDefined();
  return { api, task, session: session!, projectId: project.id };
}

async function timelineOf(api: Api, sessionId: string): Promise<ChatSnapshot> {
  const stream = await api.chat.watch({ sessionId });
  const iterator = stream[Symbol.asyncIterator]();
  const first = await iterator.next();
  await iterator.return?.(undefined);
  if (first.done === true) throw new Error("the chat stream ended before its snapshot");
  if (first.value.type !== "snapshot") throw new Error("the first message was not a snapshot");
  return first.value.snapshot;
}

async function untilChat(
  api: Api,
  sessionId: string,
  predicate: (view: ChatSnapshot) => boolean,
  description: string,
): Promise<ChatSnapshot> {
  const deadline = Date.now() + 15_000;
  let latest: ChatSnapshot | undefined;
  while (Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- polling the server's snapshot is the point
    latest = await timelineOf(api, sessionId);
    if (predicate(latest)) return latest;
    // oxlint-disable-next-line no-await-in-loop -- see above
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`timed out waiting for ${description}: ${JSON.stringify(latest?.items)}`);
}

function textOf(view: ChatSnapshot): string {
  return view.items
    .flatMap((item) => (item.kind === "assistant-message" ? [item.text] : []))
    .join("");
}

async function until<T>(
  read: () => Promise<T[]>,
  count: number,
  description: string,
): Promise<T[]> {
  const deadline = Date.now() + 10_000;
  let latest: T[] = [];
  while (Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- polling the launch journal is the point
    latest = await read();
    if (latest.length >= count) return latest;
    // oxlint-disable-next-line no-await-in-loop -- see above
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${description}; got ${JSON.stringify(latest)}`);
}

async function appServerLaunches(): Promise<Launch[]> {
  return (await agents.launches()).filter((launch) => launch.argv[0] === "app-server");
}

/** The thread the terminal leg opened on the session's app-server, once it is journaled. */
async function terminalThread(sessionId: string): Promise<Record<string, unknown>> {
  const [thread] = await until(
    async () => {
      const record = await threadRecord(server.dataDir, sessionId);
      return record === undefined ? [] : [record];
    },
    1,
    "the terminal's app-server thread",
  );
  return thread!;
}

test(
  "a Codex chat task streams, stores the assigned thread id, and opens its terminal as a second client of one app-server",
  { timeout: 30_000 },
  async () => {
    const { api, session } = await codexTask("chat");
    const capabilities = await api.chat.capabilities();
    expect(capabilities.drivers).toContainEqual({
      kind: "codex",
      steer: true,
      followUp: false,
      approvals: true,
      modelSwitch: false,
      reasoningLevels: false,
      terminalView: "both-live",
    });
    const settled = await untilChat(
      api,
      session.id,
      (view) => textOf(view).includes("the stub answer") && view.state.turn === "settled",
      "the streamed turn",
    );
    expect(settled.items.find((item) => item.kind === "user-message")).toMatchObject({
      text: "stream please",
    });
    // `thread/start` assigns the id, so the session row learns it from the driver.
    const stored = (await sessionsOf(api)).find((each) => each.id === session.id);
    expect(stored?.agentSessionId).toMatch(/^thr-/);

    // The terminal view is `codex --remote unix://<data dir>/codex/<session>.sock …` and attaches
    // beside the live chat frontend: one app-server, two clients.
    const switched = await api.sessions.setView({ id: session.id, view: "terminal", size: SIZE });
    expect(switched).toMatchObject({ view: "terminal", state: "running", kind: "codex" });
    const terminal = await until(
      async () =>
        (await agents.launches()).filter(
          (launch) => launch.agent === "codex" && launch.argv.includes("--remote"),
        ),
      1,
      "the terminal leg to attach with --remote",
    );
    expect(terminal[0]?.argv.slice(0, 2)).toEqual([
      "--remote",
      `unix://${server.dataDir}/codex/${session.id}.sock`,
    ]);
    expect(await appServerLaunches()).toHaveLength(1);
    // The chat frontend is still live under the terminal view.
    expect(textOf(await timelineOf(api, session.id))).toContain("the stub answer");
  },
);

test(
  "Codex refuses chat while the terminal is working, then retires an idle terminal once chat attaches",
  { timeout: 30_000 },
  async () => {
    const { api, session } = await codexTask("terminal");
    expect(session).toMatchObject({ view: "terminal", kind: "codex", state: "running" });
    expect(await appServerLaunches()).toHaveLength(1);
    const terminal = await server.attach(session.terminalId!);
    await terminal.waitForScreen("fake codex ready");
    const current = async () => (await sessionsOf(api)).find((each) => each.id === session.id);
    const chat = { id: session.id, view: "chat", size: SIZE } as const;
    // The terminal leg is a client of the app-server and has opened its thread.
    const thread = await terminalThread(session.id);

    terminal.type("osc state=working\n");
    await expect.poll(async () => (await current())?.status?.state).toBe("working");
    await expect(api.sessions.setView(chat)).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Wait for the agent to finish in the terminal.",
    });
    const unchanged = { view: "terminal", state: "running", terminalId: session.terminalId };
    expect(await current()).toMatchObject(unchanged);
    expect(await api.sessions.setView({ ...chat, view: "terminal" })).toMatchObject(unchanged);
    await expect(api.chat.watch({ sessionId: session.id })).rejects.toMatchObject({
      code: "CHAT_UNAVAILABLE",
    });

    terminal.type("osc state=idle\n");
    await expect.poll(async () => (await current())?.status?.state).toBe("idle");
    const switched = await api.sessions.setView(chat);
    // Chat joined the terminal's thread first; only then is the idle TUI closed.
    expect(switched).toMatchObject({ view: "chat", state: "running" });
    expect(switched.terminalId).toBeNull();
    expect(switched.agentSessionId).toBe(thread["id"]);
    await terminal.waitForClose();
    // The adopted conversation had no turn yet, and the task prompt was not handed over again.
    const adopted = await timelineOf(api, session.id);
    expect(adopted.items).toEqual([]);
    expect(await appServerLaunches()).toHaveLength(1);
    expect((await current())?.agentSessionId).toBe(thread["id"]);

    // Back to the terminal: a new PTY, a client of the same app-server, resuming the thread chat
    // opened — the Corral session and the native conversation keep their ids.
    const back = await api.sessions.setView({ id: session.id, view: "terminal", size: SIZE });
    expect(back).toMatchObject({ id: session.id, view: "terminal", state: "running" });
    expect(back.terminalId).not.toBe(session.terminalId);
    const again = await until(
      async () =>
        (await agents.launches()).filter(
          (launch) => launch.agent === "codex" && launch.argv.includes("--remote"),
        ),
      2,
      "the fresh terminal leg",
    );
    expect(again.at(-1)?.argv.slice(0, 2)).toEqual([
      "--remote",
      `unix://${server.dataDir}/codex/${session.id}.sock`,
    ]);
    expect(frontendArgs(again.at(-1)!.argv)).toEqual(["resume", back.agentSessionId!]);
    expect(await appServerLaunches()).toHaveLength(1);
  },
);

test(
  "an untested Codex version refuses chat with a sentence and keeps the terminal launch plain",
  { timeout: 30_000 },
  async () => {
    vi.stubEnv("FAKE_CODEX_VERSION", "0.165.0");
    resetCodexVersionCache();
    const refused = await codexTask("chat");
    expect(refused.session.state).toBe("stopped");
    expect(refused.session.launchError).toContain("0.165.0");
    expect(refused.session.launchError).toContain("0.166.0");
    expect(refused.session.launchError).toContain("terminal");
    // Nothing was spawned for the refused chat.
    expect(await appServerLaunches()).toHaveLength(0);

    // The terminal stays available with a plain launch, without a Corral app-server.
    const terminal = await codexTask("terminal", "stream please", refused.projectId);
    expect(terminal.session.state).toBe("running");
    const launches = (await agents.launches()).filter((launch) => launch.agent === "codex");
    expect(launches.some((launch) => launch.argv.includes("--remote"))).toBe(false);
  },
);

test("the app-server leaves no record behind when its last client stops", async () => {
  const { api, session } = await codexTask("chat");
  await untilChat(api, session.id, (view) => view.items.length > 0, "the chat frontend");
  const before = (await sessionsOf(api)).find((each) => each.id === session.id);
  await api.sessions.stop({ id: session.id });
  // The pool's record is gone with the process: a restart starts a fresh server on the same thread.
  const restarted = await api.sessions.restart({ id: session.id, size: SIZE });
  expect(restarted.state).toBe("running");
  expect(restarted.agentSessionId).toBe(before?.agentSessionId);
  expect(await appServerLaunches()).toHaveLength(2);
});

test(
  "a crashed app-server closes the terminal leg and settles the session, and a normal stop does not",
  { timeout: 30_000 },
  async () => {
    const { api, session } = await codexTask("terminal");
    const client = await server.attach(session.terminalId!);
    await client.waitForScreen("fake codex ready");

    // A normal stop is not a crash: no `launchError` is recorded for a stop the session asked for.
    const stopped = await api.sessions.stop({ id: session.id });
    expect(stopped.state).toBe("stopped");
    expect(stopped.launchError).toBeNull();
    const restarted = await api.sessions.restart({ id: session.id, size: SIZE });
    expect(restarted.state).toBe("running");
    const again = await server.attach(restarted.terminalId!);
    await again.waitForScreen("fake codex ready");

    // The app-server dies under the live terminal: the PTY is closed with it and the session
    // settles instead of showing "Reconnecting to server…" forever.
    const record: unknown = JSON.parse(
      await readFile(join(server.dataDir, "chat", `codex-server-${session.id}.json`), "utf8"),
    );
    const recordedPid = isRecord(record) && typeof record["pid"] === "number" ? record["pid"] : 0;
    process.kill(recordedPid, "SIGKILL");
    const settled = await within(
      (async () => {
        for (;;) {
          // oxlint-disable-next-line no-await-in-loop -- polling for the settle is the point
          const current = (await sessionsOf(api)).find((each) => each.id === session.id);
          if (current?.state === "stopped") return current;
          // oxlint-disable-next-line no-await-in-loop -- see above
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      })(),
      "the session to settle after the app-server died",
    );
    expect(settled.launchError).toContain("codex app-server");
    expect(settled.terminalId).toBeNull();
  },
);

test(
  "a chat-first session opens its thread with the launch's model, not the app-server default",
  { timeout: 30_000 },
  async () => {
    const { api, task } = await codexTaskWithOptions();
    const session = await api.sessions.start({
      taskId: task.id,
      kind: "codex",
      view: "chat",
      size: SIZE,
      model: "stub-alt",
    });
    const current = (await sessionsOf(api)).find((each) => each.id === session.id)!;
    expect(current).toMatchObject({ state: "running" });
    // The thread the driver opened carries the launch's model, not the app-server's default.
    await expect
      .poll(async () => (await threadRecord(server.dataDir, session.id))?.["model"], {
        timeout: 10_000,
      })
      .toBe("stub-alt");
  },
);

test(
  "a Codex handoff refuses a request chat left to the terminal, without answering it for the user",
  { timeout: 40_000 },
  async () => {
    const { api, task } = await codexTask("terminal");
    const session = (await sessionsOf(api)).find((each) => each.id === task.primarySessionId)!;
    const first = await server.attach(session.terminalId!);
    await first.waitForScreen("fake codex ready");
    const thread = await terminalThread(session.id);

    const chatView = await api.sessions.setView({ id: session.id, view: "chat", size: SIZE });
    expect(chatView).toMatchObject({ view: "chat", terminalId: null });
    expect(chatView.agentSessionId).toBe(thread["id"]);
    await first.waitForClose();

    // Back to the terminal: a fresh client stays subscribed beside the live chat, which is when a
    // request chat cannot render is left to the terminal's own dialog.
    const back = await api.sessions.setView({ id: session.id, view: "terminal", size: SIZE });
    expect(back).toMatchObject({ agentSessionId: thread["id"], view: "terminal" });
    const second = await server.attach(back.terminalId!);
    await second.waitForScreen("fake codex ready");

    await api.chat.send({ sessionId: session.id, text: "ASK please", mode: "prompt" });
    await untilChat(
      api,
      session.id,
      (view) => textOf(view).includes("the stub answer") && view.state.turn !== "working",
      "the turn with its request",
    );
    await expect
      .poll(
        async () =>
          (await sessionsOf(api)).find((each) => each.id === session.id)?.status?.state ?? null,
        { timeout: 10_000 },
      )
      .not.toBe("working");

    // Closing that terminal leaves the request with no answerer; chat refuses it visibly instead
    // of leaving the app-server waiting for a decision the user never made.
    const switched = await api.sessions.setView({ id: session.id, view: "chat", size: SIZE });
    expect(switched).toMatchObject({ view: "chat", terminalId: null });
    await second.waitForClose();
    const refused = await untilChat(
      api,
      session.id,
      (view) =>
        view.items.some((item) => item.kind === "error" && item.text.includes("extra permissions")),
      "the deferred request refused after its terminal went",
    );
    expect(refused.items.filter((item) => item.kind === "user-request")).toEqual([]);
    expect(await appServerLaunches()).toHaveLength(1);
  },
);

test(
  "a both-live switch keeps the live thread even before its rollout exists",
  { timeout: 30_000 },
  async () => {
    // A real server writes the rollout on the first turn; until then the id is only in the live
    // app-server's memory, and the terminal must resume it rather than start a second conversation.
    vi.stubEnv("FAKE_CODEX_NO_ROLLOUT", "1");
    const { api, session } = await codexTask("chat");
    await untilChat(api, session.id, (view) => view.items.length > 0, "the chat frontend");
    const chatId = (await sessionsOf(api)).find((each) => each.id === session.id)?.agentSessionId;
    expect(chatId).toMatch(/^thr-/);

    await api.sessions.setView({ id: session.id, view: "terminal", size: SIZE });
    const launches = await until(
      async () =>
        (await agents.launches()).filter(
          (launch) => launch.agent === "codex" && launch.argv.includes("--remote"),
        ),
      1,
      "the terminal leg to attach",
    );
    const last = launches.at(-1)!;
    expect(frontendArgs(last.argv)).toEqual(["resume", chatId!]);
  },
);

test(
  "a thread with no rollout cannot be resumed once its app-server is gone, so a restart starts a new conversation",
  { timeout: 30_000 },
  async () => {
    vi.stubEnv("FAKE_CODEX_NO_ROLLOUT", "1");
    vi.stubEnv("FAKE_CODEX_ROLLOUT", "never");
    const { api, session } = await codexTask("chat");
    await untilChat(api, session.id, (view) => view.items.length > 0, "the chat frontend");
    expect((await sessionsOf(api)).find((each) => each.id === session.id)?.agentSessionId).toMatch(
      /^thr-/,
    );

    // Stop the session (the app-server goes with it) and restart it in the terminal view: there is
    // no live server and no rollout, so the recorded id is forgotten and a new conversation starts
    // with the task's prompt.
    await api.sessions.stop({ id: session.id });
    await api.sessions.setView({ id: session.id, view: "terminal", size: SIZE });
    await api.sessions.restart({ id: session.id, size: SIZE });
    const launches = await until(
      async () =>
        (await agents.launches()).filter(
          (launch) => launch.agent === "codex" && launch.argv.includes("--remote"),
        ),
      1,
      "the restarted terminal leg",
    );
    const last = launches.at(-1)!;
    expect(frontendArgs(last.argv)).toEqual(["--", "stream please"]);
  },
);

test(
  "a chat-only session refuses an unrenderable request after its terminal leg exits",
  { timeout: 40_000 },
  async () => {
    // Terminal first, then chat: the chat driver launches while the terminal is live, which is the
    // case a launch-time flag would freeze. The handoff then closes the terminal; chat keeps the
    // session and must answer later requests itself.
    const { api, session } = await codexTask("terminal");
    const terminal = await server.attach(session.terminalId!);
    await terminal.waitForScreen("fake codex ready");
    await terminalThread(session.id);
    const switched = await api.sessions.setView({ id: session.id, view: "chat", size: SIZE });
    expect(switched).toMatchObject({ view: "chat", terminalId: null });
    await terminal.waitForClose();
    await timelineOf(api, session.id);
    await expect
      .poll(async () => (await sessionsOf(api)).find((each) => each.id === session.id)?.state, {
        timeout: 10_000,
      })
      .toBe("running");

    const decisionsBefore = (await decisionsOf(server.dataDir, session.id)).length;
    await api.chat.send({ sessionId: session.id, text: "ASK please", mode: "prompt" });
    const settled = await untilChat(
      api,
      session.id,
      (view) =>
        view.items.some(
          (item) => item.kind === "error" && item.text.includes("extra permissions"),
        ) && view.state.turn !== "working",
      "the chat-only refusal after the terminal exited",
    );
    expect(
      settled.items.find((item) => item.kind === "error")?.kind === "error" &&
        settled.items.find((item) => item.kind === "error")?.text,
    ).toContain("terminal view");
    // The refusal reached the server, so the turn is not waiting for an answer nobody will give.
    await expect
      .poll(async () => (await decisionsOf(server.dataDir, session.id)).length, { timeout: 10_000 })
      .toBeGreaterThan(decisionsBefore);
  },
);

/** A task with no primary session yet, for a `sessions.start` the test configures itself. */
async function codexTaskWithOptions() {
  const project = (await addProject(server)).project;
  const api = await server.rpc();
  const task = await api.tasks.create({
    projectId: project.id,
    prompt: "stream please",
    workspace: { type: "new-branch" },
  });
  return { api, task };
}

/** The fake app-server's journaled thread record for this session's socket. */
async function threadRecord(
  dataDir: string,
  sessionId: string,
): Promise<Record<string, unknown> | undefined> {
  const text = await readFile(join(dataDir, "codex", `${sessionId}.sock.journal`), "utf8").catch(
    () => "",
  );
  const records = text
    .split("\n")
    .filter((line) => line !== "")
    .map((line): unknown => JSON.parse(line))
    .filter(isRecord)
    .map((record) => record["thread"])
    .filter(isRecord);
  return records.at(-1);
}

/** The fake app-server's decisions journal for a session, one entry per answer it received. */
async function decisionsOf(dataDir: string, sessionId: string): Promise<string[]> {
  const text = await readFile(
    join(dataDir, "codex", `${sessionId}.sock.journal.decisions`),
    "utf8",
  ).catch(() => "");
  return text.split("\n").filter((line) => line !== "");
}
