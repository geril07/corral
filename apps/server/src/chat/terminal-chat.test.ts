import { createChatStore, type ChatStore } from "@corral/client/chat-store";
import type { ConnectionState } from "@corral/client/connection-state";
import { describeError, terminalChatRefusal } from "@corral/client/rpc-errors";
import { Store } from "@corral/client/store";
import type { ChatItem } from "@corral/protocol/chat";
import { Task, type Session } from "@corral/protocol/rpc";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { z } from "zod";
import { useFakeAgents } from "../../test/fake-agents.ts";
import { addTask } from "../../test/project-fixture.ts";
import { useServer } from "../../test/server-fixture.ts";
import { tuiLaunchesOf, sessionsOf } from "../../test/session-helpers.ts";

const server = useServer({
  chat: { readyTimeoutMs: 4000, dialogTimeoutMs: 600, exitGraceMs: 400 },
});
vi.setConfig({ testTimeout: 45_000 });
const agents = useFakeAgents();
const SIZE = { cols: 80, rows: 24 };
type Api = Awaited<ReturnType<typeof server.rpc>>;

/** A connected state, so the client store follows the stream the test gives it. */
function connected(): Store<ConnectionState> {
  return new Store<ConnectionState>({ status: "connected" });
}

function terminalChat(api: Api, sessionId: string): ChatStore {
  return createChatStore(
    { state: connected(), watch: (input) => api.terminalChat.watch(input) },
    sessionId,
  );
}

async function taskOf(api: Api, taskId: string): Promise<Task | undefined> {
  const updates = await api.tasks.watch();
  const first = await updates.next();
  await updates.return?.();
  return z
    .array(Task)
    .parse(first.value)
    .find((task) => task.id === taskId);
}

function items(store: ChatStore): readonly ChatItem[] {
  return store.getSnapshot().items;
}

function texts(store: ChatStore, kind: "user-message" | "assistant-message"): string[] {
  return items(store).flatMap((item) => (item.kind === kind ? [item.text] : []));
}

async function untilStore(
  store: ChatStore,
  predicate: () => boolean,
  description: string,
): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${description}`);
    // oxlint-disable-next-line no-await-in-loop -- the store is the observable signal
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** The user-facing sentence of a refused RPC, the same one ChatView shows. */
async function refusalText(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return describeError(error);
  }
  throw new Error("the call was expected to be refused");
}

async function refusalOf(
  promise: Promise<unknown>,
): Promise<{ message: string; uncertain: boolean } | undefined> {
  try {
    await promise;
  } catch (error) {
    return terminalChatRefusal(error);
  }
  throw new Error("the call was expected to be refused");
}

async function openCodeSession(): Promise<{ api: Api; taskId: string; session: Session }> {
  const { api, task } = await addTask(server, "terminal-chat");
  const session = await api.sessions.start({
    taskId: task.id,
    kind: "opencode",
    size: SIZE,
  });
  expect(session.terminalId).not.toBeNull();
  return { api, taskId: task.id, session };
}

/** Waits for a store that starts unknown to receive the identified conversation's snapshot. */
async function identified(store: ChatStore): Promise<void> {
  await untilStore(
    store,
    () => store.getSnapshot().loaded && store.getSnapshot().state.terminalBinding != null,
    "the terminal's conversation to be identified",
  );
}

/** The fake TUI paints its composer on startup; a send is allowed only once it is there. */
async function screenReady(terminalId: string): Promise<void> {
  const terminal = await server.attach(terminalId);
  try {
    await terminal.waitForScreen("ctrl+p commands");
  } finally {
    terminal.close();
  }
}

function bindingOf(store: ChatStore): string {
  return store.getSnapshot().state.terminalBinding ?? "unconfirmed";
}

async function sendTerminal(
  api: Api,
  store: ChatStore,
  sessionId: string,
  text: string,
): Promise<void> {
  await api.terminalChat.send({ sessionId, text, binding: bindingOf(store) });
}

async function fakeServer(): Promise<{ url: string; password: string }> {
  const text = await readFile(agents.openCodeLog, "utf8");
  const listen = text
    .split("\n")
    .filter((line) => line !== "")
    .map((line): Record<string, unknown> => JSON.parse(line))
    .find((entry) => entry["action"] === "listen");
  expect(listen).toBeDefined();
  const url = listen?.["url"];
  const password = listen?.["password"];
  if (typeof url !== "string" || typeof password !== "string")
    throw new Error("the fake server did not journal its address");
  return { url, password };
}

function auth(serverAddress: { password: string }): Record<string, string> {
  return {
    authorization: `Basic ${Buffer.from(`opencode:${serverAddress.password}`).toString("base64")}`,
    "content-type": "application/json",
  };
}

async function createNativeSession(
  serverAddress: { url: string; password: string },
  id: string,
): Promise<void> {
  const response = await fetch(`${serverAddress.url}/api/session`, {
    method: "POST",
    headers: auth(serverAddress),
    body: JSON.stringify({ id, location: { directory: process.cwd() } }),
  });
  expect(response.ok).toBe(true);
  await response.body?.cancel();
}

async function setNativeModel(
  serverAddress: { url: string; password: string },
  sessionId: string,
  model: { id: string; providerID: string; variant?: string },
): Promise<void> {
  const response = await fetch(
    `${serverAddress.url}/api/session/${encodeURIComponent(sessionId)}/model`,
    { method: "POST", headers: auth(serverAddress), body: JSON.stringify({ model }) },
  );
  expect(response.status).toBe(204);
  await response.body?.cancel();
}

async function seedNativeMessages(
  serverAddress: { url: string; password: string },
  sessionId: string,
  values: readonly string[],
): Promise<void> {
  const messages = values.map((text, index) => ({
    id: `msg_rebind${String(index).padStart(4, "0")}`,
    type: "user",
    text,
    time: { created: index },
  }));
  const response = await fetch(
    `${serverAddress.url}/api/session/${encodeURIComponent(sessionId)}/fake-seed-messages`,
    {
      method: "POST",
      headers: { ...auth(serverAddress), "x-fake-client": "tui" },
      body: JSON.stringify({ messages }),
    },
  );
  expect(response.status).toBe(204);
  await response.body?.cancel();
}

async function seedNativeRecords(
  serverAddress: { url: string; password: string },
  sessionId: string,
  messages: readonly unknown[],
): Promise<void> {
  const response = await fetch(
    `${serverAddress.url}/api/session/${encodeURIComponent(sessionId)}/fake-seed-messages`,
    {
      method: "POST",
      headers: { ...auth(serverAddress), "x-fake-client": "tui" },
      body: JSON.stringify({ messages }),
    },
  );
  expect(response.status).toBe(204);
  await response.body?.cancel();
}

async function journal(action: string): Promise<Record<string, unknown>[]> {
  const text = await readFile(agents.openCodeLog, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line): Record<string, unknown> => JSON.parse(line))
    .filter((entry) => entry["action"] === action);
}

async function untilJournal(action: string, description: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- each read observes the latest journal
    if ((await journal(action)).length > 0) return;
    // oxlint-disable-next-line no-await-in-loop -- the journal is the observable barrier
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${description}`);
}

async function promptTexts(): Promise<string[]> {
  const text = await readFile(agents.openCodeLog, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line): Record<string, unknown> => JSON.parse(line))
    .filter((entry) => entry["action"] === "prompt")
    .map((entry) => String(entry["text"]));
}

/** Every bracketed paste the fake TUI received, in arrival order, exactly as it arrived. */
async function pastes(): Promise<string[]> {
  const text = await readFile(agents.pasteLog, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line): Record<string, unknown> => JSON.parse(line))
    .filter((entry) => entry["action"] === "paste")
    .map((entry) => String(entry["text"]));
}

test("the fake server enforces the native cursor-and-order contract", async () => {
  const { session } = await openCodeSession();
  const native = await fakeServer();
  const id = session.agentSessionId!;
  await createNativeSession(native, id);
  const response = await fetch(
    `${native.url}/api/session/${encodeURIComponent(id)}/message?limit=1&order=asc&cursor=not-a-cursor`,
    { headers: auth(native) },
  );
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    _tag: "InvalidCursorError",
    message: "Cursor cannot be combined with order",
  });
});

test("a chat send reaches the same TUI process and its answer, and the TUI continues the same conversation", async () => {
  const { api, session } = await openCodeSession();
  const store = terminalChat(api, session.id);
  try {
    await identified(store);
    const before = await tuiLaunchesOf(agents, "opencode", 1);
    await sendTerminal(api, store, session.id, "hello from chat");
    await untilStore(
      store,
      () =>
        texts(store, "assistant-message").some((text) => text === "echo: hello from chat") &&
        store.getSnapshot().state.turn === "settled",
      "the settled answer through the running TUI",
    );
    expect(texts(store, "user-message")).toContain("hello from chat");
    // One TUI submission, not a hidden retry: the PTY write has no delivery acknowledgement.
    expect((await promptTexts()).filter((text) => text === "hello from chat")).toHaveLength(1);
    const sent = (await readFile(agents.openCodeLog, "utf8"))
      .split("\n")
      .filter((line) => line !== "")
      .map((line): Record<string, unknown> => JSON.parse(line))
      .find((entry) => entry["action"] === "prompt" && entry["text"] === "hello from chat");
    expect(sent?.["sessionID"]).toBe(session.agentSessionId);

    const terminal = await server.attach(session.terminalId!);
    terminal.type("typed in the tui\n");
    await untilStore(
      store,
      () => texts(store, "assistant-message").some((text) => text === "echo: typed in the tui"),
      "the terminal's own turn in the chat transcript",
    );
    terminal.close();

    const after = await tuiLaunchesOf(agents, "opencode", 1);
    expect(after[0]!.pid).toBe(before[0]!.pid);
    const current = await sessionsOf(api);
    expect(current.find((candidate) => candidate.id === session.id)?.terminalId).toBe(
      session.terminalId,
    );
  } finally {
    store.close();
  }
});

test("a terminal composer send ends a snooze", async () => {
  const { api, taskId, session } = await openCodeSession();
  const store = terminalChat(api, session.id);
  try {
    await identified(store);
    await api.tasks.snooze({ id: taskId, snoozedUntil: Date.now() + 60_000 });
    expect((await taskOf(api, taskId))?.snoozedUntil).not.toBeNull();

    await sendTerminal(api, store, session.id, "wake up");
    await untilStore(
      store,
      () => texts(store, "assistant-message").some((text) => text === "echo: wake up"),
      "the answer through the running TUI",
    );

    expect((await taskOf(api, taskId))?.snoozedUntil).toBeNull();
  } finally {
    store.close();
  }
});

test("two terminals in one directory keep two identities and two conversations", async () => {
  const { api, session: a } = await openCodeSession();
  const tasksWatch = await api.tasks.watch();
  const firstTasks = await tasksWatch.next();
  await tasksWatch.return?.();
  const projectId =
    !firstTasks.done && firstTasks.value[0] !== undefined ? firstTasks.value[0].projectId : null;
  const secondTask = await api.tasks.create({
    projectId,
    title: "Second terminal",
    workspace: { type: "main-worktree" },
  });
  const b = await api.sessions.start({ taskId: secondTask.id, kind: "opencode", size: SIZE });
  const storeA = terminalChat(api, a.id);
  const storeB = terminalChat(api, b.id);
  try {
    await identified(storeA);
    await identified(storeB);
    await screenReady(a.terminalId!);
    await screenReady(b.terminalId!);
    await sendTerminal(api, storeA, a.id, "alpha");
    await sendTerminal(api, storeB, b.id, "beta");
    await untilStore(
      storeA,
      () => texts(storeA, "assistant-message").includes("echo: alpha"),
      "A's answer",
    );
    await untilStore(
      storeB,
      () => texts(storeB, "assistant-message").includes("echo: beta"),
      "B's answer",
    );
    expect(texts(storeA, "user-message")).toEqual(["alpha"]);
    expect(texts(storeB, "user-message")).toEqual(["beta"]);
    expect(texts(storeA, "assistant-message")).not.toContain("echo: beta");
  } finally {
    storeA.close();
    storeB.close();
  }
});

test("no route signal, a stale heartbeat and /new refuse rather than guess, and resume rebinds", async () => {
  const { api, session } = await openCodeSession();
  const store = terminalChat(api, session.id);
  const terminal = await server.attach(session.terminalId!);
  try {
    await identified(store);
    await sendTerminal(api, store, session.id, "before new");
    await untilStore(
      store,
      () => texts(store, "assistant-message").includes("echo: before new"),
      "the first conversation's answer",
    );
    const oldBinding = bindingOf(store);

    terminal.type("new\n");
    await untilStore(
      store,
      () =>
        items(store).some(
          (item) => item.kind === "notice" && item.id === "terminal-chat:unavailable",
        ),
      "the /new route to become unknown",
    );
    expect(texts(store, "user-message")).toEqual([]);
    expect(await refusalText(sendTerminal(api, store, session.id, "must not send"))).toMatch(
      /not showing a conversation|conversation is not confirmed|not confirmed/,
    );
    expect(await promptTexts()).not.toContain("must not send");

    const native = await fakeServer();
    const rebound = "ses_rebound00000000000000000";
    await createNativeSession(native, rebound);
    await seedNativeMessages(native, rebound, ["from the resumed conversation"]);
    terminal.type(`resume ${rebound}\n`);
    await untilStore(
      store,
      () => texts(store, "user-message").includes("from the resumed conversation"),
      "the resumed conversation's transcript",
    );
    expect(texts(store, "user-message")).not.toContain("before new");
    expect(
      await refusalText(
        api.terminalChat.send({ sessionId: session.id, text: "old target", binding: oldBinding }),
      ),
    ).toMatch(/no longer shows/);
    expect(await promptTexts()).not.toContain("old target");

    terminal.type("stop-identity\n");
    await new Promise((resolve) => setTimeout(resolve, 2700));
    await untilStore(
      store,
      () =>
        items(store).some(
          (item) => item.kind === "notice" && item.id === "terminal-chat:unavailable",
        ),
      "the missing heartbeat to become unknown",
    );
    expect(await refusalText(sendTerminal(api, store, session.id, "after stale"))).toMatch(
      /not confirmed|no longer confirmed|not showing a conversation|not running/,
    );
    expect(await promptTexts()).not.toContain("after stale");
  } finally {
    terminal.close();
    store.close();
  }
});

test("a TUI draft, a dialog and exit-like chat text are refused without touching the terminal", async () => {
  const { api, session } = await openCodeSession();
  const store = terminalChat(api, session.id);
  const terminal = await server.attach(session.terminalId!);
  try {
    await identified(store);
    terminal.type("draft keep this draft\n");
    await terminal.waitForScreen("keep this draft");
    expect(await refusalText(sendTerminal(api, store, session.id, "chat message"))).toMatch(
      /unsent input/,
    );
    expect(await promptTexts()).not.toContain("chat message");
    expect(terminal.screen.join("\n")).toContain("keep this draft");

    terminal.type("dialog\n");
    await terminal.waitForScreen("Search sessions");
    expect(
      await refusalText(sendTerminal(api, store, session.id, "while a dialog is open")),
    ).toMatch(/not a recognized OpenCode prompt/);
    expect(await promptTexts()).not.toContain("while a dialog is open");
    expect(terminal.screen.join("\n")).toContain("Search sessions");

    terminal.type("draft \n");
    await terminal.waitForScreen("Build · fake");
    for (const literal of ["exit", "quit", ":q", "/new"]) {
      // oxlint-disable-next-line no-await-in-loop -- one refusal per literal is the assertion
      const refusal = await refusalText(sendTerminal(api, store, session.id, literal));
      expect(refusal).toMatch(/use the terminal|not sent from chat/);
    }
    expect(await promptTexts()).not.toContain("exit");

    // The TUI process ends while the chat view is open: the projection is invalidated and a send
    // is refused instead of being written to a dead PTY.
    terminal.type("exit\n");
    await untilStore(
      store,
      () =>
        items(store).some(
          (item) => item.kind === "notice" && item.id === "terminal-chat:unavailable",
        ),
      "the exited terminal",
    );
    expect(await refusalText(sendTerminal(api, store, session.id, "after exit"))).toMatch(
      /terminal is not running|no longer running/,
    );
  } finally {
    terminal.close();
    store.close();
  }
});

test("a draft with the cursor at its start or middle is untouched by a chat send", async () => {
  const { api, session } = await openCodeSession();
  const store = terminalChat(api, session.id);
  const terminal = await server.attach(session.terminalId!);
  try {
    await identified(store);
    for (const [cursor, draft] of [
      [0, "native start draft"],
      [7, "native middle draft"],
    ] as const) {
      terminal.type(`draft-at ${cursor} ${draft}\n`);
      // The PTY echoes the typed command before the fake TUI applies it, and that echo already
      // carries the draft. Waiting only for the draft would capture the intermediate screen.
      // oxlint-disable-next-line no-await-in-loop -- each screen is observed before its send
      await terminal.waitFor(
        () =>
          terminal.screen.some((line) => line.includes(draft)) &&
          !terminal.screen.join("\n").includes("draft-at"),
        `the positioned ${draft} composer`,
      );
      const before = terminal.screen.join("\n");
      // oxlint-disable-next-line no-await-in-loop -- each refusal must precede native submission
      const refusal = await refusalOf(sendTerminal(api, store, session.id, "chat must not type"));
      expect(refusal).toMatchObject({ uncertain: false });
      expect(refusal?.message).toMatch(/unsent input/);
      expect(terminal.screen.join("\n")).toBe(before);
      terminal.type("\n");
      // oxlint-disable-next-line no-await-in-loop -- the native prompt is the preservation barrier
      await untilStore(
        store,
        () => texts(store, "user-message").includes(draft),
        "the intact native draft",
      );
    }
    expect(await promptTexts()).toEqual(["native start draft", "native middle draft"]);
  } finally {
    terminal.close();
    store.close();
  }
});

test("an unverifiable typed screen is refused as uncertain, with no Enter and no retry", async () => {
  const { api, session } = await openCodeSession();
  const store = terminalChat(api, session.id);
  const terminal = await server.attach(session.terminalId!);
  try {
    await identified(store);
    terminal.type("noecho\n");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const refusal = await refusalOf(sendTerminal(api, store, session.id, "uncertain message"));
    expect(refusal?.message).toMatch(/did not press Enter/);
    expect(refusal?.uncertain).toBe(true);
    expect(await promptTexts()).not.toContain("uncertain message");
  } finally {
    terminal.close();
    store.close();
  }
});

test("a native event-stream disconnect rehydrates without duplicating the chat or blocking a later send", async () => {
  const { api, session } = await openCodeSession();
  const store = terminalChat(api, session.id);
  try {
    await identified(store);
    await sendTerminal(api, store, session.id, "before the disconnect");
    await untilStore(
      store,
      () => texts(store, "assistant-message").includes("echo: before the disconnect"),
      "the first answer",
    );

    const native = await fakeServer();
    const path = `${native.url}/api/session/${encodeURIComponent(session.agentSessionId!)}`;
    const request = (action: string) =>
      fetch(`${path}/${action}`, {
        method: "POST",
        headers: { ...auth(native), "x-fake-client": "tui" },
      });
    await (await request("fake-disconnect-events")).body?.cancel();
    await untilStore(
      store,
      () => store.getSnapshot().state.transcriptStale === true,
      "the transcript to be marked stale",
    );
    await (await request("fake-reconnect-events")).body?.cancel();
    await untilStore(
      store,
      () => store.getSnapshot().state.transcriptStale === false,
      "the rebuilt transcript to be live again",
    );

    await untilStore(
      store,
      () =>
        texts(store, "user-message").filter((text) => text === "before the disconnect").length ===
        1,
      "one rebuilt user message after the reattach",
    );
    await sendTerminal(api, store, session.id, "after the disconnect");
    await untilStore(
      store,
      () => texts(store, "assistant-message").includes("echo: after the disconnect"),
      "the answer after the reattach",
    );
    expect(texts(store, "user-message")).toEqual(["before the disconnect", "after the disconnect"]);
  } finally {
    store.close();
  }
});

test("control characters are refused before a byte reaches the PTY", async () => {
  const { api, session } = await openCodeSession();
  const store = terminalChat(api, session.id);
  const terminal = await server.attach(session.terminalId!);
  try {
    await identified(store);
    await terminal.waitForScreen("ctrl+p commands");
    const screen = terminal.screen.join("\n");
    const prompts = await promptTexts();
    const refusal = await refusalText(sendTerminal(api, store, session.id, "a\u0003b"));
    expect(refusal).toMatch(/control characters/);
    expect(await promptTexts()).toEqual(prompts);
    expect(terminal.screen.join("\n")).toBe(screen);
    const current = await sessionsOf(api);
    expect(current.find((candidate) => candidate.id === session.id)?.state).toBe("running");
  } finally {
    terminal.close();
    store.close();
  }
});

test("a failed history page leaves the terminal chat with a fallback, not a partial transcript", async () => {
  const { api, session } = await openCodeSession();
  const first = terminalChat(api, session.id);
  try {
    await identified(first);
  } finally {
    first.close();
  }
  const native = await fakeServer();
  await seedNativeMessages(
    native,
    session.agentSessionId!,
    Array.from({ length: 201 }, (_, index) => `history ${index}`),
  );
  await mkdir(agents.openCodeState, { recursive: true });
  await writeFile(join(agents.openCodeState, "message-page-fail"), "");
  const store = terminalChat(api, session.id);
  try {
    await untilStore(
      store,
      () =>
        store.getSnapshot().loaded &&
        items(store).some(
          (item) => item.kind === "notice" && item.text.includes("could not be read"),
        ),
      "the failed-page fallback",
    );
    expect(texts(store, "user-message")).toEqual([]);
    expect(store.getSnapshot().state.terminalBinding ?? null).toBeNull();
  } finally {
    store.close();
  }
});

test("a pending terminal request disables sending and the reader surfaces it after a reattach", async () => {
  const { api, taskId, session } = await openCodeSession();
  const store = terminalChat(api, session.id);
  const terminal = await server.attach(session.terminalId!);
  try {
    await identified(store);
    // Snoozing before the request checks that answering it ends the snooze, not only that the
    // permission wakes the task.
    await api.tasks.snooze({ id: taskId, snoozedUntil: Date.now() + 60_000 });
    terminal.type("prompt ask\n");
    await terminal.waitForScreen("fake opencode accepted prompt ask: 200");
    // The fake's command echo may leave the screen outside the composer; redraw an empty one so
    // the pending-request check, not the screen recogniser, is the refusal under test.
    terminal.type("draft \n");
    await terminal.waitForScreen("Build · fake");
    await untilStore(
      store,
      () => store.getSnapshot().state.externalInputRequired === true,
      "the pending permission",
    );
    expect(items(store).some((item) => item.kind === "user-request")).toBe(false);

    store.close();
    const reopened = terminalChat(api, session.id);
    try {
      await identified(reopened);
      expect(reopened.getSnapshot().state.externalInputRequired).toBe(true);
      expect(await refusalText(sendTerminal(api, reopened, session.id, "while blocked"))).toMatch(
        /waiting for input/,
      );
      expect(await promptTexts()).not.toContain("while blocked");

      terminal.type("allow\n");
      await untilStore(
        reopened,
        () => reopened.getSnapshot().state.externalInputRequired === false,
        "the answered permission",
      );
      expect((await taskOf(api, taskId))?.snoozedUntil).toBeNull();
    } finally {
      reopened.close();
    }
  } finally {
    terminal.close();
    store.close();
  }
});

test("an old historical turn's model is not published as the live selection", async () => {
  const { api, session } = await openCodeSession();
  const first = terminalChat(api, session.id);
  try {
    await identified(first);
  } finally {
    first.close();
  }
  const native = await fakeServer();
  await seedNativeRecords(native, session.agentSessionId!, [
    { id: "msg_histuser0000000000000000", type: "user", text: "old prompt", time: { created: 1 } },
    {
      id: "msg_histassistant00000000000",
      type: "assistant",
      model: { id: "model-a", providerID: "provider-a", variant: "high" },
      content: [{ type: "text", text: "old answer" }],
      tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 2 },
    },
  ]);
  await setNativeModel(native, session.agentSessionId!, {
    id: "model-b",
    providerID: "provider-b",
    variant: "max",
  });
  const store = terminalChat(api, session.id);
  try {
    await identified(store);
    expect(store.getSnapshot().state.model).toMatchObject({ id: "model-b" });
    expect(store.getSnapshot().state.variant).toBe("max");
    expect(texts(store, "assistant-message")).toContain("old answer");
  } finally {
    store.close();
  }
});

test("a route report using a replaced launch token is rejected", async () => {
  const { api, session } = await openCodeSession();
  await tuiLaunchesOf(agents, "opencode", 1);
  const oldStore = terminalChat(api, session.id);
  await identified(oldStore);
  const oldBinding = bindingOf(oldStore);
  oldStore.close();
  const first = (await agents.launches()).find(
    (launch) =>
      launch.agent === "opencode" &&
      launch.env.CORRAL_SESSION_ID === session.id &&
      launch.argv[0] !== "serve",
  );
  expect(first?.env.CORRAL_TUI_IDENTITY_URL).toBeDefined();
  expect(first?.env.CORRAL_TUI_IDENTITY_TOKEN).toBeDefined();

  await api.sessions.stop({ id: session.id });
  const restarted = await api.sessions.restart({ id: session.id, size: SIZE });
  await tuiLaunchesOf(agents, "opencode", 2);
  const second = (await agents.launches()).findLast(
    (launch) =>
      launch.agent === "opencode" &&
      launch.env.CORRAL_SESSION_ID === session.id &&
      launch.argv[0] !== "serve",
  );
  expect(second?.env.CORRAL_TUI_IDENTITY_TOKEN).not.toBe(first?.env.CORRAL_TUI_IDENTITY_TOKEN);
  const response = await fetch(first!.env.CORRAL_TUI_IDENTITY_URL!, {
    method: "POST",
    headers: {
      authorization: `Bearer ${first!.env.CORRAL_TUI_IDENTITY_TOKEN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      route: { type: "session", sessionID: restarted.agentSessionId },
    }),
  });
  expect(response.status).toBe(403);
  await response.body?.cancel();
  expect(
    await refusalText(
      api.terminalChat.send({
        sessionId: session.id,
        text: "after replace",
        binding: oldBinding,
      }),
    ),
  ).toMatch(/no longer shows|not confirmed/);
  expect(await promptTexts()).not.toContain("after replace");
});

test("a send during a native event-stream disconnect is admitted once and rebuilt once", async () => {
  const { api, session } = await openCodeSession();
  const store = terminalChat(api, session.id);
  try {
    await identified(store);
    const native = await fakeServer();
    const path = `${native.url}/api/session/${encodeURIComponent(session.agentSessionId!)}`;
    const request = (action: string) =>
      fetch(`${path}/${action}`, {
        method: "POST",
        headers: { ...auth(native), "x-fake-client": "tui" },
      });
    await (await request("fake-disconnect-events")).body?.cancel();
    await untilStore(
      store,
      () => store.getSnapshot().state.transcriptStale === true,
      "the stale transcript",
    );
    await sendTerminal(api, store, session.id, "during disconnect");
    await (await request("fake-reconnect-events")).body?.cancel();
    await untilStore(
      store,
      () => texts(store, "assistant-message").includes("echo: during disconnect"),
      "the rebuilt answer",
    );
    expect(
      texts(store, "user-message").filter((text) => text === "during disconnect"),
    ).toHaveLength(1);
    expect((await promptTexts()).filter((text) => text === "during disconnect")).toHaveLength(1);
  } finally {
    store.close();
  }
});

test("two chat sends to one PTY do not interleave their input", async () => {
  const { api, session } = await openCodeSession();
  const store = terminalChat(api, session.id);
  try {
    await identified(store);
    await screenReady(session.terminalId!);
    const first = "first concurrent send";
    const second = "second concurrent send";
    const results = await Promise.allSettled([
      sendTerminal(api, store, session.id, first),
      sendTerminal(api, store, session.id, second),
    ]);
    const admitted: string[] = [];
    const retained = new Map([
      [first, first],
      [second, second],
    ]);
    const refusals = [];
    for (const [index, result] of results.entries()) {
      const text = [first, second][index]!;
      if (result.status === "fulfilled") {
        admitted.push(text);
        retained.delete(text);
      } else {
        refusals.push(terminalChatRefusal(result.reason));
      }
    }
    expect(refusals.every((refusal) => refusal !== undefined)).toBe(true);
    expect(admitted.length).toBeGreaterThan(0);
    expect([...admitted, ...retained.values()].toSorted()).toEqual([first, second].toSorted());
    await untilStore(
      store,
      () => admitted.every((text) => texts(store, "user-message").includes(text)),
      "each admitted concurrent message",
    );
    expect((await promptTexts()).toSorted()).toEqual(admitted.toSorted());
    expect(texts(store, "user-message").toSorted()).toEqual(admitted.toSorted());
  } finally {
    store.close();
  }
});

test("a multiline prompt is pasted, verified and submitted as one turn", async () => {
  const { api, session } = await openCodeSession();
  const store = terminalChat(api, session.id);
  try {
    await identified(store);
    const text = "line one\nline two\nline three";
    await sendTerminal(api, store, session.id, text);
    await untilStore(
      store,
      () => texts(store, "assistant-message").includes(`echo: ${text}`),
      "the multiline answer through the running TUI",
    );
    expect(texts(store, "user-message")).toContain(text);
    // The paste carries a `\r` per line break; the TUI receives one blob and submits it once.
    expect(await pastes()).toEqual(["line one\rline two\rline three"]);
    expect((await promptTexts()).filter((each) => each === text)).toHaveLength(1);
  } finally {
    store.close();
  }
});

test("a long paragraph wraps inside the composer and is pasted in one write", async () => {
  const { api, session } = await openCodeSession();
  const store = terminalChat(api, session.id);
  try {
    await identified(store);
    const text = `A paragraph long enough to wrap across the composer's rows: ${"word ".repeat(12).trim()}`;
    await sendTerminal(api, store, session.id, text);
    await untilStore(
      store,
      () => texts(store, "assistant-message").includes(`echo: ${text}`),
      "the wrapped paragraph's answer",
    );
    expect(await pastes()).toEqual([text]);
    expect((await promptTexts()).filter((each) => each === text)).toHaveLength(1);
  } finally {
    store.close();
  }
});

test("tabs, long Cyrillic text and a trailing line break reach the TUI unchanged", async () => {
  const { api, session } = await openCodeSession();
  const store = terminalChat(api, session.id);
  try {
    await identified(store);
    const cases = [
      "column\tvalue",
      "Привет, это длинное сообщение на русском языке, которое должно перенестись на несколько строк композера.",
      "first line\nsecond line\n",
    ];
    for (const text of cases) {
      // oxlint-disable-next-line no-await-in-loop -- each case is one serialized send and its answer
      await sendTerminal(api, store, session.id, text);
      // oxlint-disable-next-line no-await-in-loop -- observe each answer before the next case
      await untilStore(
        store,
        () => texts(store, "assistant-message").includes(`echo: ${text}`),
        `the answer to ${JSON.stringify(text)}`,
      );
    }
    expect(texts(store, "user-message")).toEqual(cases);
    expect((await promptTexts()).filter((each) => cases.includes(each))).toEqual(cases);
  } finally {
    store.close();
  }
});

test("OpenCode's paste placeholder is accepted as the echo before the one Enter", async () => {
  const { api, session } = await openCodeSession();
  const store = terminalChat(api, session.id);
  const terminal = await server.attach(session.terminalId!);
  try {
    await identified(store);
    terminal.type("paste placeholder\n");
    await terminal.waitForScreen("paste placeholder on");
    const text = "alpha\nbeta\ngamma";
    await sendTerminal(api, store, session.id, text);
    await untilStore(
      store,
      () => texts(store, "assistant-message").includes(`echo: ${text}`),
      "the placeholder paste's answer",
    );
    expect(await pastes()).toEqual(["alpha\rbeta\rgamma"]);
    expect((await promptTexts()).filter((each) => each === text)).toHaveLength(1);
  } finally {
    terminal.close();
    store.close();
  }
});

test("a terminal without bracketed paste refuses a multiline message before any byte", async () => {
  const { api, session } = await openCodeSession();
  const store = terminalChat(api, session.id);
  const terminal = await server.attach(session.terminalId!);
  try {
    await identified(store);
    terminal.type("paste off\n");
    await terminal.waitFor(
      () => !terminal.terminal.modes.bracketedPasteMode,
      "bracketed paste to be off",
    );
    const refused = ["line one\nline two", "column\tvalue", `wide ${"word ".repeat(20).trim()}`];
    for (const text of refused) {
      // oxlint-disable-next-line no-await-in-loop -- one refusal per shape is the assertion
      const refusal = await refusalOf(sendTerminal(api, store, session.id, text));
      expect(refusal).toMatchObject({ uncertain: false });
      expect(refusal?.message).toMatch(/pasted input/);
    }
    // Nothing reached the PTY and nothing was submitted: no paste, no prompt, empty composer.
    expect(await pastes()).toEqual([]);
    expect(await promptTexts()).toEqual([]);
    expect(terminal.screen.join("\n")).toContain("ctrl+p commands");
    expect(terminal.screen.join("\n")).not.toContain("line one");

    // A short single-line message still falls back to plain typing.
    await sendTerminal(api, store, session.id, "short fallback");
    await untilStore(
      store,
      () => texts(store, "assistant-message").includes("echo: short fallback"),
      "the typed fallback",
    );
    expect(await pastes()).toEqual([]);
  } finally {
    terminal.close();
    store.close();
  }
});

test("a native draft typed during the pending read is refused and its input survives", async () => {
  const { api, session } = await openCodeSession();
  const store = terminalChat(api, session.id);
  const terminal = await server.attach(session.terminalId!);
  const gate = join(agents.openCodeState, "permission-read-gate");
  await mkdir(agents.openCodeState, { recursive: true });
  try {
    await identified(store);
    await writeFile(gate, "");
    const sending = sendTerminal(api, store, session.id, "chat during read").catch(
      (error: unknown) => describeError(error),
    );
    await untilJournal("permission-read-wait", "the held pending read");
    terminal.type("draft native draft\n");
    await terminal.waitForScreen("native draft");
    await rm(gate, { force: true });
    expect(await sending).toMatch(/unsent input/);
    expect(await promptTexts()).not.toContain("chat during read");
    terminal.type("\n");
    await untilJournal("prompt", "the native draft's prompt");
    expect(await promptTexts()).toContain("native draft");
  } finally {
    await rm(gate, { force: true });
    terminal.close();
    store.close();
  }
});

test("closing the chat cancels the native history request", async () => {
  const { api, session } = await openCodeSession();
  const gate = join(agents.openCodeState, "message-read-gate");
  await mkdir(agents.openCodeState, { recursive: true });
  await writeFile(gate, "");
  const store = terminalChat(api, session.id);
  try {
    await untilJournal("message-read-wait", "the held native history read");
    store.close();
    await untilJournal("message-read-aborted", "the cancelled native history read");
    expect(await journal("message-read-aborted")).toHaveLength(1);
  } finally {
    await rm(gate, { force: true });
    store.close();
  }
});

test("closing the chat cancels an event request before its headers arrive", async () => {
  const { api, session } = await openCodeSession();
  const gate = join(agents.openCodeState, "event-headers-gate");
  await mkdir(agents.openCodeState, { recursive: true });
  await writeFile(gate, "");
  const store = terminalChat(api, session.id);
  try {
    await untilJournal("event-headers-wait", "the held event response headers");
    store.close();
    await untilJournal("event-headers-aborted", "the cancelled event request");
    expect(await journal("event-headers-aborted")).toHaveLength(1);
  } finally {
    await rm(gate, { force: true });
    store.close();
  }
});

test("a multibyte character split across SSE chunks stays whole", async () => {
  const { api, session } = await openCodeSession();
  const split = join(agents.openCodeState, "split-events");
  await mkdir(agents.openCodeState, { recursive: true });
  await writeFile(split, "");
  const store = terminalChat(api, session.id);
  const terminal = await server.attach(session.terminalId!);
  try {
    await identified(store);
    terminal.type("café\n");
    await untilStore(
      store,
      () => texts(store, "assistant-message").includes("echo: café"),
      "the split multibyte answer",
    );
    expect(texts(store, "assistant-message")).toContain("echo: café");
  } finally {
    await rm(split, { force: true });
    terminal.close();
    store.close();
  }
});

test("the model and variant shown are the last confirmed values, and a new conversation inherits none", async () => {
  const { api, session } = await openCodeSession();
  const store = terminalChat(api, session.id);
  const terminal = await server.attach(session.terminalId!);
  try {
    await identified(store);
    expect(store.getSnapshot().state.model).toMatchObject({ id: "stub-model" });
    expect(store.getSnapshot().state.variant).toBeNull();

    const native = await fakeServer();
    await setNativeModel(native, session.agentSessionId!, {
      id: "model-a",
      providerID: "provider-a",
      variant: "high",
    });
    await untilStore(
      store,
      () =>
        store.getSnapshot().state.model?.id === "model-a" &&
        store.getSnapshot().state.variant === "high",
      "A/high confirmed by the agent",
    );

    // A TUI-local choice that was not submitted is not observable and must not be invented.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(store.getSnapshot().state.variant).toBe("high");

    await setNativeModel(native, session.agentSessionId!, {
      id: "model-a",
      providerID: "provider-a",
      variant: "max",
    });
    await untilStore(store, () => store.getSnapshot().state.variant === "max", "A/max");

    await setNativeModel(native, session.agentSessionId!, {
      id: "model-b",
      providerID: "provider-b",
      variant: "max",
    });
    await untilStore(
      store,
      () =>
        store.getSnapshot().state.model?.id === "model-b" &&
        store.getSnapshot().state.variant === "max",
      "B/max",
    );

    // A model the agent reports without a variant does not inherit the previous model's variant.
    await setNativeModel(native, session.agentSessionId!, {
      id: "model-c",
      providerID: "provider-c",
    });
    await untilStore(
      store,
      () => store.getSnapshot().state.model?.id === "model-c",
      "B/max to model-only C",
    );
    expect(store.getSnapshot().state.variant).toBeNull();

    // A newly identified conversation starts from its own confirmed values, never A's variant.
    const other = "ses_othermodel000000000000000";
    await createNativeSession(native, other);
    terminal.type(`resume ${other}\n`);
    await untilStore(
      store,
      () => store.getSnapshot().state.model?.id === "stub-model",
      "the new conversation's own model",
    );
    expect(store.getSnapshot().state.variant).toBeNull();
    expect(texts(store, "user-message")).toEqual([]);
  } finally {
    terminal.close();
    store.close();
  }
});
