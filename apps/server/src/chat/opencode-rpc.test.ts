import type { ChatItem, ChatSnapshot } from "@corral/protocol/chat";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, expect, test, vi } from "vite-plus/test";
import { useFakeAgents } from "../../test/fake-agents.ts";
import { isRecord } from "../../test/json.ts";
import { addProject, addTask } from "../../test/project-fixture.ts";
import { useServer } from "../../test/server-fixture.ts";
import { processExists, sessionsOf } from "../../test/session-helpers.ts";
import { openDatabase } from "../storage/database.ts";
import { SqliteChatChoices } from "./sqlite-chat-choices.ts";
import type { ChatChoiceScope } from "./chat-choices.ts";

let terminalBarrier:
  | { entered: PromiseWithResolvers<string>; release: PromiseWithResolvers<void> }
  | undefined;

const server = useServer({
  chat: { dialogTimeoutMs: 2000, readyTimeoutMs: 4000, exitGraceMs: 400, writerWaitMs: 2000 },
  beforeOpenCodeTerminal: async (sessionId) => {
    const barrier = terminalBarrier;
    if (barrier === undefined) return;
    terminalBarrier = undefined;
    barrier.entered.resolve(sessionId);
    await barrier.release.promise;
  },
});
const agents = useFakeAgents();
const SIZE = { cols: 80, rows: 24 };

// The TUI launch records the password it was handed, so the test can say it was the server's.
beforeEach(() => {
  terminalBarrier = undefined;
  vi.stubEnv("FAKE_AGENT_LOG_ENV", "OPENCODE_SERVER_PASSWORD");
});

function holdTerminal() {
  const barrier = {
    entered: Promise.withResolvers<string>(),
    release: Promise.withResolvers<void>(),
  };
  terminalBarrier = barrier;
  return barrier;
}

type Api = Awaited<ReturnType<typeof server.rpc>>;

/** A task whose primary session is an OpenCode chat session with `prompt`. */
async function openCodeTask(
  prompt = "stream please",
  workspace: "main-worktree" | "new-branch" = "new-branch",
  projectId?: string,
) {
  const project = projectId === undefined ? (await addProject(server)).project : { id: projectId };
  const api = await server.rpc();
  const task = await api.tasks.create({
    projectId: project.id,
    prompt,
    agent: { kind: "opencode", view: "chat" },
    workspace: { type: workspace },
  });
  const session = (await sessionsOf(api)).find((each) => each.id === task.primarySessionId);
  expect(session, "the task's primary opencode chat session").toBeDefined();
  return { api, task, session: session!, projectId: project.id };
}

/** A task whose primary session is an OpenCode terminal. A launch prompt is optional. */
async function openCodeTerminalTask(prompt: string | null = "terminal first prompt") {
  const project = (await addProject(server)).project;
  const api = await server.rpc();
  const task = await api.tasks.create({
    projectId: project.id,
    ...(prompt === null ? {} : { prompt }),
    agent: { kind: "opencode", view: "terminal" },
    workspace: { type: "new-branch" },
  });
  const session = (await sessionsOf(api)).find((each) => each.id === task.primarySessionId);
  expect(session, "the task's primary opencode terminal session").toBeDefined();
  return { api, task, session: session! };
}

/** The current whole timeline: one `chat.watch` that only reads its first snapshot. */
async function timelineOf(api: Api, sessionId: string): Promise<ChatSnapshot> {
  const stream = await api.chat.watch({ sessionId });
  const iterator = stream[Symbol.asyncIterator]();
  const first = await iterator.next();
  await iterator.return?.(undefined);
  if (first.done === true) throw new Error("the chat stream ended before its snapshot");
  if (first.value.type !== "snapshot") throw new Error("the first message was not a snapshot");
  return first.value.snapshot;
}

/** Waits for the TUI's route report to bind terminal chat, which a chat handoff now requires. */
async function untilTerminalChatBound(api: Api, sessionId: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const stream = await api.terminalChat.watch({ sessionId });
    const iterator = stream[Symbol.asyncIterator]();
    const first = await iterator.next();
    await iterator.return?.(undefined);
    if (
      first.done !== true &&
      first.value.type === "snapshot" &&
      (first.value.snapshot.state.terminalBinding ?? null) !== null
    )
      return;
    // oxlint-disable-next-line no-await-in-loop -- wait for the plugin heartbeat, not a timer
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("the terminal never reported a bound conversation");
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

function itemOf<K extends ChatItem["kind"]>(
  snapshot: ChatSnapshot,
  kind: K,
): Extract<ChatItem, { kind: K }> | undefined {
  return snapshot.items.find((item): item is Extract<ChatItem, { kind: K }> => item.kind === kind);
}

function textOf(snapshot: ChatSnapshot): string {
  return snapshot.items
    .flatMap((item) => (item.kind === "assistant-message" ? [item.text] : []))
    .join("");
}

async function openCodeJournal(): Promise<Record<string, unknown>[]> {
  const text = await readFile(agents.openCodeLog, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as unknown)
    .filter(isRecord);
}

async function serveLaunches() {
  return (await agents.launches()).filter((launch) => launch.argv[0] === "serve");
}

/** The model switches the fake server journaled, in request order. */
async function modelSwitches(): Promise<Record<string, unknown>[]> {
  return (await openCodeJournal()).filter((entry) => entry["action"] === "model-switch");
}

/** Seeds a variant the way a live read-back would, for tests about reads, not writes. */
function seedConfirmedVariant(
  dataDir: string,
  scope: ChatChoiceScope,
  model: { provider: string | null; id: string },
  variant: { kind: "default" } | { kind: "named"; name: string },
): void {
  const db = openDatabase(dataDir);
  try {
    new SqliteChatChoices(db).rememberVariant(scope, model, variant);
  } finally {
    db.close();
  }
}

/** A scenario file for the fake server, read on the request it applies to. */
async function fakeScenario(name: string, value: string): Promise<void> {
  await mkdir(agents.openCodeState, { recursive: true });
  await writeFile(join(agents.openCodeState, name), value);
}

test("OpenCode runs a queued turn and subsequent ordinary prompts after delivery and execution", async () => {
  const { api, session } = await openCodeTask("slow");
  await untilChat(api, session.id, (view) => view.state.turn === "working", "the first turn");
  await api.chat.send({ sessionId: session.id, text: "queued later", mode: "follow-up" });
  await untilChat(
    api,
    session.id,
    (view) =>
      view.items.some((item) => item.kind === "user-message" && item.text === "queued later") &&
      view.state.turn === "settled" &&
      (view.state.queue?.length ?? 0) === 0,
    "the queued completed turn",
  );
  for (const text of ["first normal", "second normal"]) {
    // oxlint-disable-next-line no-await-in-loop -- each turn follows the preceding boundary
    await api.chat.send({ sessionId: session.id, text, mode: "prompt" });
    // oxlint-disable-next-line no-await-in-loop -- the next prompt waits for this turn
    await untilChat(
      api,
      session.id,
      (view) =>
        view.items.some((item) => item.kind === "user-message" && item.text === text) &&
        view.state.turn === "settled" &&
        (view.state.queue?.length ?? 0) === 0,
      text,
    );
  }
  const sent = (await openCodeJournal()).filter((entry) => entry["action"] === "prompt");
  expect(sent.map((entry) => entry["text"])).toEqual([
    "slow",
    "queued later",
    "first normal",
    "second normal",
  ]);
});

test("an exited both-live terminal wakes the queued chat turn", async () => {
  vi.stubEnv("FAKE_OPENCODE_SLOW_MS", "3000");
  try {
    const { api, session } = await openCodeTask("slow");
    await untilChat(api, session.id, (view) => view.state.turn === "working", "the first turn");
    // The chat stays the writer; the terminal is another client of the same conversation. A
    // follow-up waits while that client is live, so closing it is what releases the queue.
    const opened = await api.sessions.setView({ id: session.id, view: "terminal", size: SIZE });
    await api.chat.send({
      sessionId: session.id,
      text: "queued after terminal",
      mode: "follow-up",
    });
    await untilChat(
      api,
      session.id,
      (view) =>
        view.state.turn === "settled" &&
        view.state.queue?.some(
          (entry) => entry.text === "queued after terminal" && entry.status === "queued",
        ) === true,
      "the turn held by the live terminal",
    );
    await expect
      .poll(
        async () =>
          (await agents.launches()).find(
            (launch) => launch.agent === "opencode" && launch.argv[0] !== "serve",
          ),
        { timeout: 10_000 },
      )
      .toBeDefined();
    const tui = (await agents.launches()).find(
      (launch) => launch.agent === "opencode" && launch.argv[0] !== "serve",
    )!;
    process.kill(tui.pid, "SIGTERM");
    await untilChat(
      api,
      session.id,
      (view) =>
        view.items.some(
          (item) => item.kind === "user-message" && item.text === "queued after terminal",
        ),
      "the queued turn after terminal exit",
    );
    expect(await api.terminals.list()).toContainEqual(
      expect.objectContaining({ id: opened.terminalId, exit: expect.any(Object) }),
    );
    expect(
      (await openCodeJournal())
        .filter((entry) => entry["action"] === "prompt")
        .map((entry) => entry["text"]),
    ).toEqual(["slow", "queued after terminal"]);
  } finally {
    vi.stubEnv("FAKE_OPENCODE_SLOW_MS", undefined);
  }
}, 20_000);

test("an OpenCode steer keeps the running model, while the queued turn starts on the model it captured", async () => {
  vi.stubEnv("FAKE_OPENCODE_SLOW_MS", "1200");
  const { api, session } = await openCodeTask("slow");
  try {
    await untilChat(api, session.id, (view) => view.state.turn === "working", "the first turn");
    const B = { provider: "other", id: "other-model" };
    const C = { provider: "stub", id: "stub-model" };
    await api.chat.setModel({ sessionId: session.id, model: B });
    await api.chat.send({ sessionId: session.id, text: "steer on A", mode: "steer" });
    await api.chat.send({ sessionId: session.id, text: "queued on B", mode: "follow-up" });
    const captured = await untilChat(
      api,
      session.id,
      (view) => view.state.queue?.some((entry) => entry.text === "queued on B") ?? false,
      "the queued entry",
    );
    expect(captured.state.queue?.find((entry) => entry.text === "queued on B")).toMatchObject({
      selection: { model: B, level: null },
    });
    await api.chat.setModel({ sessionId: session.id, model: C });

    // Nothing moved the session to B while the first turn ran: no prompt so far has needed a
    // switch, and the steer is the same turn's message.
    expect(
      (await modelSwitches()).filter(
        (entry) => isRecord(entry["model"]) && entry["model"]["id"] === "other-model",
      ),
    ).toEqual([]);
    expect(captured.state.model).toMatchObject({ provider: "stub", id: "stub-model" });

    const settled = await untilChat(
      api,
      session.id,
      (view) =>
        view.items.some((item) => item.kind === "user-message" && item.text === "queued on B") &&
        view.state.turn === "settled" &&
        (view.state.queue?.length ?? 0) === 0,
      "the queued turn on B",
    );
    const entries = await openCodeJournal();
    const steer = entries.findIndex(
      (entry) => entry["action"] === "prompt" && entry["text"] === "steer on A",
    );
    const switched = entries.findIndex(
      (entry) =>
        entry["action"] === "model-switch" &&
        isRecord(entry["model"]) &&
        entry["model"]["id"] === "other-model",
    );
    const queued = entries.findIndex(
      (entry) => entry["action"] === "prompt" && entry["text"] === "queued on B",
    );
    expect(steer).toBeGreaterThanOrEqual(0);
    expect(entries[steer]).toMatchObject({ delivery: "steer" });
    expect(switched).toBeGreaterThan(steer);
    expect(entries[switched]).toMatchObject({ model: { id: "other-model", providerID: "other" } });
    expect(switched).toBeLessThan(queued);
    // C is the composer's next choice; the queued turn did not run on it.
    expect(settled.state.selection).toEqual({ model: C, level: null });
    const switches = await modelSwitches();
    expect(switches.at(-1)).toMatchObject({ model: { id: "other-model", providerID: "other" } });
    expect(
      switches.filter(
        (entry) => isRecord(entry["model"]) && entry["model"]["id"] === "other-model",
      ),
    ).toHaveLength(1);
  } finally {
    vi.stubEnv("FAKE_OPENCODE_SLOW_MS", undefined);
  }
});

test("an OpenCode follow-up keeps its captured variant after a later choice", async () => {
  const { api, session } = await openCodeTask("ask");
  const waiting = await untilChat(
    api,
    session.id,
    (view) => itemOf(view, "user-request")?.status === "pending",
    "the first turn's permission request",
  );
  const model = { provider: "stub", id: "stub-model" };
  await api.chat.setModel({
    sessionId: session.id,
    model,
    variant: { kind: "named", name: "high" },
  });
  await api.chat.send({ sessionId: session.id, text: "queued variant", mode: "follow-up" });
  const captured = await untilChat(
    api,
    session.id,
    (view) => view.state.queue?.some((entry) => entry.text === "queued variant") === true,
    "the captured variant",
  );
  expect(
    captured.state.queue?.find((entry) => entry.text === "queued variant")?.selection,
  ).toMatchObject({ model, variant: { kind: "named", name: "high" } });
  await api.chat.setModel({
    sessionId: session.id,
    model,
    variant: { kind: "named", name: "balanced" },
  });
  expect(await modelSwitches()).toEqual([]);
  await api.chat.respond({
    sessionId: session.id,
    requestId: itemOf(waiting, "user-request")!.id,
    value: "once",
  });
  const settled = await untilChat(
    api,
    session.id,
    (view) =>
      view.state.turn === "settled" &&
      view.items.some((item) => item.kind === "user-message" && item.text === "queued variant"),
    "the queued variant turn",
  );
  const entries = await openCodeJournal();
  const switched = entries.findIndex(
    (entry) =>
      entry["action"] === "model-switch" &&
      isRecord(entry["model"]) &&
      entry["model"]["variant"] === "high",
  );
  const prompted = entries.findIndex(
    (entry) => entry["action"] === "prompt" && entry["text"] === "queued variant",
  );
  expect(switched).toBeGreaterThanOrEqual(0);
  expect(switched).toBeLessThan(prompted);
  expect(settled.state.selection?.variant).toEqual({ kind: "named", name: "balanced" });
});

test("an OpenCode launch and later turn distinguish a named variant from explicit Default", async () => {
  const project = (await addProject(server)).project;
  const api = await server.rpc();
  const model = { provider: "stub", id: "stub-model" };
  const task = await api.tasks.create({
    projectId: project.id,
    prompt: "variant launch",
    agent: {
      kind: "opencode",
      view: "chat",
      expectedModel: model,
      thinking: { model, variant: { kind: "named", name: "Default" } },
    },
    workspace: { type: "new-branch" },
  });
  const session = (await sessionsOf(api)).find((each) => each.id === task.primarySessionId)!;
  const settled = await untilChat(
    api,
    session.id,
    (view) =>
      view.items.some((item) => item.kind === "user-message" && item.text === "variant launch") &&
      view.state.turn === "settled" &&
      (view.state.queue?.length ?? 0) === 0,
    "the variant launch turn",
  );
  const entries = await openCodeJournal();
  const switched = entries.findIndex((entry) => entry["action"] === "model-switch");
  const prompted = entries.findIndex((entry) => entry["action"] === "prompt");
  expect(entries[switched]).toMatchObject({
    model: { id: "stub-model", providerID: "stub", variant: "Default" },
  });
  expect(switched).toBeGreaterThanOrEqual(0);
  expect(switched).toBeLessThan(prompted);
  expect(JSON.stringify(entries[switched])).not.toContain("overlay-secret");
  expect(JSON.stringify(settled.state)).not.toContain("overlay-secret");
  expect(settled.state.variant).toBe("Default");
  expect(
    await api.models.thinking({
      scope: { kind: "opencode", profileId: null },
      model,
    }),
  ).toEqual({ level: null, variant: { kind: "named", name: "Default" } });

  await api.chat.setModel({
    sessionId: session.id,
    model,
    variant: { kind: "default" },
  });
  await api.chat.send({ sessionId: session.id, text: "native default", mode: "prompt" });
  const reset = await untilChat(
    api,
    session.id,
    (view) =>
      view.items.some((item) => item.kind === "user-message" && item.text === "native default") &&
      view.state.turn === "settled",
    "the default turn",
  );
  const switches = await modelSwitches();
  const last = switches.at(-1);
  expect(isRecord(last?.["model"]) ? last.model["variant"] : "named").toBeUndefined();
  expect(reset.state.variant).toBeNull();
  expect(
    await api.models.thinking({
      scope: { kind: "opencode", profileId: null },
      model,
    }),
  ).toEqual({ level: null, variant: { kind: "default" } });
}, 20_000);

test("a configured OpenCode launch survives failed pre-launch discovery", async () => {
  const project = (await addProject(server)).project;
  const api = await server.rpc();
  await fakeScenario("catalog-mode", "error");
  const catalog = await api.models.catalog({
    scope: { kind: "opencode", profileId: null },
    context: { projectId: project.id },
  });
  expect(catalog.status).toBe("error");
  await fakeScenario("catalog-mode", "normal");
  const { session } = await openCodeTask("configured launch", "new-branch", project.id);
  await untilChat(
    api,
    session.id,
    (view) =>
      view.state.turn === "settled" &&
      view.items.some((item) => item.kind === "user-message" && item.text === "configured launch"),
    "the configured launch after discovery recovered",
  );
  expect((await openCodeJournal()).filter((entry) => entry["action"] === "prompt")).toHaveLength(1);
  expect(await modelSwitches()).toEqual([]);
}, 20_000);

test("a native OpenCode launch sends its first prompt once without a live catalog or override", async () => {
  await fakeScenario("catalog-mode", "error");
  const { api, session } = await openCodeTask("native catalog unavailable");
  const settled = await untilChat(
    api,
    session.id,
    (view) =>
      view.state.turn === "settled" &&
      view.items.some(
        (item) => item.kind === "user-message" && item.text === "native catalog unavailable",
      ),
    "the native launch turn",
  );
  expect(settled.state.selection).toBeNull();
  expect(settled.state.model).toMatchObject({ provider: "stub", id: "stub-model" });
  const entries = await openCodeJournal();
  expect(entries.find((entry) => entry["action"] === "session-create")).toMatchObject({
    sessionID: session.agentSessionId,
    requestedModel: null,
  });
  expect(entries.filter((entry) => entry["action"] === "prompt")).toMatchObject([
    {
      sessionID: session.agentSessionId,
      text: "native catalog unavailable",
      modelOverride: null,
      variantOverride: null,
    },
  ]);
  expect(await modelSwitches()).toEqual([]);
  const db = new DatabaseSync(join(server.dataDir, "corral.db"));
  try {
    expect(
      db
        .prepare("SELECT selection FROM chat_queue WHERE session_id = ? AND id LIKE 'initial:%'")
        .get(session.id),
    ).toMatchObject({ selection: null });
  } finally {
    db.close();
  }
  await api.sessions.stop({ id: session.id });
  await api.sessions.restart({ id: session.id, size: SIZE });
  await untilChat(
    api,
    session.id,
    (view) =>
      view.items.some(
        (item) => item.kind === "user-message" && item.text === "native catalog unavailable",
      ),
    "the resumed native conversation",
  );
  expect(
    (await promptsOf()).filter((entry) => entry["text"] === "native catalog unavailable"),
  ).toHaveLength(1);
  expect(await modelSwitches()).toEqual([]);
}, 20_000);

test("a later ordinary OpenCode send inherits native state without a live catalog", async () => {
  const { api, session } = await openCodeTask("first native turn");
  await untilChat(
    api,
    session.id,
    (view) => view.state.turn === "settled" && (view.state.queue?.length ?? 0) === 0,
    "the first native turn",
  );
  await fakeScenario("catalog-mode", "error");
  await api.chat.send({ sessionId: session.id, text: "later native turn", mode: "prompt" });
  const settled = await untilChat(
    api,
    session.id,
    (view) =>
      view.state.turn === "settled" &&
      view.items.some((item) => item.kind === "user-message" && item.text === "later native turn"),
    "the later native turn",
  );
  expect(settled.state.selection).toBeNull();
  expect((await promptsOf()).filter((entry) => entry["text"] === "later native turn")).toEqual([
    expect.objectContaining({
      sessionID: session.agentSessionId,
      modelOverride: null,
      variantOverride: null,
    }),
  ]);
  expect(await modelSwitches()).toEqual([]);
}, 20_000);

test("ordinary variant refusals retain each unsent attempt without changing RPC refusal or replaying", async () => {
  const { api, session } = await openCodeTask("first before refusal");
  await untilChat(
    api,
    session.id,
    (view) => view.state.turn === "settled" && (view.state.queue?.length ?? 0) === 0,
    "the first turn",
  );
  const model = { provider: "stub", id: "stub-model" };
  await api.chat.setModel({
    sessionId: session.id,
    model,
    variant: { kind: "named", name: "high" },
  });
  await fakeScenario("catalog-mode", "single-variant");
  const text = "keep this refused draft";
  await expect(
    api.chat.send({ sessionId: session.id, text, mode: "prompt" }),
  ).rejects.toMatchObject({
    code: "CHAT_UNAVAILABLE",
  });
  await expect(
    api.chat.send({ sessionId: session.id, text, mode: "prompt" }),
  ).rejects.toMatchObject({
    code: "CHAT_UNAVAILABLE",
  });
  const refused = await untilChat(
    api,
    session.id,
    (view) =>
      view.state.queue?.filter((entry) => entry.text === text && entry.status === "undelivered")
        .length === 2,
    "both definitely unsent attempts",
  );
  const attempts = refused.state.queue!.filter((entry) => entry.text === text);
  expect(new Set(attempts.map((entry) => entry.id)).size).toBe(2);
  for (const entry of attempts) {
    expect(entry.selection).toMatchObject({ model, variant: { kind: "named", name: "high" } });
    expect(refused.items).toContainEqual({
      kind: "error",
      id: `chat:queue:${entry.id}`,
      text: "Variant high unconfirmed. Message not sent.",
    });
  }
  expect((await promptsOf()).filter((entry) => entry["text"] === text)).toEqual([]);
  expect(await modelSwitches()).toEqual([]);

  await fakeScenario("catalog-mode", "normal");
  await api.sessions.stop({ id: session.id });
  await api.sessions.restart({ id: session.id, size: SIZE });
  const restored = await untilChat(
    api,
    session.id,
    (view) =>
      view.state.queue?.filter((entry) => entry.text === text && entry.status === "undelivered")
        .length === 2 &&
      view.state.models.some((candidate) => candidate.variants?.includes("high")),
    "both unsent attempts after restart",
  );
  expect(
    restored.state.queue?.filter((entry) => entry.text === text).map((entry) => entry.id),
  ).toEqual(attempts.map((entry) => entry.id));
  expect((await promptsOf()).filter((entry) => entry["text"] === text)).toEqual([]);
}, 20_000);

test("a variant refusal remains attached to its attempted choice when another client changes selection", async () => {
  const { api, session } = await openCodeTask("before racing choice");
  await untilChat(
    api,
    session.id,
    (view) => view.state.turn === "settled" && (view.state.queue?.length ?? 0) === 0,
    "the first turn",
  );
  const model = { provider: "stub", id: "stub-model" };
  await api.chat.setModel({
    sessionId: session.id,
    model,
    variant: { kind: "named", name: "high" },
  });
  await fakeScenario("catalog-mode", "hold");
  const sending = api.chat
    .send({ sessionId: session.id, text: "original choice", mode: "prompt" })
    .catch((error: unknown) => error);
  await expect
    .poll(
      async () => (await openCodeJournal()).some((entry) => entry["action"] === "catalog-held"),
      {
        timeout: 10_000,
      },
    )
    .toBe(true);
  const other = await server.rpc();
  const changing = other.chat.setModel({
    sessionId: session.id,
    model,
    variant: { kind: "default" },
  });
  try {
    await fakeScenario("catalog-mode", "single-variant");
    process.kill((await serveLaunches())[0]!.pid, "SIGUSR2");
    expect(await sending).toMatchObject({ code: "CHAT_UNAVAILABLE" });
    await changing;
    const snapshot = await untilChat(
      api,
      session.id,
      (view) =>
        view.state.selection?.variant?.kind === "default" &&
        view.state.queue?.some(
          (entry) => entry.text === "original choice" && entry.status === "undelivered",
        ) === true,
      "the refusal and later choice",
    );
    const entry = snapshot.state.queue!.find((candidate) => candidate.text === "original choice")!;
    expect(entry.selection?.variant).toEqual({ kind: "named", name: "high" });
    expect(snapshot.items).toContainEqual({
      kind: "error",
      id: `chat:queue:${entry.id}`,
      text: "Variant high unconfirmed. Message not sent.",
    });
    expect(
      (await promptsOf()).filter((candidate) => candidate["text"] === "original choice"),
    ).toEqual([]);
    expect(await modelSwitches()).toEqual([]);
  } finally {
    await fakeScenario("catalog-mode", "normal");
  }
}, 20_000);

test.each(["empty", "single-variant"] as const)(
  "a partial OpenCode %s snapshot leaves the remembered variant unconfirmed and unsent",
  async (mode) => {
    const model = { provider: "stub", id: "stub-model" };
    const scope = { kind: "opencode" as const, profileId: null };
    seedConfirmedVariant(server.dataDir, scope, model, { kind: "named", name: "high" });
    await fakeScenario("catalog-mode", mode);
    const project = (await addProject(server)).project;
    const api = await server.rpc();
    const task = await api.tasks.create({
      projectId: project.id,
      prompt: `partial ${mode}`,
      agent: { kind: "opencode", view: "chat", expectedModel: model },
      workspace: { type: "new-branch" },
    });
    const session = (await sessionsOf(api)).find((each) => each.id === task.primarySessionId)!;
    const refused = await untilChat(
      api,
      session.id,
      (view) =>
        view.state.queue?.some(
          (entry) => entry.text === `partial ${mode}` && entry.status === "undelivered",
        ) === true,
      "the unconfirmed variant prompt",
    );
    expect(refused.state.selectionIssue).toEqual({ variant: "high", reason: "unconfirmed" });
    expect(
      refused.state.queue?.find((entry) => entry.text === `partial ${mode}`)?.selection,
    ).toMatchObject({ model, variant: { kind: "named", name: "high" } });
    expect(
      refused.items.some(
        (item) =>
          item.kind === "error" && item.text === "Variant high unconfirmed. Message not sent.",
      ),
    ).toBe(true);
    expect(await api.models.thinking({ scope, model })).toEqual({
      level: null,
      variant: { kind: "named", name: "high" },
    });
    expect((await promptsOf()).filter((entry) => entry["text"] === `partial ${mode}`)).toEqual([]);
    await fakeScenario("catalog-mode", "normal");
    await api.sessions.stop({ id: session.id });
    await api.sessions.restart({ id: session.id, size: SIZE });
    await untilChat(
      api,
      session.id,
      (view) =>
        view.state.queue?.some(
          (entry) => entry.text === `partial ${mode}` && entry.status === "undelivered",
        ) === true && view.state.models.some((candidate) => candidate.variants?.includes("high")),
      "the preserved initial prompt after recovery",
    );
    expect((await promptsOf()).filter((entry) => entry["text"] === `partial ${mode}`)).toEqual([]);
    await api.chat.send({ sessionId: session.id, text: `new ${mode}`, mode: "prompt" });
    await untilChat(
      api,
      session.id,
      (view) =>
        view.state.turn === "settled" &&
        view.items.some((item) => item.kind === "user-message" && item.text === `new ${mode}`),
      "a new prompt after a positive offer",
    );
    expect((await promptsOf()).filter((entry) => entry["text"] === `new ${mode}`)).toHaveLength(1);
    expect((await modelSwitches()).at(-1)).toMatchObject({
      model: { id: "stub-model", providerID: "stub", variant: "high" },
    });
    expect(await api.models.thinking({ scope, model })).toEqual({
      level: null,
      variant: { kind: "named", name: "high" },
    });
  },
  20_000,
);

test.each(["expected", "explicit-variant", "remembered-variant"] as const)(
  "an OpenCode %s launch remains unsent when the live catalog is unavailable",
  async (choice) => {
    const model = { provider: "stub", id: "stub-model" };
    if (choice === "remembered-variant")
      seedConfirmedVariant(server.dataDir, { kind: "opencode", profileId: null }, model, {
        kind: "named",
        name: "high",
      });
    await fakeScenario("catalog-mode", "error");
    const project = (await addProject(server)).project;
    const api = await server.rpc();
    const text = `unavailable ${choice}`;
    const task = await api.tasks.create({
      projectId: project.id,
      prompt: text,
      agent: {
        kind: "opencode",
        view: "chat",
        expectedModel: model,
        ...(choice === "explicit-variant"
          ? { thinking: { model, variant: { kind: "named" as const, name: "high" } } }
          : {}),
      },
      workspace: { type: "new-branch" },
    });
    const session = (await sessionsOf(api)).find((each) => each.id === task.primarySessionId)!;
    const refused = await untilChat(
      api,
      session.id,
      (view) =>
        view.state.queue?.some((entry) => entry.text === text && entry.status === "undelivered") ===
        true,
      "the preserved unsent initial prompt",
    );
    expect(refused.state.queue?.find((entry) => entry.text === text)?.selection).toMatchObject({
      model,
      ...(choice === "expected" ? {} : { variant: { kind: "named", name: "high" } }),
    });
    expect((await promptsOf()).filter((entry) => entry["text"] === text)).toEqual([]);
    expect(await modelSwitches()).toEqual([]);
    await fakeScenario("catalog-mode", "normal");
    await api.sessions.stop({ id: session.id });
    await api.sessions.restart({ id: session.id, size: SIZE });
    await untilChat(
      api,
      session.id,
      (view) =>
        view.state.queue?.some((entry) => entry.text === text && entry.status === "undelivered") ===
        true,
      "the preserved prompt after restart",
    );
    expect((await promptsOf()).filter((entry) => entry["text"] === text)).toEqual([]);
  },
  20_000,
);

test("a native initial prompt with unknown delivery is not replayed after recovery", async () => {
  await fakeScenario("catalog-mode", "error");
  await fakeScenario("prompt-mode", "lost");
  const { api, session } = await openCodeTask("possibly delivered initial");
  const uncertain = await untilChat(
    api,
    session.id,
    (view) =>
      view.state.queue?.some(
        (entry) => entry.text === "possibly delivered initial" && entry.status === "uncertain",
      ) === true,
    "the uncertain initial prompt",
  );
  expect(
    uncertain.state.queue?.find((entry) => entry.text === "possibly delivered initial"),
  ).toMatchObject({ selection: null });
  await fakeScenario("catalog-mode", "normal");
  await fakeScenario("prompt-mode", "normal");
  await api.sessions.stop({ id: session.id });
  await api.sessions.restart({ id: session.id, size: SIZE });
  await untilChat(
    api,
    session.id,
    (view) =>
      view.state.queue?.some(
        (entry) => entry.text === "possibly delivered initial" && entry.status === "uncertain",
      ) === true,
    "the uncertainty after restart",
  );
  expect(
    (await promptsOf()).filter((entry) => entry["text"] === "possibly delivered initial"),
  ).toHaveLength(1);
  await expect(
    api.sessions.setView({ id: session.id, view: "terminal", size: SIZE }),
  ).rejects.toMatchObject({ data: { message: expect.stringContaining("delivery") } });
}, 20_000);

test("a stored non-null queue selection of unknown provenance still requires catalog validation", async () => {
  const { api, session } = await openCodeTask("first before old queue");
  await untilChat(
    api,
    session.id,
    (view) => view.state.turn === "settled" && (view.state.queue?.length ?? 0) === 0,
    "the first turn",
  );
  await api.sessions.stop({ id: session.id });
  const selection = { model: { provider: "stub", id: "stub-model" }, level: null };
  const db = new DatabaseSync(join(server.dataDir, "corral.db"));
  try {
    db.prepare(
      `INSERT INTO chat_queue (id, session_id, text, selection, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      "queued:old-selection",
      session.id,
      "old queued choice",
      JSON.stringify(selection),
      "queued",
      1,
    );
  } finally {
    db.close();
  }
  await fakeScenario("catalog-mode", "error");
  await api.sessions.restart({ id: session.id, size: SIZE });
  const refused = await untilChat(
    api,
    session.id,
    (view) =>
      view.state.queue?.some(
        (entry) => entry.text === "old queued choice" && entry.status === "undelivered",
      ) === true,
    "the old choice refused without a catalog",
  );
  expect(
    refused.state.queue?.find((entry) => entry.text === "old queued choice")?.selection,
  ).toEqual(selection);
  expect((await promptsOf()).filter((entry) => entry["text"] === "old queued choice")).toEqual([]);
  expect(await modelSwitches()).toEqual([]);
}, 20_000);

test("a new OpenCode chat applies the remembered variant when the launch carries no thinking", async () => {
  const model = { provider: "stub", id: "stub-model" };
  const scope = { kind: "opencode" as const, profileId: null };
  seedConfirmedVariant(server.dataDir, scope, model, { kind: "named", name: "high" });
  const project = (await addProject(server)).project;
  const api = await server.rpc();
  const task = await api.tasks.create({
    projectId: project.id,
    prompt: "remembered variant",
    agent: { kind: "opencode", view: "chat", expectedModel: model },
    workspace: { type: "new-branch" },
  });
  const session = (await sessionsOf(api)).find((each) => each.id === task.primarySessionId)!;
  const settled = await untilChat(
    api,
    session.id,
    (view) =>
      view.items.some(
        (item) => item.kind === "user-message" && item.text === "remembered variant",
      ) &&
      view.state.turn === "settled" &&
      (view.state.queue?.length ?? 0) === 0,
    "the remembered variant turn",
  );
  expect(
    (await modelSwitches()).find(
      (entry) => isRecord(entry["model"]) && entry["model"]["id"] === "stub-model",
    ),
  ).toMatchObject({ model: { id: "stub-model", providerID: "stub", variant: "high" } });
  expect(settled.state.variant).toBe("high");
  expect(await api.models.thinking({ scope, model })).toEqual({
    level: null,
    variant: { kind: "named", name: "high" },
  });
});

test("an OpenCode task created with a chosen model starts on it without a redundant switch", async () => {
  const project = (await addProject(server)).project;
  const api = await server.rpc();
  const task = await api.tasks.create({
    projectId: project.id,
    prompt: "stream please",
    agent: {
      kind: "opencode",
      view: "chat",
      expectedModel: { provider: "other", id: "other-model" },
    },
    workspace: { type: "new-branch" },
  });
  const session = (await sessionsOf(api)).find((each) => each.id === task.primarySessionId);
  expect(session).toBeDefined();
  const settled = await untilChat(
    api,
    session!.id,
    (view) => textOf(view).includes("Hello world") && view.state.turn === "settled",
    "the first turn on the chosen model",
  );
  const entries = await openCodeJournal();
  const created = entries.findIndex((entry) => entry["action"] === "session-create");
  const prompted = entries.findIndex((entry) => entry["action"] === "prompt");
  expect(entries[created]).toMatchObject({ model: { id: "other-model", providerID: "other" } });
  expect(created).toBeLessThan(prompted);
  // The creation carried the model, so the prompt's own read finds it already in place.
  expect(await modelSwitches()).toEqual([]);
  expect(settled.state.model).toMatchObject({ provider: "other", id: "other-model" });
});

test("an unoffered pre-start model refuses the first prompt instead of sending it", async () => {
  const project = (await addProject(server)).project;
  const api = await server.rpc();
  const task = await api.tasks.create({
    projectId: project.id,
    prompt: "stream please",
    agent: {
      kind: "opencode",
      view: "chat",
      expectedModel: { provider: "stub", id: "missing-model" },
    },
    workspace: { type: "new-branch" },
  });
  const session = (await sessionsOf(api)).find((each) => each.id === task.primarySessionId);
  expect(session).toBeDefined();
  const refused = await untilChat(
    api,
    session!.id,
    (view) =>
      view.items.some(
        (item) =>
          item.kind === "error" &&
          item.text.includes("stream please") &&
          item.text.includes("the selected model was not confirmed"),
      ),
    "the refused initial prompt",
  );
  expect(refused.items.filter((item) => item.kind === "user-message")).toEqual([]);
  expect((await openCodeJournal()).filter((entry) => entry["action"] === "prompt")).toEqual([]);
  expect(await modelSwitches()).toEqual([]);
});

test("a refused OpenCode model switch keeps the queued words and sends no prompt", async () => {
  const { api, session } = await openCodeTask("stream please");
  await untilChat(
    api,
    session.id,
    (view) => view.state.turn === "settled" && (view.state.queue?.length ?? 0) === 0,
    "the first turn",
  );
  await api.chat.setModel({
    sessionId: session.id,
    model: { provider: "other", id: "other-model" },
  });
  await fakeScenario("model-switch-mode", "fail");
  await api.chat.send({ sessionId: session.id, text: "keep my words", mode: "prompt" });
  const kept = await untilChat(
    api,
    session.id,
    (view) =>
      view.items.some(
        (item) =>
          item.kind === "error" &&
          item.text.includes("This queued message was not sent: keep my words"),
      ),
    "the refused queued message",
  );
  expect(kept.state.model).toMatchObject({ provider: "stub", id: "stub-model" });
  expect(kept.state.selection).toEqual({
    model: { provider: "other", id: "other-model" },
    level: null,
  });
  const entries = await openCodeJournal();
  expect(entries.filter((entry) => entry["action"] === "prompt")).toEqual([
    expect.objectContaining({ text: "stream please" }),
  ]);
  expect(
    (await modelSwitches()).find(
      (entry) => isRecord(entry["model"]) && entry["model"]["id"] === "other-model",
    ),
  ).toMatchObject({
    model: { id: "other-model", providerID: "other" },
    mode: "fail",
  });
  // A 400 is the server answering and refusing, so it is not a doubtful write: the terminal opens
  // on the same native generation that answered.
  const opened = await api.sessions.setView({ id: session.id, view: "terminal", size: SIZE });
  expect(opened).toMatchObject({ view: "terminal", terminalId: expect.any(String) });
});

test("a terminal launch reservation holds queued chat until its terminal exits", async () => {
  const { api, session, projectId } = await openCodeTask();
  await untilChat(
    api,
    session.id,
    (view) => view.state.turn === "settled" && view.state.queue?.length === 0,
    "first turn",
  );
  const other = await openCodeTask("other initial", "main-worktree", projectId);
  await untilChat(
    other.api,
    other.session.id,
    (view) => view.state.turn === "settled" && view.state.queue?.length === 0,
    "other turn",
  );
  await api.chat.setModel({
    sessionId: session.id,
    model: { provider: "other", id: "other-model" },
  });
  const barrier = holdTerminal();
  const first = api.sessions.setView({ id: session.id, view: "terminal", size: SIZE });
  const secondClient = await server.rpc();
  try {
    expect(await barrier.entered.promise).toBe(session.id);
    const second = secondClient.sessions.setView({ id: session.id, view: "terminal", size: SIZE });
    await api.chat.send({ sessionId: session.id, text: "held queued turn", mode: "follow-up" });
    await expect(
      api.chat.send({ sessionId: session.id, text: "refused prompt", mode: "prompt" }),
    ).rejects.toMatchObject({ data: { reason: "turn-unconfirmed" } });
    await other.api.chat.send({ sessionId: other.session.id, text: "independent", mode: "prompt" });
    await untilChat(
      other.api,
      other.session.id,
      (view) =>
        view.items.some((item) => item.kind === "user-message" && item.text === "independent"),
      "independent session",
    );
    expect(await modelSwitches()).toEqual([]);
    expect(
      (await openCodeJournal()).filter(
        (entry) => entry["text"] === "held queued turn" || entry["text"] === "refused prompt",
      ),
    ).toEqual([]);
    barrier.release.resolve();
    const [opened, duplicate] = await Promise.all([first, second]);
    expect(duplicate.terminalId).toBe(opened.terminalId);
    await untilChat(
      api,
      session.id,
      (view) =>
        view.state.queue?.some(
          (entry) => entry.text === "held queued turn" && entry.status === "queued",
        ) === true,
      "queued behind live terminal",
    );
    expect(await modelSwitches()).toEqual([]);
    await expect
      .poll(
        async () =>
          (await agents.launches()).find(
            (launch) => launch.agent === "opencode" && launch.argv[0] !== "serve",
          ),
        { timeout: 10_000 },
      )
      .toBeDefined();
    // End the TUI through its own PTY input instead of a race with a just-spawned process: the
    // session service confirms the exit, releases the queue, and the fake handles `exit` itself.
    const tui = await server.attach(opened.terminalId!);
    await tui.waitForScreen("fake opencode ready");
    tui.type("exit\n");
    await untilChat(
      api,
      session.id,
      (view) =>
        view.items.some(
          (item) => item.kind === "user-message" && item.text === "held queued turn",
        ) && view.state.turn === "settled",
      "queued turn after exit",
    );
    expect(
      (await openCodeJournal()).filter((entry) => entry["text"] === "held queued turn"),
    ).toHaveLength(1);
    expect(await modelSwitches()).toHaveLength(1);
  } finally {
    barrier.release.resolve();
  }
}, 20_000);

test("an initial prompt queued during hydration runs before an early follow-up", async () => {
  await fakeScenario("catalog-mode", "hold");
  const { api, session } = await openCodeTask("initial first");
  try {
    await expect
      .poll(
        async () => (await openCodeJournal()).some((entry) => entry["action"] === "catalog-held"),
        { timeout: 10_000 },
      )
      .toBe(true);
    // The user queues a follow-up while the transcript is still hydrating; the task's own prompt
    // arrives after that queue row and must still be the first turn.
    await api.chat.send({ sessionId: session.id, text: "early follow-up", mode: "follow-up" });
    const serverLaunch = (await serveLaunches())[0]!;
    await fakeScenario("catalog-mode", "normal");
    process.kill(serverLaunch.pid, "SIGUSR2");
    await untilChat(
      api,
      session.id,
      (view) =>
        view.state.turn === "settled" &&
        (view.state.queue?.length ?? 0) === 0 &&
        view.items.some((item) => item.kind === "user-message" && item.text === "early follow-up"),
      "the initial prompt and the early follow-up",
    );
    expect(
      (await openCodeJournal())
        .filter((entry) => entry["action"] === "prompt")
        .map((entry) => entry["text"]),
    ).toEqual(["initial first", "early follow-up"]);
  } finally {
    await fakeScenario("catalog-mode", "normal");
  }
}, 20_000);

test("an initial prompt waits durably when a terminal wins during hydration", async () => {
  await fakeScenario("catalog-mode", "hold");
  const { api, session } = await openCodeTask("initial held text");
  await expect
    .poll(
      async () => (await openCodeJournal()).some((entry) => entry["action"] === "catalog-held"),
      { timeout: 10_000 },
    )
    .toBe(true);
  const serverLaunch = (await serveLaunches())[0]!;
  const barrier = holdTerminal();
  const opening = api.sessions.setView({ id: session.id, view: "terminal", size: SIZE });
  try {
    expect(await barrier.entered.promise).toBe(session.id);
    await fakeScenario("catalog-mode", "normal");
    process.kill(serverLaunch.pid, "SIGUSR2");
    await untilChat(
      api,
      session.id,
      (view) =>
        view.state.queue?.some(
          (entry) => entry.text === "initial held text" && entry.status === "queued",
        ) === true,
      "visible held initial prompt",
    );
    expect((await openCodeJournal()).filter((entry) => entry["action"] === "prompt")).toEqual([]);
    expect(await modelSwitches()).toEqual([]);
    barrier.release.resolve();
    const opened = await opening;
    expect(opened.terminalId).not.toBeNull();
    expect((await openCodeJournal()).filter((entry) => entry["action"] === "prompt")).toEqual([]);
    await expect
      .poll(
        async () =>
          (await agents.launches()).find(
            (launch) => launch.agent === "opencode" && launch.argv[0] !== "serve",
          ),
        { timeout: 10_000 },
      )
      .toBeDefined();
    const tui = (await agents.launches()).find(
      (launch) => launch.agent === "opencode" && launch.argv[0] !== "serve",
    )!;
    process.kill(tui.pid, "SIGTERM");
    await untilChat(
      api,
      session.id,
      (view) =>
        view.items.some(
          (item) => item.kind === "user-message" && item.text === "initial held text",
        ) && view.state.turn === "settled",
      "initial prompt after terminal exit",
    );
    expect(
      (await openCodeJournal()).filter((entry) => entry["text"] === "initial held text"),
    ).toHaveLength(1);
  } finally {
    barrier.release.resolve();
  }
});

test("a cancelled reserved terminal launch releases its queued chat turn once", async () => {
  const { api, session } = await openCodeTask();
  await untilChat(
    api,
    session.id,
    (view) => view.state.turn === "settled" && view.state.queue?.length === 0,
    "first turn",
  );
  await api.chat.setModel({
    sessionId: session.id,
    model: { provider: "other", id: "other-model" },
  });
  const barrier = holdTerminal();
  const opening = api.sessions.setView({ id: session.id, view: "terminal", size: SIZE });
  try {
    expect(await barrier.entered.promise).toBe(session.id);
    await api.chat.send({ sessionId: session.id, text: "after failed launch", mode: "follow-up" });
    expect(await modelSwitches()).toEqual([]);
    barrier.release.reject(new Error("injected terminal launch cancellation"));
    await expect(opening).rejects.toThrow("Internal server error");
    await untilChat(
      api,
      session.id,
      (view) =>
        view.items.some(
          (item) => item.kind === "user-message" && item.text === "after failed launch",
        ) && view.state.turn === "settled",
      "queued turn after launch failure",
    );
    expect(
      (await openCodeJournal()).filter((entry) => entry["text"] === "after failed launch"),
    ).toHaveLength(1);
    expect(await modelSwitches()).toHaveLength(1);
  } finally {
    barrier.release.resolve();
  }
});

test("a lost model switch response refuses a terminal and another prompt without retrying", async () => {
  const { api, session } = await openCodeTask();
  await untilChat(
    api,
    session.id,
    (view) => view.state.turn === "settled" && (view.state.queue?.length ?? 0) === 0,
    "the first turn",
  );
  await api.chat.setModel({
    sessionId: session.id,
    model: { provider: "other", id: "other-model" },
  });
  await fakeScenario("model-switch-mode", "lost");
  await api.chat.send({ sessionId: session.id, text: "keep these words", mode: "prompt" });
  await untilChat(
    api,
    session.id,
    (view) =>
      view.state.queue?.some(
        (entry) => entry.text === "keep these words" && entry.status === "undelivered",
      ) === true,
    "the unsent message",
  );
  await expect(
    api.sessions.setView({ id: session.id, view: "terminal", size: SIZE }),
  ).rejects.toMatchObject({ data: { message: expect.stringContaining("model switch") } });
  await expect(
    api.chat.send({ sessionId: session.id, text: "do not send", mode: "prompt" }),
  ).rejects.toMatchObject({ data: { reason: "turn-unconfirmed" } });
  expect((await modelSwitches()).filter((entry) => entry["mode"] === "lost")).toHaveLength(1);
  expect(
    (await openCodeJournal())
      .filter((entry) => entry["action"] === "prompt")
      .map((entry) => entry["text"]),
  ).toEqual(["stream please"]);
  await api.sessions.stop({ id: session.id });
  await api.sessions.setView({ id: session.id, view: "terminal", size: SIZE });
  expect(await api.sessions.restart({ id: session.id, size: SIZE })).toMatchObject({
    view: "terminal",
    state: "running",
  });
});

test("an ambiguous model-switch answer shows no provider text and is not retried", async () => {
  const { api, session } = await openCodeTask();
  await untilChat(
    api,
    session.id,
    (view) => view.state.turn === "settled" && (view.state.queue?.length ?? 0) === 0,
    "the first turn",
  );
  await api.chat.setModel({
    sessionId: session.id,
    model: { provider: "other", id: "other-model" },
  });
  await fakeScenario("model-switch-mode", "error");
  try {
    await api.chat.send({ sessionId: session.id, text: "keep these words", mode: "prompt" });
    const view = await untilChat(
      api,
      session.id,
      (snapshot) =>
        snapshot.state.queue?.some(
          (entry) => entry.text === "keep these words" && entry.status === "undelivered",
        ) === true,
      "the unsent message",
    );
    // The 500's own sentence never reaches a client item or the durable queue.
    expect(JSON.stringify(view.items)).not.toContain("provider secret");
    expect(JSON.stringify(view.state.queue)).not.toContain("provider secret");
    expect((await modelSwitches()).filter((entry) => entry["mode"] === "error")).toHaveLength(1);
    expect(
      (await openCodeJournal())
        .filter((entry) => entry["action"] === "prompt")
        .map((entry) => entry["text"]),
    ).toEqual(["stream please"]);
    await expect(
      api.sessions.setView({ id: session.id, view: "terminal", size: SIZE }),
    ).rejects.toMatchObject({ data: { message: expect.stringContaining("model switch") } });
  } finally {
    await fakeScenario("model-switch-mode", "ok");
  }
});

test("an unexpected OpenCode 2xx model write is ambiguous, not a refusal or a retry", async () => {
  const { api, session } = await openCodeTask();
  await untilChat(
    api,
    session.id,
    (view) => view.state.turn === "settled" && (view.state.queue?.length ?? 0) === 0,
    "the first turn",
  );
  await api.chat.setModel({
    sessionId: session.id,
    model: { provider: "other", id: "other-model" },
  });
  await fakeScenario("model-switch-mode", "success");
  try {
    await api.chat.send({ sessionId: session.id, text: "keep these words", mode: "prompt" });
    const view = await untilChat(
      api,
      session.id,
      (snapshot) =>
        snapshot.state.queue?.some(
          (entry) => entry.text === "keep these words" && entry.status === "undelivered",
        ) === true,
      "the ambiguous write",
    );
    // The prompt was never sent, the response body never reaches the client, and the write is not
    // reported as a refusal that would let the queue or a later prompt try again.
    expect(JSON.stringify(view.items)).not.toContain("provider secret");
    expect(JSON.stringify(view.items)).toContain("the model switch outcome is unknown");
    expect(JSON.stringify(view.state.queue)).not.toContain("provider secret");
    expect((await modelSwitches()).filter((entry) => entry["mode"] === "success")).toHaveLength(1);
    expect(
      (await openCodeJournal())
        .filter((entry) => entry["action"] === "prompt")
        .map((entry) => entry["text"]),
    ).toEqual(["stream please"]);
    await expect(
      api.chat.send({ sessionId: session.id, text: "do not send", mode: "prompt" }),
    ).rejects.toMatchObject({ data: { reason: "turn-unconfirmed" } });
    await expect(
      api.sessions.setView({ id: session.id, view: "terminal", size: SIZE }),
    ).rejects.toMatchObject({ data: { message: expect.stringContaining("model switch") } });
    // The late write landed, so the native session keeps the model the ambiguous answer applied.
    expect(await modelSwitches()).toHaveLength(1);
  } finally {
    await fakeScenario("model-switch-mode", "ok");
  }
});

test("terminal opening is refused while a model switch is in flight", async () => {
  const { api, session, projectId } = await openCodeTask();
  await untilChat(
    api,
    session.id,
    (view) => view.state.turn === "settled" && (view.state.queue?.length ?? 0) === 0,
    "the first turn",
  );
  const other = await openCodeTask("other first", "main-worktree", projectId);
  await untilChat(
    other.api,
    other.session.id,
    (view) => view.state.turn === "settled" && (view.state.queue?.length ?? 0) === 0,
    "the other session's first turn",
  );
  await api.chat.setModel({
    sessionId: session.id,
    model: { provider: "other", id: "other-model" },
  });
  await fakeScenario("model-switch-mode", "hold");
  await api.chat.send({ sessionId: session.id, text: "held dispatch", mode: "prompt" });
  const deadline = Date.now() + 10_000;
  // oxlint-disable-next-line no-await-in-loop -- wait for the fake's observable request
  while (!(await modelSwitches()).some((entry) => entry["mode"] === "hold")) {
    if (Date.now() >= deadline) throw new Error("the model switch did not arrive");
    // oxlint-disable-next-line no-await-in-loop -- wait for the fake's observable request
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  try {
    await expect(
      api.sessions.setView({ id: session.id, view: "terminal", size: SIZE }),
    ).rejects.toMatchObject({ data: { message: expect.stringContaining("dispatching") } });
    const anotherClient = await server.rpc();
    await expect(
      anotherClient.sessions.setView({ id: session.id, view: "terminal", size: SIZE }),
    ).rejects.toMatchObject({ data: { message: expect.stringContaining("dispatching") } });
    await other.api.chat.send({
      sessionId: other.session.id,
      text: "other continues",
      mode: "prompt",
    });
    await untilChat(
      other.api,
      other.session.id,
      (view) =>
        view.items.some((item) => item.kind === "user-message" && item.text === "other continues"),
      "the other session's prompt",
    );
    expect((await openCodeJournal()).filter((entry) => entry["text"] === "held dispatch")).toEqual(
      [],
    );
  } finally {
    await fakeScenario("model-switch-mode", "ok");
  }
  await untilChat(
    api,
    session.id,
    (view) =>
      view.items.some((item) => item.kind === "user-message" && item.text === "held dispatch"),
    "the admitted prompt",
  );
});

test("unknown prompt delivery refuses a stopped terminal after server replacement", async () => {
  const { api, session } = await openCodeTask();
  await untilChat(
    api,
    session.id,
    (view) => view.state.turn === "settled" && (view.state.queue?.length ?? 0) === 0,
    "the first turn",
  );
  await api.sessions.stop({ id: session.id });
  const db = new DatabaseSync(join(server.dataDir, "corral.db"));
  try {
    db.prepare(
      `INSERT INTO chat_queue (id, session_id, text, selection, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("queued:unknown-opencode", session.id, "possibly admitted", null, "sending", 1);
  } finally {
    db.close();
  }
  await server.restart();
  const replacement = await server.rpc();
  await replacement.sessions.setView({ id: session.id, view: "terminal", size: SIZE });
  await expect(replacement.sessions.restart({ id: session.id, size: SIZE })).rejects.toMatchObject({
    data: { message: expect.stringContaining("delivery") },
  });
  expect(
    (await openCodeJournal()).filter((entry) => entry["text"] === "possibly admitted"),
  ).toEqual([]);
});

test("frontend exit during a lost model switch keeps the shared generation guarded", async () => {
  const { api, session, projectId } = await openCodeTask();
  await untilChat(
    api,
    session.id,
    (view) => view.state.turn === "settled" && (view.state.queue?.length ?? 0) === 0,
    "the first turn",
  );
  const other = await openCodeTask("keep server alive", "main-worktree", projectId);
  await untilChat(
    other.api,
    other.session.id,
    (view) => view.state.turn === "settled",
    "other session",
  );
  await api.chat.setModel({
    sessionId: session.id,
    model: { provider: "other", id: "other-model" },
  });
  await fakeScenario("model-switch-mode", "hold");
  await api.chat.send({ sessionId: session.id, text: "unsent after exit", mode: "prompt" });
  const deadline = Date.now() + 10_000;
  // oxlint-disable-next-line no-await-in-loop -- wait for the fake's observable request
  while (!(await modelSwitches()).some((entry) => entry["mode"] === "hold")) {
    if (Date.now() >= deadline) throw new Error("the model switch did not arrive");
    // oxlint-disable-next-line no-await-in-loop -- wait for the fake's observable request
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  try {
    await api.sessions.stop({ id: session.id });
    await api.sessions.restart({ id: session.id, size: SIZE });
    await fakeScenario("model-switch-mode", "lost");
    await untilChat(
      api,
      session.id,
      (view) =>
        view.state.queue?.some(
          (entry) => entry.text === "unsent after exit" && entry.status === "undelivered",
        ) === true,
      "the definitely unsent prompt",
    );
    await expect(
      api.sessions.setView({ id: session.id, view: "terminal", size: SIZE }),
    ).rejects.toMatchObject({ data: { message: expect.stringContaining("model switch") } });
    expect(
      (await openCodeJournal()).filter((entry) => entry["text"] === "unsent after exit"),
    ).toEqual([]);
  } finally {
    await fakeScenario("model-switch-mode", "ok");
  }
});

test("an unconfirmed OpenCode model refuses the next send instead of using the old model", async () => {
  const { api, session } = await openCodeTask("stream please");
  await untilChat(
    api,
    session.id,
    (view) => view.state.turn === "settled" && (view.state.queue?.length ?? 0) === 0,
    "the first turn",
  );
  await expect(
    api.chat.setModel({ sessionId: session.id, model: { provider: "stub", id: "missing-model" } }),
  ).rejects.toMatchObject({ code: "CHAT_UNAVAILABLE" });
  await expect(
    api.chat.send({ sessionId: session.id, text: "draft stays here", mode: "prompt" }),
  ).rejects.toMatchObject({ code: "CHAT_UNAVAILABLE" });
  const view = await untilChat(api, session.id, () => true, "the refused selection");
  expect(view.state.selection).toEqual({
    model: { provider: "stub", id: "missing-model" },
    level: null,
  });
  expect(view.state.model).toMatchObject({ provider: "stub", id: "stub-model" });
  expect(
    (await openCodeJournal()).filter(
      (entry) => entry["action"] === "prompt" && entry["text"] === "draft stays here",
    ),
  ).toEqual([]);
});

test("OpenCode ignores a stale durable completion while the current execution is running", async () => {
  const { api, session } = await openCodeTask("stale-events");
  const running = await untilChat(
    api,
    session.id,
    (view) => textOf(view).includes("still running"),
    "the current execution",
  );
  expect(running.state.turn).toBe("working");
  await api.chat.send({ sessionId: session.id, text: "must wait", mode: "follow-up" });
  const queued = await untilChat(
    api,
    session.id,
    (view) => view.state.followUp.includes("must wait"),
    "the queued message",
  );
  expect(queued.state.turn).toBe("working");
  expect((await openCodeJournal()).filter((entry) => entry["text"] === "must wait")).toEqual([]);
  await api.chat.abort({ sessionId: session.id });
});

test("OpenCode shutdown interruption does not release a queued prompt", async () => {
  const { api, session } = await openCodeTask("shutdown-interruption");
  await untilChat(
    api,
    session.id,
    (view) => textOf(view).includes("interrupted for shutdown") && view.state.turn === "aborted",
    "the shutdown interruption",
  );
  await api.chat.send({ sessionId: session.id, text: "wait for recovery", mode: "follow-up" });
  await untilChat(
    api,
    session.id,
    (view) => view.state.followUp.includes("wait for recovery"),
    "the paused prompt",
  );
  expect(
    (await openCodeJournal()).filter((entry) => entry["text"] === "wait for recovery"),
  ).toEqual([]);
});

test("an OpenCode chat task streams on the one server it starts, and opens its terminal as a client of it", async () => {
  const { api, session } = await openCodeTask();
  const capabilities = await api.chat.capabilities();
  expect(capabilities.drivers).toContainEqual({
    kind: "opencode",
    steer: true,
    followUp: true,
    approvals: true,
    modelSwitch: true,
    reasoningLevels: false,
    variants: true,
    terminalView: "both-live",
  });
  expect(session).toMatchObject({ view: "chat", kind: "opencode", terminalId: null });

  const streamed = await untilChat(
    api,
    session.id,
    (view) => textOf(view).includes("Hello world") && view.state.turn === "settled",
    "the streamed turn",
  );
  expect(itemOf(streamed, "user-message")).toMatchObject({ text: "stream please" });
  expect(itemOf(streamed, "tool-call")).toMatchObject({
    name: "edit",
    status: "done",
    diff: { path: "src/app.ts" },
  });
  expect(await serveLaunches()).toHaveLength(1);
  const [serve] = await serveLaunches();
  expect(serve).toMatchObject({ agent: "opencode" });
  const serveArgv = serve!.argv;
  expect(serveArgv.slice(0, 5)).toEqual(["serve", "--hostname", "127.0.0.1", "--port", "0"]);

  // `prefix v` for a both-live driver opens the terminal beside the chat: a terminal launch with
  // the server's url and the session id, while the chat driver keeps running.
  const opened = await api.sessions.setView({ id: session.id, view: "terminal", size: SIZE });
  expect(opened).toMatchObject({ view: "terminal", terminalId: expect.any(String) });

  await expect
    .poll(
      async () => (await agents.launches()).filter((launch) => launch.agent === "opencode").length,
      {
        timeout: 15_000,
        message: "the TUI launching beside chat",
      },
    )
    .toBe(2);
  const tui = (await agents.launches()).find(
    (launch) => launch.agent === "opencode" && launch.argv[0] !== "serve",
  );
  const tuiClient = async () =>
    (await openCodeJournal()).find(
      (entry) => entry["action"] === "client" && entry["client"] === "tui",
    );
  await expect
    .poll(tuiClient, { timeout: 10_000, message: "the TUI announcing itself to the server" })
    .toBeDefined();
  const attach = await tuiClient();
  expect(tui!.argv).toEqual([
    "--server",
    expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/),
    "--session",
    session.agentSessionId,
  ]);
  expect(tui!.envSentinels["OPENCODE_SERVER_PASSWORD"]).toEqual(expect.any(String));
  // One server, two kinds of client: the driver's event stream and the TUI.
  expect(await serveLaunches()).toHaveLength(1);
  expect(attach).toBeDefined();
  const streams = (await openCodeJournal()).filter((entry) => entry["action"] === "event-stream");
  expect(streams.length).toBeGreaterThanOrEqual(1);
  expect(streams[0]).toMatchObject({ clients: expect.any(Number) });

  // The chat is still live while the terminal is the shown view: one prompt writer, the driver.
  await api.chat.send({ sessionId: session.id, text: "a steer", mode: "steer" });
  await expect
    .poll(
      async () => (await openCodeJournal()).filter((entry) => entry["action"] === "prompt").length,
      {
        timeout: 5000,
        message: "the steer reaching the server",
      },
    )
    .toBe(2);
  const prompts = (await openCodeJournal()).filter((entry) => entry["action"] === "prompt");
  expect(prompts.map((entry) => entry["delivery"])).toEqual(["queue", "steer"]);
  await untilChat(
    api,
    session.id,
    (view) => textOf(view).includes("echo: a steer") && view.state.turn === "settled",
    "the turn settling before the switch back",
  );

  // Returning to chat retires the TUI: chat was already attached to the same server, so only the
  // terminal leg goes, and the session keeps its row, its id and the conversation.
  const back = await api.sessions.setView({ id: session.id, view: "chat", size: SIZE });
  expect(back).toMatchObject({
    id: session.id,
    view: "chat",
    terminalId: null,
    agentSessionId: session.agentSessionId,
  });
  await expect
    .poll(() => processExists(tui!.pid), { timeout: 10_000, message: "the retired TUI" })
    .toBe(false);
  expect(await serveLaunches()).toHaveLength(1);
  expect((await agents.launches()).filter((launch) => launch.argv[0] !== "serve")).toHaveLength(1);
});

test("a prompt-free OpenCode terminal task continues in chat and returns on a new PTY", async () => {
  const { api, task, session } = await openCodeTerminalTask(null);
  expect(task).toMatchObject({ prompt: null, titleSource: "generated" });
  const client = await server.attach(session.terminalId!);
  await client.waitForScreen("fake opencode ready");
  const current = async () => sessionNow(api, session.id);
  await expect.poll(async () => (await current())?.status?.state, { timeout: 10_000 }).toBe("idle");

  client.type("prompt from the terminal\n");
  await client.waitForScreen("fake opencode accepted prompt from the terminal: 200");
  await expect.poll(async () => (await current())?.status?.state, { timeout: 10_000 }).toBe("idle");
  expect((await promptsOf()).map((entry) => entry["text"])).toEqual(["from the terminal"]);
  await expect
    .poll(
      async () => {
        const entries = await openCodeJournal();
        const prompt = entries.findIndex(
          (entry) => entry["action"] === "prompt" && entry["text"] === "from the terminal",
        );
        return prompt >= 0 && entries.slice(prompt + 1).some((entry) => entry["action"] === "idle");
      },
      { timeout: 10_000 },
    )
    .toBe(true);

  const handed = await api.sessions.setView({ id: session.id, view: "chat", size: SIZE });
  expect(handed).toMatchObject({
    id: session.id,
    view: "chat",
    state: "running",
    terminalId: null,
    agentSessionId: session.agentSessionId,
  });
  await client.waitForClose();
  // The attach rebuilds the terminal's history without resending the first message.
  expect((await promptsOf()).map((entry) => entry["text"])).toEqual(["from the terminal"]);
  const rebuilt = await untilChat(
    api,
    session.id,
    (view) =>
      view.items.some(
        (item) => item.kind === "user-message" && item.text === "from the terminal",
      ) && view.state.turn === "settled",
    "the terminal's transcript in chat",
  );
  expect(itemOf(rebuilt, "assistant-message")).toMatchObject({ text: "echo: from the terminal" });

  // While the session is in chat, an ordinary prompt is the chat's own.
  await api.chat.send({ sessionId: session.id, text: "follow-up from chat", mode: "prompt" });
  await untilChat(
    api,
    session.id,
    (view) => textOf(view).includes("echo: follow-up from chat") && view.state.turn === "settled",
    "the chat follow-up",
  );
  expect((await promptsOf()).map((entry) => entry["text"])).toEqual([
    "from the terminal",
    "follow-up from chat",
  ]);

  // Returning to the terminal starts a fresh client on the same server and conversation.
  const back = await api.sessions.setView({ id: session.id, view: "terminal", size: SIZE });
  expect(back).toMatchObject({
    id: session.id,
    view: "terminal",
    state: "running",
    agentSessionId: session.agentSessionId,
  });
  expect(back.terminalId).not.toBe(session.terminalId);
  const fresh = await server.attach(back.terminalId!);
  await fresh.waitForScreen("fake opencode ready");
  await expect.poll(async () => (await current())?.status?.state, { timeout: 10_000 }).toBe("idle");
  expect(
    (await agents.launches()).filter(
      (launch) => launch.agent === "opencode" && launch.argv[0] !== "serve",
    ),
  ).toHaveLength(2);
  // Each message was sent once: the handoff and the return replayed nothing.
  expect((await promptsOf()).map((entry) => entry["text"])).toHaveLength(2);
});

test("an OpenCode return to chat adopts the terminal's model and drops the stale choice", async () => {
  const { api, session } = await openCodeTerminalTask(null);
  const first = await server.attach(session.terminalId!);
  await first.waitForScreen("fake opencode ready");
  const current = async () => sessionNow(api, session.id);
  await expect.poll(async () => (await current())?.status?.state, { timeout: 10_000 }).toBe("idle");

  // Chat first, with a choice that predates the terminal.
  await api.sessions.setView({ id: session.id, view: "chat", size: SIZE });
  const stale = { provider: "other", id: "other-model" };
  await api.chat.setModel({ sessionId: session.id, model: stale });
  await untilChat(
    api,
    session.id,
    (view) => view.state.selection?.model.id === stale.id,
    "the pre-terminal choice",
  );

  // The terminal switches the native session's model while chat stays live.
  const terminal = await api.sessions.setView({ id: session.id, view: "terminal", size: SIZE });
  const tui = await server.attach(terminal.terminalId!);
  await tui.waitForScreen("fake opencode ready");
  tui.type("model stub/stub-model\n");
  await tui.waitForScreen("fake opencode accepted model stub/stub-model: 204");

  const back = await api.sessions.setView({ id: session.id, view: "chat", size: SIZE });
  expect(back).toMatchObject({ view: "chat", terminalId: null, state: "running" });
  const adopted = await untilChat(
    api,
    session.id,
    (view) => view.state.model?.id === "stub-model" && view.state.selection === null,
    "the terminal's native model",
  );
  expect(adopted.state.model).toMatchObject({ provider: "stub", id: "stub-model" });

  // An ordinary prompt inherits the native session: no write for its already-current model.
  const before = (await modelSwitches()).length;
  await api.chat.send({ sessionId: session.id, text: "after the native switch", mode: "prompt" });
  await untilChat(
    api,
    session.id,
    (view) =>
      view.items.some(
        (item) => item.kind === "user-message" && item.text === "after the native switch",
      ) && view.state.turn === "settled",
    "the inherited-model turn",
  );
  expect((await modelSwitches()).length).toBe(before);

  // A fresh explicit choice after the handoff works.
  const chosen = { provider: "other", id: "other-model" };
  await api.chat.setModel({ sessionId: session.id, model: chosen });
  await api.chat.send({
    sessionId: session.id,
    text: "explicit after the native switch",
    mode: "prompt",
  });
  await untilChat(
    api,
    session.id,
    (view) =>
      view.items.some(
        (item) => item.kind === "user-message" && item.text === "explicit after the native switch",
      ) && view.state.turn === "settled",
    "the explicit-model turn",
  );
  expect(
    (await modelSwitches()).some(
      (entry) => isRecord(entry["model"]) && entry["model"]["id"] === "other-model",
    ),
  ).toBe(true);
});

test("an unknown terminal model is not replaced by a stale chat choice on ordinary send", async () => {
  const { api, session } = await openCodeTerminalTask(null);
  const first = await server.attach(session.terminalId!);
  await first.waitForScreen("fake opencode ready");
  await expect
    .poll(async () => (await sessionNow(api, session.id))?.status?.state, { timeout: 10_000 })
    .toBe("idle");
  await api.sessions.setView({ id: session.id, view: "chat", size: SIZE });
  await api.chat.setModel({
    sessionId: session.id,
    model: { provider: "other", id: "other-model" },
  });
  const terminal = await api.sessions.setView({ id: session.id, view: "terminal", size: SIZE });
  const tui = await server.attach(terminal.terminalId!);
  await tui.waitForScreen("fake opencode ready");
  await untilTerminalChatBound(api, session.id);
  await fakeScenario("session-read-mode", "no-model");
  await fakeScenario("catalog-mode", "error");
  await api.sessions.setView({ id: session.id, view: "chat", size: SIZE });
  const unknown = await untilChat(
    api,
    session.id,
    (view) => view.state.model === null && view.state.selection === null,
    "the unknown native model",
  );
  expect(unknown.state.variant).toBeUndefined();
  await api.chat.send({ sessionId: session.id, text: "inherit unknown", mode: "prompt" });
  await untilChat(
    api,
    session.id,
    (view) =>
      view.items.some((item) => item.kind === "user-message" && item.text === "inherit unknown") &&
      view.state.turn === "settled",
    "the native prompt",
  );
  expect(await modelSwitches()).toEqual([]);
  expect((await promptsOf()).filter((entry) => entry["text"] === "inherit unknown")).toMatchObject([
    { sessionID: session.agentSessionId },
  ]);
}, 20_000);

test("a failed OpenCode chat attach leaves the terminal and its PTY unchanged", async () => {
  const { api, session } = await openCodeTerminalTask();
  const client = await server.attach(session.terminalId!);
  await client.waitForScreen("fake opencode ready");
  const current = async () => sessionNow(api, session.id);
  await expect.poll(async () => (await current())?.status?.state, { timeout: 10_000 }).toBe("idle");
  client.type("prompt keep\n");
  await client.waitForScreen("fake opencode accepted prompt keep: 200");
  await expect.poll(async () => (await current())?.status?.state, { timeout: 10_000 }).toBe("idle");
  // Corral's status can report idle a moment before the native active map releases the session;
  // the handoff asks the native server, so wait for the fake's own idle record too.
  await expect
    .poll(
      async () => {
        const entries = await openCodeJournal();
        const prompt = entries.findIndex(
          (entry) => entry["action"] === "prompt" && entry["text"] === "keep",
        );
        return prompt >= 0 && entries.slice(prompt + 1).some((entry) => entry["action"] === "idle");
      },
      { timeout: 10_000 },
    )
    .toBe(true);
  const tui = (await agents.launches()).find(
    (launch) => launch.agent === "opencode" && launch.argv[0] !== "serve",
  )!;

  await mkdir(agents.openCodeState, { recursive: true });
  const failing = join(agents.openCodeState, "message-read-fail");
  await writeFile(failing, "");
  await expect(
    api.sessions.setView({ id: session.id, view: "chat", size: SIZE }),
  ).rejects.toMatchObject({
    code: "LAUNCH_FAILED",
    data: { message: expect.stringContaining("could not be read") },
  });

  // Only the new chat leg was rolled back: the terminal, its PTY and its turn state stay.
  expect(await current()).toMatchObject({
    view: "terminal",
    state: "running",
    terminalId: session.terminalId,
    agentSessionId: session.agentSessionId,
  });
  expect(processExists(tui.pid)).toBe(true);
  await expect(api.chat.watch({ sessionId: session.id })).rejects.toMatchObject({
    code: "CHAT_UNAVAILABLE",
  });
  expect((await openCodeJournal()).some((entry) => entry["action"] === "interrupt")).toBe(false);
  expect((await promptsOf()).map((entry) => entry["text"])).toEqual(["keep"]);

  // The same switch succeeds once the native session can be read again.
  await rm(failing);
  const handed = await api.sessions.setView({ id: session.id, view: "chat", size: SIZE });
  expect(handed).toMatchObject({ view: "chat", terminalId: null });
  await client.waitForClose();
  expect((await promptsOf()).map((entry) => entry["text"])).toEqual(["keep"]);
});

test("an OpenCode terminal that reports work while chat attaches keeps its view and PTY", async () => {
  const { api, session } = await openCodeTerminalTask();
  const client = await server.attach(session.terminalId!);
  await client.waitForScreen("fake opencode ready");
  const current = async () => sessionNow(api, session.id);
  await expect.poll(async () => (await current())?.status?.state, { timeout: 10_000 }).toBe("idle");
  const tui = (await agents.launches()).find(
    (launch) => launch.agent === "opencode" && launch.argv[0] !== "serve",
  )!;

  await mkdir(agents.openCodeState, { recursive: true });
  const gate = join(agents.openCodeState, "message-read-gate");
  await writeFile(gate, "");
  const switching = api.sessions.setView({ id: session.id, view: "chat", size: SIZE });
  await expect
    .poll(
      async () =>
        (await openCodeJournal()).some(
          (entry) =>
            entry["action"] === "message-read-wait" &&
            entry["sessionID"] === session.agentSessionId,
        ),
      { timeout: 10_000, message: "the chat attach reading the terminal's history" },
    )
    .toBe(true);

  // The terminal starts work while chat is still attaching.
  client.type("prompt hold\n");
  await client.waitForScreen("fake opencode accepted prompt hold: 200");
  await expect
    .poll(async () => (await current())?.status?.state, { timeout: 10_000 })
    .toBe("working");
  await rm(gate);
  await expect(switching).rejects.toMatchObject({
    code: "BAD_REQUEST",
    data: { message: "Wait for the agent to finish in the terminal." },
  });

  // The refusal interrupted nothing: the terminal keeps its view, its PTY and its running turn.
  expect(await current()).toMatchObject({
    view: "terminal",
    state: "running",
    terminalId: session.terminalId,
  });
  expect(processExists(tui.pid)).toBe(true);
  expect((await openCodeJournal()).some((entry) => entry["action"] === "interrupt")).toBe(false);
  await expect(api.chat.watch({ sessionId: session.id })).rejects.toMatchObject({
    code: "CHAT_UNAVAILABLE",
  });

  // Once the terminal is idle again the same request hands off, closing only the old TUI.
  client.type("interrupt\n");
  await expect.poll(async () => (await current())?.status?.state, { timeout: 10_000 }).toBe("idle");
  const handed = await api.sessions.setView({ id: session.id, view: "chat", size: SIZE });
  expect(handed).toMatchObject({ view: "chat", terminalId: null });
  await client.waitForClose();
});

test("an OpenCode terminal that starts work during the handoff model read keeps its view and PTY", async () => {
  const { api, session } = await openCodeTerminalTask();
  const client = await server.attach(session.terminalId!);
  await client.waitForScreen("fake opencode ready");
  const current = async () => sessionNow(api, session.id);
  await expect.poll(async () => (await current())?.status?.state, { timeout: 10_000 }).toBe("idle");
  const tui = (await agents.launches()).find(
    (launch) => launch.agent === "opencode" && launch.argv[0] !== "serve",
  )!;

  await mkdir(agents.openCodeState, { recursive: true });
  const mode = join(agents.openCodeState, "session-read-mode");
  const gate = join(agents.openCodeState, "session-read-gate");
  await writeFile(mode, "hold-later");
  await writeFile(gate, "");
  const switching = api.sessions.setView({ id: session.id, view: "chat", size: SIZE });
  try {
    await expect
      .poll(
        async () =>
          (await openCodeJournal()).some(
            (entry) =>
              entry["action"] === "session-read-wait" &&
              entry["sessionID"] === session.agentSessionId &&
              entry["read"] === 2,
          ),
        { timeout: 10_000, message: "the handoff reading the terminal's model" },
      )
      .toBe(true);

    // The readiness check already passed before the model read; work now starts during it.
    client.type("prompt hold\n");
    await client.waitForScreen("fake opencode accepted prompt hold: 200");
    await expect
      .poll(async () => (await current())?.status?.state, { timeout: 10_000 })
      .toBe("working");
    await rm(gate);
    await expect(switching).rejects.toMatchObject({
      code: "BAD_REQUEST",
      data: { message: "Wait for the agent to finish in the terminal." },
    });

    // The refusal happened before retirement: the terminal, its PTY and its turn stay.
    expect(await current()).toMatchObject({
      view: "terminal",
      state: "running",
      terminalId: session.terminalId,
    });
    expect(processExists(tui.pid)).toBe(true);
    expect((await openCodeJournal()).some((entry) => entry["action"] === "interrupt")).toBe(false);
    await expect(api.chat.watch({ sessionId: session.id })).rejects.toMatchObject({
      code: "CHAT_UNAVAILABLE",
    });

    client.type("interrupt\n");
    await expect
      .poll(async () => (await current())?.status?.state, { timeout: 10_000 })
      .toBe("idle");
  } finally {
    await rm(gate, { force: true });
    await rm(mode, { force: true });
    await switching.catch(() => undefined);
  }
});

test("an OpenCode terminal that asks during the handoff model read keeps its view and PTY", async () => {
  const { api, session } = await openCodeTerminalTask();
  const client = await server.attach(session.terminalId!);
  await client.waitForScreen("fake opencode ready");
  const current = async () => sessionNow(api, session.id);
  await expect.poll(async () => (await current())?.status?.state, { timeout: 10_000 }).toBe("idle");
  const tui = (await agents.launches()).find(
    (launch) => launch.agent === "opencode" && launch.argv[0] !== "serve",
  )!;

  await mkdir(agents.openCodeState, { recursive: true });
  const mode = join(agents.openCodeState, "session-read-mode");
  const gate = join(agents.openCodeState, "session-read-gate");
  await writeFile(mode, "hold-later");
  await writeFile(gate, "");
  const switching = api.sessions.setView({ id: session.id, view: "chat", size: SIZE });
  try {
    await expect
      .poll(
        async () =>
          (await openCodeJournal()).some(
            (entry) =>
              entry["action"] === "session-read-wait" &&
              entry["sessionID"] === session.agentSessionId &&
              entry["read"] === 2,
          ),
        { timeout: 10_000, message: "the handoff reading the terminal's model" },
      )
      .toBe(true);

    client.type("prompt ask\n");
    await expect
      .poll(async () => (await current())?.status, { timeout: 10_000 })
      .toMatchObject({ state: "blocked", kind: "permission" });
    await rm(gate);
    await expect(switching).rejects.toMatchObject({
      code: "BAD_REQUEST",
      data: { message: "Answer the agent in the terminal first." },
    });

    expect(await current()).toMatchObject({
      view: "terminal",
      state: "running",
      terminalId: session.terminalId,
    });
    expect(processExists(tui.pid)).toBe(true);
    await expect(api.chat.watch({ sessionId: session.id })).rejects.toMatchObject({
      code: "CHAT_UNAVAILABLE",
    });
  } finally {
    await rm(gate, { force: true });
    await rm(mode, { force: true });
    await switching.catch(() => undefined);
  }
});

test("two OpenCode sessions share the run's server, and the last stop ends it", async () => {
  const first = await openCodeTask("stream first");
  const second = await openCodeTask("stream second", "main-worktree", first.projectId);
  expect(first.session.id).not.toBe(second.session.id);
  await untilChat(
    first.api,
    first.session.id,
    (view) => view.state.turn === "settled",
    "the first turn",
  );
  await untilChat(
    second.api,
    second.session.id,
    (view) => view.state.turn === "settled",
    "the second turn",
  );
  expect(await serveLaunches()).toHaveLength(1);
  const creations = (await openCodeJournal()).filter(
    (entry) => entry["action"] === "session-create",
  );
  expect(creations.map((entry) => String(entry["sessionID"])).toSorted()).toEqual(
    [first.session.agentSessionId, second.session.agentSessionId]
      .map((id) => String(id))
      .toSorted(),
  );

  await first.api.sessions.stop({ id: first.session.id });
  expect((await openCodeJournal()).some((entry) => entry["action"] === "exit")).toBe(false);
  await second.api.sessions.stop({ id: second.session.id });
  await expect
    .poll(async () => (await openCodeJournal()).some((entry) => entry["action"] === "exit"), {
      timeout: 10_000,
      message: "the server stopping with its last session",
    })
    .toBe(true);
});

test("a killed server is a typed refusal with the reason, and a restart recreates the session under Corral's id", async () => {
  const { api, session } = await openCodeTask();
  await untilChat(
    api,
    session.id,
    (view) => textOf(view).includes("Hello world") && view.state.turn === "settled",
    "the first turn",
  );
  const pid = (await openCodeJournal()).find((entry) => entry["action"] === "listen")?.["pid"];
  expect(typeof pid).toBe("number");
  if (typeof pid !== "number") throw new Error("the fake server did not journal its pid");
  process.kill(pid, "SIGKILL");

  await expect
    .poll(async () => (await sessionsOf(api)).find((each) => each.id === session.id)?.state, {
      timeout: 10_000,
      message: "the session settling after the server died",
    })
    .toBe("stopped");
  const settled = (await sessionsOf(api)).find((each) => each.id === session.id)!;
  expect(settled.launchError).toEqual(expect.stringContaining("opencode server"));
  await expect(
    api.chat.send({ sessionId: session.id, text: "hi", mode: "prompt" }),
  ).rejects.toMatchObject({ code: "CHAT_UNAVAILABLE", data: { reason: "exited" } });

  const restarted = await api.sessions.restart({ id: session.id, size: SIZE });
  expect(restarted).toMatchObject({
    id: session.id,
    state: "running",
    agentSessionId: session.agentSessionId,
    view: "chat",
  });
  const rebuilt = await untilChat(
    api,
    session.id,
    (view) => textOf(view).includes("Hello world"),
    "the transcript rebuilt on the new server",
  );
  expect(itemOf(rebuilt, "user-message")).toMatchObject({ text: "stream please" });
  // A new server process, the same Corral session id: the launch asked for it by name.
  expect(await serveLaunches()).toHaveLength(2);
  const creations = (await openCodeJournal()).filter(
    (entry) => entry["action"] === "session-create",
  );
  expect(creations.every((entry) => entry["sessionID"] === session.agentSessionId)).toBe(true);
});

async function sessionNow(api: Api, id: string) {
  return (await sessionsOf(api)).find((session) => session.id === id);
}

async function promptsOf(): Promise<Record<string, unknown>[]> {
  return (await openCodeJournal()).filter((entry) => entry["action"] === "prompt");
}

test("stopping and restarting a chat session at once keeps it running and never repeats the prompt", async () => {
  const { api, session } = await openCodeTask("stream please");
  await untilChat(
    api,
    session.id,
    (view) => textOf(view).includes("Hello world") && view.state.turn === "settled",
    "the first turn",
  );
  expect(await promptsOf()).toHaveLength(1);

  // Same tick: the restart asks for the server while the stop is still shutting it down.
  await api.sessions.stop({ id: session.id });
  const restarted = await api.sessions.restart({ id: session.id, size: SIZE });

  expect(restarted).toMatchObject({ id: session.id, state: "running" });
  expect(restarted.launchError).toBeNull();
  await untilChat(
    api,
    session.id,
    (view) => textOf(view).includes("Hello world") && view.state.turn === "settled",
    "the transcript rebuilt after the restart",
  );
  expect(await promptsOf()).toHaveLength(1);
  expect(await serveLaunches()).toHaveLength(2);
});

test("a chat view opened after the terminal never repeats the prompt of a session that has history", async () => {
  const { api, session } = await openCodeTask("stream please");
  await untilChat(
    api,
    session.id,
    (view) => textOf(view).includes("Hello world") && view.state.turn === "settled",
    "the first turn",
  );
  expect(await promptsOf()).toHaveLength(1);

  await api.sessions.stop({ id: session.id });
  await api.sessions.setView({ id: session.id, view: "terminal", size: SIZE });
  const terminal = await api.sessions.restart({ id: session.id, size: SIZE });
  expect(terminal).toMatchObject({ view: "terminal", terminalId: expect.any(String) });
  await expect.poll(async () => (await sessionNow(api, session.id))?.status?.state).toBe("idle");
  await untilTerminalChatBound(api, session.id);

  const chat = await api.sessions.setView({ id: session.id, view: "chat", size: SIZE });
  expect(chat).toMatchObject({ view: "chat", terminalId: null });
  await untilChat(
    api,
    session.id,
    (view) => textOf(view).includes("Hello world"),
    "the transcript in the chat view",
  );
  expect(await promptsOf()).toHaveLength(1);
});

test("OpenCode keeps a blocked turn and its request when switching back to chat is refused", async () => {
  const { api, session } = await openCodeTask("ask");
  await untilChat(
    api,
    session.id,
    (view) => itemOf(view, "user-request")?.status === "pending",
    "the permission request",
  );
  await expect
    .poll(async () => (await sessionNow(api, session.id))?.status?.state, { timeout: 10_000 })
    .toBe("blocked");

  const opened = await api.sessions.setView({ id: session.id, view: "terminal", size: SIZE });
  expect(opened).toMatchObject({ view: "terminal", terminalId: expect.any(String) });
  await expect
    .poll(async () => (await sessionNow(api, session.id))?.status?.state, { timeout: 10_000 })
    .toBe("blocked");
  const chat = { id: session.id, view: "chat", size: SIZE } as const;
  await expect(api.sessions.setView(chat)).rejects.toMatchObject({
    code: "BAD_REQUEST",
    data: { message: "Answer the agent in the terminal first." },
  });
  expect(await sessionNow(api, session.id)).toMatchObject({
    view: "terminal",
    terminalId: opened.terminalId,
    state: "running",
  });
  expect(
    (await openCodeJournal()).some(
      (entry) => entry["action"] === "interrupt" || entry["action"] === "permission-reply",
    ),
  ).toBe(false);

  const pending = await untilChat(
    api,
    session.id,
    (view) => itemOf(view, "user-request")?.status === "pending",
    "the request still pending",
  );
  await api.chat.respond({
    sessionId: session.id,
    requestId: itemOf(pending, "user-request")!.id,
    value: "once",
  });
  await untilChat(api, session.id, (view) => view.state.turn === "settled", "the settled turn");
  await expect
    .poll(async () => (await sessionNow(api, session.id))?.status?.state, { timeout: 10_000 })
    .toBe("idle");
  await untilTerminalChatBound(api, session.id);
  // The successful handoff retires the terminal it waited on; chat keeps the session.
  expect(await api.sessions.setView(chat)).toMatchObject({
    view: "chat",
    terminalId: null,
    state: "running",
    agentSessionId: session.agentSessionId,
  });
});

test("a terminal-first OpenCode session blocks its first chat switch on native work and requests", async () => {
  const { api, task } = await addTask(server, "Terminal first");
  const start = () => api.sessions.start({ taskId: task.id, kind: "opencode", size: SIZE });
  const terminal = await start();
  const sibling = await start();
  const client = await server.attach(terminal.terminalId!);
  const current = () => sessionNow(api, terminal.id);
  const openChat = () => api.sessions.setView({ id: terminal.id, view: "chat", size: SIZE });
  const waitStatus = async (expected: { state: string; kind?: string }) => {
    await expect
      .poll(async () => (await current())?.status, { timeout: 10_000 })
      .toMatchObject(expected);
  };
  await waitStatus({ state: "idle" });
  await client.waitForScreen("fake opencode ready");

  client.type("disconnect-events\n");
  await expect.poll(async () => (await current())?.terminalActivityUnconfirmed).toBe(true);
  await expect(openChat()).rejects.toMatchObject({
    code: "BAD_REQUEST",
    data: { message: "Could not confirm that the terminal agent is idle." },
  });
  client.type("prompt hold\n");
  await client.waitForScreen("fake opencode accepted prompt hold: 200");
  client.type("reconnect-events\n");
  // The execution-start event was missed; the reconnect snapshot must still see the turn.
  await waitStatus({ state: "working" });
  await expect(openChat()).rejects.toMatchObject({
    code: "BAD_REQUEST",
    data: { message: "Wait for the agent to finish in the terminal." },
  });
  expect((await sessionNow(api, sibling.id))?.status?.state).toBe("idle");

  client.type("interrupt\n");
  await waitStatus({ state: "idle" });
  client.type("prompt ask\n");
  await waitStatus({ state: "blocked", kind: "permission" });
  await expect(openChat()).rejects.toMatchObject({
    code: "BAD_REQUEST",
    data: { message: "Answer the agent in the terminal first." },
  });
  expect(await current()).toMatchObject({
    view: "terminal",
    terminalId: terminal.terminalId,
    agentSessionId: terminal.agentSessionId,
  });
  expect((await openCodeJournal()).filter((row) => row["action"] === "permission-reply")).toEqual(
    [],
  );

  client.type("allow\n");
  await waitStatus({ state: "idle" });
  expect(await openChat()).toMatchObject({
    view: "chat",
    agentSessionId: terminal.agentSessionId,
  });
}, 25_000);
