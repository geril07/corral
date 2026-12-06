import { createChatStore, type ChatStore } from "@corral/client/chat-store";
import type { ConnectionState } from "@corral/client/connection-state";
import { describeError } from "@corral/client/rpc-errors";
import { Store } from "@corral/client/store";
import type { ChatItem } from "@corral/protocol/chat";
import type { Session } from "@corral/protocol/rpc";
import { readFile } from "node:fs/promises";
import { expect, test, vi } from "vite-plus/test";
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
    () =>
      store.getSnapshot().loaded &&
      !items(store).some(
        (item) => item.kind === "notice" && item.id === "terminal-chat:unavailable",
      ),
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

async function promptTexts(): Promise<string[]> {
  const text = await readFile(agents.openCodeLog, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line): Record<string, unknown> => JSON.parse(line))
    .filter((entry) => entry["action"] === "prompt")
    .map((entry) => String(entry["text"]));
}

test("a chat send reaches the same TUI process and its answer, and the TUI continues the same conversation", async () => {
  const { api, session } = await openCodeSession();
  const store = terminalChat(api, session.id);
  try {
    await identified(store);
    const before = await tuiLaunchesOf(agents, "opencode", 1);
    await api.terminalChat.send({ sessionId: session.id, text: "hello from chat" });
    await untilStore(
      store,
      () => texts(store, "assistant-message").some((text) => text === "echo: hello from chat"),
      "the answer through the running TUI",
    );
    expect(texts(store, "user-message")).toContain("hello from chat");
    expect(store.getSnapshot().state.turn).toBe("settled");
    // One TUI submission, not a hidden retry: the PTY write has no delivery acknowledgement.
    expect((await promptTexts()).filter((text) => text === "hello from chat")).toHaveLength(1);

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

test("two terminals in one directory keep two identities and two conversations", async () => {
  const { api, taskId, session: a } = await openCodeSession();
  const b = await api.sessions.start({ taskId, kind: "opencode", size: SIZE });
  const storeA = terminalChat(api, a.id);
  const storeB = terminalChat(api, b.id);
  try {
    await identified(storeA);
    await identified(storeB);
    await screenReady(a.terminalId!);
    await screenReady(b.terminalId!);
    await api.terminalChat.send({ sessionId: a.id, text: "alpha" });
    await api.terminalChat.send({ sessionId: b.id, text: "beta" });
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
    await api.terminalChat.send({ sessionId: session.id, text: "before new" });
    await untilStore(
      store,
      () => texts(store, "assistant-message").includes("echo: before new"),
      "the first conversation's answer",
    );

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
    expect(
      await refusalText(api.terminalChat.send({ sessionId: session.id, text: "must not send" })),
    ).toMatch(/not showing a conversation|conversation is not confirmed|not confirmed/);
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
    expect(
      await refusalText(api.terminalChat.send({ sessionId: session.id, text: "chat message" })),
    ).toMatch(/unsent input/);
    expect(await promptTexts()).not.toContain("chat message");
    expect(terminal.screen.join("\n")).toContain("keep this draft");

    terminal.type("dialog\n");
    await terminal.waitForScreen("Search sessions");
    expect(
      await refusalText(
        api.terminalChat.send({ sessionId: session.id, text: "while a dialog is open" }),
      ),
    ).toMatch(/not a recognized OpenCode prompt/);
    expect(await promptTexts()).not.toContain("while a dialog is open");
    expect(terminal.screen.join("\n")).toContain("Search sessions");

    terminal.type("draft \n");
    await terminal.waitForScreen("Build · fake");
    for (const literal of ["exit", "quit", ":q", "/new"]) {
      // oxlint-disable-next-line no-await-in-loop -- one refusal per literal is the assertion
      const refusal = await refusalText(
        api.terminalChat.send({ sessionId: session.id, text: literal }),
      );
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
    expect(
      await refusalText(api.terminalChat.send({ sessionId: session.id, text: "after exit" })),
    ).toMatch(/terminal is not running|no longer running/);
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
    expect(
      await refusalText(
        api.terminalChat.send({ sessionId: session.id, text: "uncertain message" }),
      ),
    ).toMatch(/did not show (exactly )?the typed message/);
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
    await api.terminalChat.send({ sessionId: session.id, text: "before the disconnect" });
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
    await new Promise((resolve) => setTimeout(resolve, 300));
    await (await request("fake-reconnect-events")).body?.cancel();

    await untilStore(
      store,
      () =>
        texts(store, "user-message").filter((text) => text === "before the disconnect").length ===
        1,
      "one rebuilt user message after the reattach",
    );
    await api.terminalChat.send({ sessionId: session.id, text: "after the disconnect" });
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

test("the model and reasoning shown are the last confirmed values, and a new conversation inherits none", async () => {
  const { api, session } = await openCodeSession();
  const store = terminalChat(api, session.id);
  const terminal = await server.attach(session.terminalId!);
  try {
    await identified(store);
    expect(store.getSnapshot().state.model).toMatchObject({ id: "stub-model" });
    expect(store.getSnapshot().state.reasoning).toBeNull();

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
        store.getSnapshot().state.reasoning === "high",
      "A/high confirmed by the agent",
    );

    // A TUI-local choice that was not submitted is not observable and must not be invented.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(store.getSnapshot().state.reasoning).toBe("high");

    await setNativeModel(native, session.agentSessionId!, {
      id: "model-a",
      providerID: "provider-a",
      variant: "max",
    });
    await untilStore(store, () => store.getSnapshot().state.reasoning === "max", "A/max");

    await setNativeModel(native, session.agentSessionId!, {
      id: "model-b",
      providerID: "provider-b",
      variant: "max",
    });
    await untilStore(
      store,
      () =>
        store.getSnapshot().state.model?.id === "model-b" &&
        store.getSnapshot().state.reasoning === "max",
      "B/max",
    );

    // A model the agent reports without a variant does not inherit the previous model's level.
    await setNativeModel(native, session.agentSessionId!, {
      id: "model-c",
      providerID: "provider-c",
    });
    await untilStore(
      store,
      () => store.getSnapshot().state.model?.id === "model-c",
      "B/max to model-only C",
    );
    expect(store.getSnapshot().state.reasoning).toBeNull();

    // A newly identified conversation starts from its own confirmed values, never A's reasoning.
    const other = "ses_othermodel000000000000000";
    await createNativeSession(native, other);
    terminal.type(`resume ${other}\n`);
    await untilStore(
      store,
      () => store.getSnapshot().state.model?.id === "stub-model",
      "the new conversation's own model",
    );
    expect(store.getSnapshot().state.reasoning).toBeNull();
    expect(texts(store, "user-message")).toEqual([]);
  } finally {
    terminal.close();
    store.close();
  }
});
