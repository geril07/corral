import { expectPromptValue } from "../../../test/prompt-value.ts";
import type {
  ChatDriverCapabilities,
  ChatModelRef,
  ChatRememberedChoice,
  ChatSessionState,
} from "@corral/protocol/chat";
import type { ModelScope } from "@corral/protocol/models";
import type {
  ChatCapabilitiesSnapshot,
  ChatCapabilitiesStore,
} from "@corral/client/chat-capabilities-store";
import type { ChatStoreSnapshot } from "@corral/client/chat-state";
import type { ChatStore } from "@corral/client/chat-store";
import type { CorralClient } from "@corral/client/corral-client";
import type { SessionsSnapshot } from "@corral/client/sessions-store";
import { Store } from "@corral/client/store";
import type { TasksSnapshot } from "@corral/client/tasks-store";
import type { ChatSendMode, Session, Task } from "@corral/protocol/rpc";
import { ORPCError } from "@orpc/client";
import { act } from "react";
import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { agentLaunches } from "../../../test/fake-agents.ts";
import { createGitRepo } from "../../../test/git-repo.ts";
import { prefixShifted, prefixThen, realServerClients } from "../../../test/real-client.ts";
import { renderApp } from "../../../test/render-app.tsx";
import { workingChat } from "../../../test/recorded-chat.ts";

const { newClient } = realServerClients();
const openSeededTask = (title: string) =>
  page.getByRole("button", { name: new RegExp(title) }).click();

async function appWithProject(client: CorralClient) {
  await expect.poll(() => client.connection.state.getSnapshot().status).toBe("connected");
  const repo = await createGitRepo("repo");
  await client.connection.api.projects.add({ path: repo });
  const screen = await renderApp(client);
  screen.container.style.height = "100vh";
  return { repo, screen };
}

/**
 * A running chat session and its task are seeded through the client's own stores. The server owns
 * sessions and has no driver before B1, and a real task here would outlive this file on the shared
 * server; `openChat` returns a working chat so the abort action is enabled.
 */
function seededClient(
  state: ChatSessionState = workingChat(),
  setModelImpl: (input: {
    sessionId: string;
    model: { provider: string | null; id: string };
  }) => Promise<void> = async () => undefined,
  capabilities?: ChatCapabilitiesStore,
  thinkingImpl: (input: {
    scope: ModelScope;
    model: ChatModelRef;
  }) => Promise<ChatRememberedChoice> = async () => ({ level: null, variant: null }),
) {
  const real = newClient();
  const send = vi
    .fn<(input: { sessionId: string; text: string; mode: ChatSendMode }) => Promise<string>>()
    .mockResolvedValue("sent-item");
  const abort = vi
    .fn<(input: { sessionId: string }) => Promise<void>>()
    .mockResolvedValue(undefined);
  const setModel = vi
    .fn<
      (input: {
        sessionId: string;
        model: { provider: string | null; id: string };
      }) => Promise<void>
    >()
    .mockImplementation(setModelImpl);
  const setReasoning = vi
    .fn<(input: { sessionId: string; level: string }) => Promise<void>>()
    .mockResolvedValue(undefined);
  const refreshModels = vi
    .fn<(input: { sessionId: string }) => Promise<void>>()
    .mockResolvedValue(undefined);
  const thinking = vi
    .fn<(input: { scope: ModelScope; model: ChatModelRef }) => Promise<ChatRememberedChoice>>()
    .mockImplementation(thinkingImpl);
  const api = new Proxy(real.connection.api, {
    get(target, property, receiver) {
      if (property === "chat") {
        const chat = Reflect.get(target, property, receiver) as object;
        return new Proxy(chat, {
          get(chatTarget, chatProperty, chatReceiver) {
            if (chatProperty === "send") return send;
            if (chatProperty === "abort") return abort;
            if (chatProperty === "setModel") return setModel;
            if (chatProperty === "setReasoning") return setReasoning;
            if (chatProperty === "refreshModels") return refreshModels;
            return Reflect.get(chatTarget, chatProperty, chatReceiver);
          },
        });
      }
      if (property === "models") {
        const models = Reflect.get(target, property, receiver) as object;
        return new Proxy(models, {
          get(modelsTarget, modelsProperty, modelsReceiver) {
            if (modelsProperty === "thinking") return thinking;
            return Reflect.get(modelsTarget, modelsProperty, modelsReceiver);
          },
        });
      }
      return Reflect.get(target, property, receiver);
    },
  });
  const connection = { ...real.connection, api } as CorralClient["connection"];
  const tasks = new Store<TasksSnapshot>({ loaded: true, tasks: [] });
  const sessions = new Store<SessionsSnapshot>({ loaded: true, sessions: [] });
  const chatState = new Store<ChatStoreSnapshot>({
    loaded: true,
    live: true,
    epoch: "test",
    sequence: 0,
    state,
    items: [],
    hasOlder: false,
    oldestSeq: null,
    loadingOlder: false,
    failure: null,
    subagents: [],
  });
  const chatStore: ChatStore = {
    subscribe: chatState.subscribe,
    getSnapshot: chatState.getSnapshot,
    setWatching: () => {},
    loadOlder: () => Promise.resolve(),
    loadWindow: () => Promise.resolve(),
    reloadHistory: () => Promise.resolve(),
    close: () => {},
  };
  const client: CorralClient = {
    ...real,
    tasks: {
      subscribe: tasks.subscribe,
      getSnapshot: tasks.getSnapshot,
      failure: { subscribe: () => () => {}, getSnapshot: () => undefined },
      retry: () => {},
      close: () => {},
    },
    sessions: {
      subscribe: sessions.subscribe,
      getSnapshot: sessions.getSnapshot,
      failure: { subscribe: () => () => {}, getSnapshot: () => undefined },
      retry: () => {},
      close: () => {},
    },
    connection,
    chatCapabilities: capabilities ?? real.chatCapabilities,
    openChat: () => chatStore,
  };
  return {
    client,
    real,
    tasks,
    sessions,
    send,
    abort,
    setModel,
    setReasoning,
    refreshModels,
    thinking,
    chatStore,
    chatState,
    chatSession: "chat-seeded",
  };
}

test("a chat session renders its tab and lane, and prefix . reaches chat.abort", async () => {
  const { client, real, tasks, sessions, abort, chatStore, chatSession } = seededClient();
  const { repo } = await appWithProject(client);
  const project = await vi.waitFor(() => {
    const found = real.projects.getSnapshot().projects.find((each) => each.path === repo);
    if (found === undefined) throw new Error("the project is not in the list yet");
    return found;
  });
  await vi.waitFor(() => expect(real.sessions.getSnapshot().loaded).toBe(true));

  const task: Task = {
    id: "task-chat",
    projectId: project.id,
    title: "Chat tab",
    titleSource: "user",
    prompt: null,
    primarySessionId: chatSession,
    branch: "main",
    workspacePath: project.path,
    ownsWorktree: false,
    workspaceRevision: 0,
    state: "active",
    seenAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    createdAt: 1,
  };
  const session: Session = {
    id: chatSession,
    taskId: task.id,
    launchCwd: "/tmp/workspace",
    kind: "pi",
    agentSessionId: "pi-seeded",
    terminalId: null,
    state: "running",
    status: null,
    label: null,
    launch: null,
    launchError: null,
    createdAt: 1,
  };

  try {
    tasks.set({ loaded: true, tasks: [task] });
    sessions.set({ loaded: true, sessions: [session] });

    // Adding the project left its composer open over the URL's project; choosing the seeded task
    // leaves it for the chat lane.
    await openSeededTask("Chat tab");
    // The workspace picks the only session of the task and renders the chat lane, not a terminal.
    await expect.element(page.getByRole("log", { name: "Chat transcript" })).toBeVisible();
    const composer = page.getByRole("textbox", { name: "Message" });
    await expect.element(composer).toBeVisible();
    await expect
      .element(page.getByRole("tab", { name: /^pi/ }))
      .toHaveAttribute("aria-selected", "true");

    await composer.fill("Unsent pi draft");
    sessions.set({
      loaded: true,
      sessions: [
        session,
        {
          ...session,
          id: "second-chat",
          kind: "claude",
          agentSessionId: "claude-seeded",
          createdAt: 2,
        },
      ],
    });
    await page.getByRole("tab", { name: /^claude/ }).click();
    await expectPromptValue(composer, "");
    await composer.fill("Unsent claude draft");
    await page.getByRole("tab", { name: /^pi/ }).click();
    await expectPromptValue(composer, "Unsent pi draft");
    await page.getByRole("tab", { name: /^claude/ }).click();
    await expectPromptValue(composer, "Unsent claude draft");
    await page.getByRole("tab", { name: /^pi/ }).click();
    await expectPromptValue(composer, "Unsent pi draft");

    // `prefix .` runs the action's `chat.abort` with the selected session. The pending state
    // lives with the RPC, so this path and the button share the Stopping control and busy row.
    // Stop is the empty field's control, so clear the draft the tab switch left behind.
    await composer.fill("");
    const pendingAbort = Promise.withResolvers<void>();
    abort.mockImplementation(() => pendingAbort.promise);
    composer.element().focus();
    await expect.element(composer).toHaveFocus();
    await prefixThen(".");
    await vi.waitFor(() => expect(abort).toHaveBeenCalledWith({ sessionId: chatSession }));
    const stopping = page.getByRole("button", { name: "Stopping…" });
    await expect.element(stopping).toBeDisabled();
    const row = stopping.element().closest<HTMLElement>("[aria-busy]")!;
    await expect.poll(() => row.getAttribute("aria-busy")).toBe("true");

    pendingAbort.resolve();
    await expect.element(page.getByRole("button", { name: "Stop" })).toBeEnabled();
    await expect.poll(() => row.getAttribute("aria-busy")).toBe("false");

    // A refused button abort clears the same shared state and shows a toast.
    const rejectedAbort = Promise.withResolvers<void>();
    abort.mockImplementation(async () => {
      await rejectedAbort.promise;
      throw new Error("The agent refused the abort.");
    });
    await page.getByRole("button", { name: "Stop" }).click();
    await vi.waitFor(() => expect(abort).toHaveBeenCalledTimes(2));
    await expect.element(page.getByRole("button", { name: "Stopping…" })).toBeDisabled();
    rejectedAbort.resolve();
    await expect.element(page.getByText("The agent refused the abort.")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Stop" })).toBeEnabled();
    await expect.poll(() => row.getAttribute("aria-busy")).toBe("false");
  } finally {
    // Nothing here reached the server as a task, session or driver; close what we seeded and prove
    // the server stayed clean so the next file starts from its own defaults.
    tasks.set({ loaded: true, tasks: [] });
    sessions.set({ loaded: true, sessions: [] });
    chatStore.close();
    expect(real.sessions.getSnapshot().sessions.some((each) => each.id === chatSession)).toBe(
      false,
    );
    const open = await real.connection.api.terminals.list();
    expect(open.some((terminal) => terminal.sessionId === chatSession)).toBe(false);
    expect(open.some((terminal) => terminal.taskId === task.id)).toBe(false);
    // The seeded chat never reached B1's driver: no fake pi child was launched for it.
    const launches = await agentLaunches();
    expect(launches.some((launch) => launch.argv.includes("pi-seeded"))).toBe(false);
  }
});

test("OpenCode steers with Enter and queues with Ctrl+Enter, like pi", async () => {
  const { client, real, tasks, sessions, send, chatStore, chatSession } = seededClient();
  const { repo } = await appWithProject(client);
  const project = await vi.waitFor(() => {
    const found = real.projects.getSnapshot().projects.find((each) => each.path === repo);
    if (found === undefined) throw new Error("the project is not in the list yet");
    return found;
  });
  await vi.waitFor(() => expect(real.sessions.getSnapshot().loaded).toBe(true));
  // The real server's answer, not a client guess by agent kind.
  await vi.waitFor(() => {
    const kinds = client.chatCapabilities.getSnapshot().drivers.map((driver) => driver.kind);
    expect(kinds).toEqual(expect.arrayContaining(["opencode", "pi"]));
  });

  const task: Task = {
    id: "task-chat-follow-up",
    projectId: project.id,
    title: "Follow-up mode",
    titleSource: "user",
    prompt: null,
    primarySessionId: chatSession,
    branch: "main",
    workspacePath: project.path,
    ownsWorktree: false,
    workspaceRevision: 0,
    state: "active",
    seenAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    createdAt: 1,
  };
  const openCodeSession: Session = {
    id: chatSession,
    taskId: task.id,
    launchCwd: "/tmp/workspace",
    kind: "opencode",
    agentSessionId: "opencode-seeded",
    terminalId: null,
    state: "running",
    status: null,
    label: null,
    launch: null,
    launchError: null,
    createdAt: 1,
  };
  const piSession: Session = {
    ...openCodeSession,
    id: "chat-seeded-pi",
    kind: "pi",
    agentSessionId: "pi-seeded",
    createdAt: 2,
  };

  try {
    tasks.set({ loaded: true, tasks: [task] });
    sessions.set({ loaded: true, sessions: [openCodeSession, piSession] });

    await openSeededTask("Follow-up mode");
    await expect
      .element(page.getByRole("tab", { name: /^opencode/ }))
      .toHaveAttribute("aria-selected", "true");
    const composer = page.getByRole("textbox", { name: "Message" });

    // Plain Enter steers the active OpenCode turn.
    await composer.fill("Steer the OpenCode turn");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith({
        sessionId: chatSession,
        text: "Steer the OpenCode turn",
        mode: "steer",
      }),
    );
    await expectPromptValue(composer, "");

    await composer.fill("Queue for OpenCode");
    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    await vi.waitFor(() =>
      expect(send).toHaveBeenLastCalledWith({
        sessionId: chatSession,
        text: "Queue for OpenCode",
        mode: "follow-up",
      }),
    );
    await page.getByRole("tab", { name: /^pi/ }).click();
    await composer.fill("Queue for pi");
    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    await vi.waitFor(() =>
      expect(send).toHaveBeenLastCalledWith({
        sessionId: "chat-seeded-pi",
        text: "Queue for pi",
        mode: "follow-up",
      }),
    );
  } finally {
    tasks.set({ loaded: true, tasks: [] });
    sessions.set({ loaded: true, sessions: [] });
    chatStore.close();
    // Seeded sessions never reached a driver: no fake agent child was launched for either id.
    const launches = await agentLaunches();
    expect(launches.some((launch) => launch.argv.includes("opencode-seeded"))).toBe(false);
    expect(launches.some((launch) => launch.argv.includes("pi-seeded"))).toBe(false);
  }
});

test("an unknown capability queues a follow-up, and a loaded answer turns the chord into steer", async () => {
  const capabilities = new Store<ChatCapabilitiesSnapshot>({
    loaded: false,
    failed: false,
    drivers: [],
  });
  const capabilityStore: ChatCapabilitiesStore = {
    subscribe: capabilities.subscribe,
    getSnapshot: capabilities.getSnapshot,
    retry: () => undefined,
    close: () => {},
  };
  const { client, real, tasks, sessions, send, chatStore, chatSession } = seededClient(
    workingChat(),
    async () => undefined,
    capabilityStore,
  );
  const { repo } = await appWithProject(client);
  const project = await vi.waitFor(() => {
    const found = real.projects.getSnapshot().projects.find((each) => each.path === repo);
    if (found === undefined) throw new Error("the project is not in the list yet");
    return found;
  });
  await vi.waitFor(() => expect(real.sessions.getSnapshot().loaded).toBe(true));

  const task: Task = {
    id: "task-chat-unknown-capability",
    projectId: project.id,
    title: "Unknown capability",
    titleSource: "user",
    prompt: null,
    primarySessionId: chatSession,
    branch: "main",
    workspacePath: project.path,
    ownsWorktree: false,
    workspaceRevision: 0,
    state: "active",
    seenAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    createdAt: 1,
  };
  const session: Session = {
    id: chatSession,
    taskId: task.id,
    launchCwd: "/tmp/workspace",
    kind: "pi",
    agentSessionId: "pi-seeded",
    terminalId: null,
    state: "running",
    status: null,
    label: null,
    launch: null,
    launchError: null,
    createdAt: 1,
  };
  const pi: ChatDriverCapabilities = {
    kind: "pi",
    steer: true,
    followUp: false,
    approvals: true,
    modelSwitch: false,
    reasoningLevels: false,
  };

  try {
    tasks.set({ loaded: true, tasks: [task] });
    sessions.set({ loaded: true, sessions: [session] });

    await openSeededTask("Unknown capability");
    const composer = page.getByRole("textbox", { name: "Message" });
    // No answer yet: the chord keeps today's mode instead of stripping one it cannot see.
    await composer.fill("Queue this");
    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith({
        sessionId: chatSession,
        text: "Queue this",
        mode: "follow-up",
      }),
    );

    // The loaded record changes the chord in place; the chat stays selected and keeps its draft.
    await composer.fill("Keep this while the answer loads");
    capabilities.set({ loaded: true, failed: false, drivers: [pi] });
    await expectPromptValue(composer, "Keep this while the answer loads");
    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    await vi.waitFor(() =>
      expect(send).toHaveBeenLastCalledWith({
        sessionId: chatSession,
        text: "Keep this while the answer loads",
        mode: "steer",
      }),
    );
  } finally {
    tasks.set({ loaded: true, tasks: [] });
    sessions.set({ loaded: true, sessions: [] });
    chatStore.close();
  }
});

test("the chat model and reasoning controls apply what the driver reports, from the row and the chord", async () => {
  const state = workingChat({
    model: { provider: "stub", id: "stub-1", name: "Stub One" },
    models: [
      { provider: "stub", id: "stub-1", name: "Stub One" },
      { provider: "stub", id: "stub-2", name: "Stub Two", reasoningLevels: ["high"] },
    ],
    reasoning: "medium",
    reasoningLevels: ["off", "low", "medium", "high"],
  });
  const { client, real, tasks, sessions, setModel, setReasoning, chatStore, chatSession } =
    seededClient(state);
  const { repo } = await appWithProject(client);
  const project = await vi.waitFor(() => {
    const found = real.projects.getSnapshot().projects.find((each) => each.path === repo);
    if (found === undefined) throw new Error("the project is not in the list yet");
    return found;
  });
  await vi.waitFor(() => expect(real.sessions.getSnapshot().loaded).toBe(true));

  const task: Task = {
    id: "task-chat-settings",
    projectId: project.id,
    title: "Chat settings",
    titleSource: "user",
    prompt: null,
    primarySessionId: chatSession,
    branch: "main",
    workspacePath: project.path,
    ownsWorktree: false,
    workspaceRevision: 0,
    state: "active",
    seenAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    createdAt: 1,
  };
  const session: Session = {
    id: chatSession,
    taskId: task.id,
    launchCwd: "/tmp/workspace",
    kind: "pi",
    agentSessionId: "pi-seeded",
    terminalId: null,
    state: "running",
    status: null,
    label: null,
    launch: null,
    launchError: null,
    createdAt: 1,
  };

  try {
    tasks.set({ loaded: true, tasks: [task] });
    sessions.set({ loaded: true, sessions: [session] });

    await openSeededTask("Chat settings");
    // The row shows what the driver reported, not a client guess.
    await expect.element(page.getByRole("button", { name: "Model Stub One" })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Reasoning Default (Medium)" }))
      .toBeVisible();

    // The row's model control opens the chooser with the driver's own list.
    await page.getByRole("button", { name: "Model Stub One" }).click();
    const modelDialog = page.getByRole("dialog", { name: "Chat model" });
    await expect.element(modelDialog).toBeVisible();
    await expect.element(modelDialog).toMatchTextContent("Stub Two");
    await modelDialog.getByRole("option", { name: /Stub Two/ }).hover();
    await page.getByRole("button", { name: "High", exact: true }).click();
    await vi.waitFor(() =>
      expect(setModel).toHaveBeenCalledExactlyOnceWith({
        sessionId: chatSession,
        model: { provider: "stub", id: "stub-2" },
        level: "high",
      }),
    );
    await expect.element(modelDialog).not.toBeInTheDocument();
    await expect.element(page.getByRole("textbox", { name: "Message" })).toHaveFocus();

    const pendingModel = Promise.withResolvers<void>();
    setModel.mockImplementationOnce(() => pendingModel.promise);
    await page.getByRole("button", { name: "Model Stub One" }).click();
    await modelDialog.getByRole("option", { name: /Stub Two/ }).click();
    await vi.waitFor(() => expect(setModel).toHaveBeenCalledTimes(2));
    pendingModel.resolve();
    // Selecting a model closes the picker once its ordered model change is accepted.
    await expect.element(modelDialog).not.toBeInTheDocument();
    await expect.element(page.getByRole("textbox", { name: "Message" })).toHaveFocus();

    await page.getByRole("button", { name: "Model Stub One" }).click();
    const search = modelDialog.getByRole("combobox");
    await search.fill("Stub Two");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(setModel).toHaveBeenCalledTimes(3));
    await expect.element(modelDialog).not.toBeInTheDocument();
    await expect.element(page.getByRole("textbox", { name: "Message" })).toHaveFocus();

    await page.getByRole("button", { name: "Model Stub One" }).click();
    await modelDialog.getByRole("option", { name: /Stub One/ }).click();
    await expect.element(modelDialog).not.toBeInTheDocument();
    await expect.element(page.getByRole("textbox", { name: "Message" })).toHaveFocus();
    expect(setModel).toHaveBeenCalledTimes(3);

    // The row's reasoning control opens its own level menu, not the model chooser.
    await page.getByRole("button", { name: "Reasoning Default (Medium)" }).click();
    const levelMenu = page.getByRole("menu", { name: /^Reasoning/ });
    await expect.element(levelMenu).toBeVisible();
    await page.getByRole("menuitemradio", { name: "High", exact: true }).click();
    await vi.waitFor(() =>
      expect(setReasoning).toHaveBeenCalledExactlyOnceWith({
        sessionId: chatSession,
        level: "high",
      }),
    );
    await expect.element(levelMenu).not.toBeInTheDocument();
    await expect.element(page.getByRole("textbox", { name: "Message" })).toHaveFocus();

    // `prefix shift+m` still opens the full chooser for the model and its levels; the menu
    // returns focus to its own trigger, so the chord is typed from the composer again.
    const levelDialog = page.getByRole("dialog", { name: "Reasoning level" });
    await page.getByRole("textbox", { name: "Message" }).click();
    await prefixShifted("m");
    await expect.element(levelDialog).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(levelDialog).not.toBeInTheDocument();

    const pendingAfterNavigation = Promise.withResolvers<void>();
    setModel.mockImplementationOnce(() => pendingAfterNavigation.promise);
    await page.getByRole("button", { name: "Model Stub One" }).click();
    await modelDialog.getByRole("option", { name: /Stub Two/ }).click();
    await vi.waitFor(() => expect(setModel).toHaveBeenCalledTimes(4));

    const otherTask = {
      ...task,
      id: "task-chat-settings-other",
      title: "Other chat settings",
      primarySessionId: "chat-other",
    };
    const otherSession = { ...session, id: "chat-other", taskId: otherTask.id };
    tasks.set({ loaded: true, tasks: [task, otherTask] });
    sessions.set({ loaded: true, sessions: [{ ...session, state: "stopped" }, otherSession] });
    await expect.element(modelDialog).not.toBeInTheDocument();
    await openSeededTask("Other chat settings");
    await page.getByRole("button", { name: "Reasoning Default (Medium)" }).click();
    const otherLevelMenu = page.getByRole("menu", { name: /^Reasoning/ });
    await expect.element(otherLevelMenu).toBeVisible();
    await act(async () => {
      pendingAfterNavigation.resolve();
      await setModel.mock.results[3]!.value;
    });
    await expect.element(otherLevelMenu).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(otherLevelMenu).not.toBeInTheDocument();
    // A menu returns the keyboard to its trigger, unlike the full chooser's composer return.
    await expect
      .element(page.getByRole("button", { name: "Reasoning Default (Medium)" }))
      .toHaveFocus();
  } finally {
    tasks.set({ loaded: true, tasks: [] });
    sessions.set({ loaded: true, sessions: [] });
    chatStore.close();
  }
});

test("a highlighted model previews only its fresh remembered level, and a stale read cannot replace it", async () => {
  const state = workingChat({
    model: { provider: "stub", id: "stub-1", name: "Stub One" },
    models: [
      { provider: "stub", id: "stub-1", name: "Stub One" },
      { provider: "stub", id: "stub-2", name: "Stub Two", reasoningLevels: ["high"] },
      { provider: "stub", id: "stub-3", name: "Stub Three", reasoningLevels: ["low"] },
      { provider: "stub", id: "stub-4", name: "Stub Four", reasoningLevels: ["medium"] },
    ],
    reasoning: "medium",
    reasoningLevels: ["off", "medium", "high"],
    modelsStatus: "ready",
  });
  const two = Promise.withResolvers<ChatRememberedChoice>();
  const three = Promise.withResolvers<ChatRememberedChoice>();
  const four = Promise.withResolvers<ChatRememberedChoice>();
  const { client, real, tasks, sessions, setModel, chatStore, chatSession, thinking } =
    seededClient(state, undefined, undefined, ({ model }) =>
      model.id === "stub-2"
        ? two.promise
        : model.id === "stub-3"
          ? three.promise
          : model.id === "stub-4"
            ? four.promise
            : Promise.resolve({ level: null, variant: null }),
    );
  const { repo } = await appWithProject(client);
  const project = await vi.waitFor(() => {
    const found = real.projects.getSnapshot().projects.find((each) => each.path === repo);
    if (found === undefined) throw new Error("the project is not in the list yet");
    return found;
  });
  await vi.waitFor(() => expect(real.sessions.getSnapshot().loaded).toBe(true));

  const task: Task = {
    id: "task-chat-preview-level",
    projectId: project.id,
    title: "Preview level",
    titleSource: "user",
    prompt: null,
    primarySessionId: chatSession,
    branch: "main",
    workspacePath: project.path,
    ownsWorktree: false,
    workspaceRevision: 0,
    state: "active",
    seenAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    createdAt: 1,
  };
  const session: Session = {
    id: chatSession,
    taskId: task.id,
    launchCwd: project.path,
    kind: "pi",
    agentSessionId: "pi-seeded",
    terminalId: null,
    state: "running",
    status: null,
    label: null,
    launch: null,
    launchError: null,
    createdAt: 1,
  };

  try {
    tasks.set({ loaded: true, tasks: [task] });
    sessions.set({ loaded: true, sessions: [session] });

    await openSeededTask("Preview level");
    await page.getByRole("button", { name: "Model Stub One" }).click();
    const dialog = page.getByRole("dialog", { name: "Chat model" });

    // The preview reads the remembered level for the highlighted row, not a catalog.
    await dialog.getByRole("option", { name: /Stub Two/ }).hover();
    const scope = { kind: "pi" as const, profileId: null };
    await vi.waitFor(() =>
      expect(thinking).toHaveBeenCalledWith({
        scope,
        model: { provider: "stub", id: "stub-2" },
      }),
    );
    await dialog.getByRole("option", { name: /Stub Three/ }).hover();
    await vi.waitFor(() =>
      expect(thinking).toHaveBeenCalledWith({
        scope,
        model: { provider: "stub", id: "stub-3" },
      }),
    );
    three.resolve({ level: "low", variant: null });
    await expect
      .element(page.getByRole("button", { name: /^Low/ }).getByRole("img", { name: "Remembered" }))
      .toBeVisible();
    // The earlier row's read is stale now; it must not take the marker away from the new row.
    two.resolve({ level: "high", variant: null });
    await expect
      .element(page.getByRole("button", { name: /^Low/ }).getByRole("img", { name: "Remembered" }))
      .toBeVisible();
    expect(page.getByRole("button", { name: /^High/ }).elements()).toHaveLength(0);

    // A remembered level the fresh report no longer offers is not shown as a preview.
    await dialog.getByRole("option", { name: /Stub Four/ }).hover();
    four.resolve({ level: "high", variant: null });
    await vi.waitFor(() =>
      expect(thinking).toHaveBeenCalledWith({
        scope,
        model: { provider: "stub", id: "stub-4" },
      }),
    );
    await vi.waitFor(() =>
      expect(page.getByRole("button", { name: /^Medium/ }).element().textContent).toBe("Medium"),
    );

    // A plain click leaves the level out and sends the previewed memory as a guard, so a
    // concurrent change from another client cannot make it use a level the user did not see.
    await dialog.getByRole("option", { name: /Stub Three/ }).hover();
    await expect
      .element(page.getByRole("button", { name: /^Low/ }).getByRole("img", { name: "Remembered" }))
      .toBeVisible();
    await dialog.getByRole("option", { name: /Stub Three/ }).click();
    await vi.waitFor(() =>
      expect(setModel).toHaveBeenCalledExactlyOnceWith({
        sessionId: chatSession,
        model: { provider: "stub", id: "stub-3" },
        expectedMemory: { level: "low", variant: null },
      }),
    );
  } finally {
    tasks.set({ loaded: true, tasks: [] });
    sessions.set({ loaded: true, sessions: [] });
    chatStore.close();
  }
});

test("an OpenCode variant is a separate choice from Default and unknown", async () => {
  const state = workingChat({
    model: { provider: "stub", id: "stub-1", name: "Stub One" },
    models: [
      { provider: "stub", id: "stub-1", name: "Stub One", variants: ["balanced"] },
      {
        provider: "stub",
        id: "stub-2",
        name: "Stub Two",
        variants: ["balanced", "high", "Default"],
      },
    ],
    variant: "high",
    reasoning: null,
    reasoningLevels: [],
  });
  const capabilities = new Store<ChatCapabilitiesSnapshot>({
    loaded: true,
    failed: false,
    drivers: [
      {
        kind: "opencode",
        steer: true,
        followUp: true,
        approvals: true,
        modelSwitch: true,
        reasoningLevels: false,
        variants: true,
      },
    ],
  });
  const capabilityStore: ChatCapabilitiesStore = {
    subscribe: capabilities.subscribe,
    getSnapshot: capabilities.getSnapshot,
    retry: () => {},
    close: () => {},
  };
  const { client, real, tasks, sessions, setModel, chatStore, chatSession } = seededClient(
    state,
    undefined,
    capabilityStore,
    async () => ({ level: null, variant: { kind: "named", name: "balanced" } }),
  );
  const { repo } = await appWithProject(client);
  const project = await vi.waitFor(() => {
    const found = real.projects.getSnapshot().projects.find((each) => each.path === repo);
    if (found === undefined) throw new Error("the project is not in the list yet");
    return found;
  });
  await vi.waitFor(() => expect(real.sessions.getSnapshot().loaded).toBe(true));

  const task: Task = {
    id: "task-opencode-variant",
    projectId: project.id,
    title: "OpenCode variant",
    titleSource: "user",
    prompt: null,
    primarySessionId: chatSession,
    branch: "main",
    workspacePath: project.path,
    ownsWorktree: false,
    workspaceRevision: 0,
    state: "active",
    seenAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    createdAt: 1,
  };
  const session: Session = {
    id: chatSession,
    taskId: task.id,
    launchCwd: project.path,
    kind: "opencode",
    agentSessionId: "ses-seeded",
    terminalId: null,
    state: "running",
    status: null,
    label: null,
    launch: null,
    launchError: null,
    createdAt: 1,
  };
  try {
    tasks.set({ loaded: true, tasks: [task] });
    sessions.set({ loaded: true, sessions: [session] });

    await openSeededTask("OpenCode variant");
    await expect.element(page.getByRole("button", { name: "Variant High" })).toBeVisible();
    await page.getByRole("button", { name: "Model Stub One" }).click();
    const dialog = page.getByRole("dialog", { name: "Chat model" });
    await dialog.getByRole("option", { name: /Stub Two/ }).hover();
    const variant = page.getByRole("group", { name: "Variant options" });
    // Native Default and a custom variant whose own name is `Default` are different choices and
    // must not share one visible label or accessible name.
    await expect
      .element(variant.getByRole("button", { name: "Default", exact: true }))
      .toBeVisible();
    await expect
      .element(variant.getByRole("button", { name: "Default (Custom)", exact: true }))
      .toBeVisible();
    await expect.element(variant.getByRole("button", { name: /^Balanced/ })).toBeVisible();
    await expect
      .element(
        variant.getByRole("button", { name: /^Balanced/ }).getByRole("img", { name: "Remembered" }),
      )
      .toBeVisible();
    await variant.getByRole("button", { name: /^High/ }).click();
    await vi.waitFor(() =>
      expect(setModel).toHaveBeenCalledWith({
        sessionId: chatSession,
        model: { provider: "stub", id: "stub-2" },
        variant: { kind: "named", name: "high" },
      }),
    );

    // The custom entry requests the named overlay, not the native absence of one.
    await page.getByRole("button", { name: "Model Stub One" }).click();
    const second = page.getByRole("dialog", { name: "Chat model" });
    await second.getByRole("option", { name: /Stub Two/ }).hover();
    await page.getByRole("button", { name: "Default (Custom)", exact: true }).click();
    await vi.waitFor(() =>
      expect(setModel).toHaveBeenLastCalledWith({
        sessionId: chatSession,
        model: { provider: "stub", id: "stub-2" },
        variant: { kind: "named", name: "Default" },
      }),
    );

    await page.getByRole("button", { name: "Variant High" }).click();
    await page.getByRole("menuitemradio", { name: "Default", exact: true }).click();
    await vi.waitFor(() =>
      expect(setModel).toHaveBeenLastCalledWith({
        sessionId: chatSession,
        model: { provider: "stub", id: "stub-1" },
        variant: { kind: "default" },
      }),
    );
  } finally {
    tasks.set({ loaded: true, tasks: [] });
    sessions.set({ loaded: true, sessions: [] });
    chatStore.close();
  }
});

test("a failed driver check is Retry in the chat model picker, not a missing capability", async () => {
  const state = workingChat({
    model: { provider: "stub", id: "stub-1", name: "Stub One" },
    models: [
      { provider: "stub", id: "stub-1", name: "Stub One" },
      { provider: "stub", id: "stub-2", name: "Stub Two" },
    ],
    reasoning: "medium",
    reasoningLevels: ["off", "medium", "high"],
  });
  const capabilities = new Store<ChatCapabilitiesSnapshot>({
    loaded: false,
    failed: true,
    drivers: [],
  });
  const driver: ChatDriverCapabilities = {
    kind: "pi",
    steer: true,
    followUp: true,
    approvals: true,
    modelSwitch: true,
    reasoningLevels: true,
  };
  const retry = vi.fn<() => void>(() =>
    capabilities.set({ loaded: true, failed: false, drivers: [driver] }),
  );
  const capabilityStore: ChatCapabilitiesStore = {
    subscribe: capabilities.subscribe,
    getSnapshot: capabilities.getSnapshot,
    retry,
    close: () => {},
  };
  const { client, real, tasks, sessions, setModel, chatStore, chatSession } = seededClient(
    state,
    undefined,
    capabilityStore,
  );
  const { repo } = await appWithProject(client);
  const project = await vi.waitFor(() => {
    const found = real.projects.getSnapshot().projects.find((each) => each.path === repo);
    if (found === undefined) throw new Error("the project is not in the list yet");
    return found;
  });
  await vi.waitFor(() => expect(real.sessions.getSnapshot().loaded).toBe(true));

  const task: Task = {
    id: "task-chat-driver-retry",
    projectId: project.id,
    title: "Driver retry",
    titleSource: "user",
    prompt: null,
    primarySessionId: chatSession,
    branch: "main",
    workspacePath: project.path,
    ownsWorktree: false,
    workspaceRevision: 0,
    state: "active",
    seenAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    createdAt: 1,
  };
  const session: Session = {
    id: chatSession,
    taskId: task.id,
    launchCwd: "/tmp/workspace",
    kind: "pi",
    agentSessionId: "pi-seeded",
    terminalId: null,
    state: "running",
    status: null,
    label: null,
    launch: null,
    launchError: null,
    createdAt: 1,
  };
  const reason = "Could not check Chat availability.";

  try {
    tasks.set({ loaded: true, tasks: [task] });
    sessions.set({ loaded: true, sessions: [session] });

    await openSeededTask("Driver retry");
    await page.getByRole("button", { name: "Model Stub One" }).click();
    const dialog = page.getByRole("dialog", { name: "Chat model" });
    await expect.element(dialog.getByText(reason)).toBeVisible();
    const option = dialog.getByRole("option", { name: /Stub Two/ });
    await expect.element(option).toHaveAttribute("aria-disabled", "true");
    await option.click({ force: true });
    expect(setModel).not.toHaveBeenCalled();

    // Retry answers in place: the picker stays open and the same model becomes selectable.
    await dialog.getByRole("button", { name: "Retry", exact: true }).click();
    expect(retry).toHaveBeenCalledTimes(1);
    await expect.element(dialog.getByText(reason)).not.toBeInTheDocument();
    await expect.element(option).not.toHaveAttribute("aria-disabled", "true");
    await option.click();
    await vi.waitFor(() =>
      expect(setModel).toHaveBeenCalledExactlyOnceWith({
        sessionId: chatSession,
        model: { provider: "stub", id: "stub-2" },
      }),
    );
  } finally {
    tasks.set({ loaded: true, tasks: [] });
    sessions.set({ loaded: true, sessions: [] });
    chatStore.close();
  }
});

test("a failed driver check is Retry in the reasoning picker instead of a false unsupported answer", async () => {
  const state = workingChat({
    model: { provider: "stub", id: "stub-1", name: "Stub One" },
    models: [{ provider: "stub", id: "stub-1", name: "Stub One" }],
    reasoning: "medium",
    reasoningLevels: ["off", "medium", "high"],
  });
  const capabilities = new Store<ChatCapabilitiesSnapshot>({
    loaded: false,
    failed: true,
    drivers: [],
  });
  const driver: ChatDriverCapabilities = {
    kind: "pi",
    steer: true,
    followUp: true,
    approvals: true,
    modelSwitch: true,
    reasoningLevels: true,
  };
  const retry = vi.fn<() => void>(() =>
    capabilities.set({ loaded: true, failed: false, drivers: [driver] }),
  );
  const capabilityStore: ChatCapabilitiesStore = {
    subscribe: capabilities.subscribe,
    getSnapshot: capabilities.getSnapshot,
    retry,
    close: () => {},
  };
  const { client, real, tasks, sessions, setReasoning, chatStore, chatSession } = seededClient(
    state,
    undefined,
    capabilityStore,
  );
  const { repo } = await appWithProject(client);
  const project = await vi.waitFor(() => {
    const found = real.projects.getSnapshot().projects.find((each) => each.path === repo);
    if (found === undefined) throw new Error("the project is not in the list yet");
    return found;
  });
  await vi.waitFor(() => expect(real.sessions.getSnapshot().loaded).toBe(true));

  const task: Task = {
    id: "task-chat-reasoning-retry",
    projectId: project.id,
    title: "Reasoning retry",
    titleSource: "user",
    prompt: null,
    primarySessionId: chatSession,
    branch: "main",
    workspacePath: project.path,
    ownsWorktree: false,
    workspaceRevision: 0,
    state: "active",
    seenAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    createdAt: 1,
  };
  const session: Session = {
    id: chatSession,
    taskId: task.id,
    launchCwd: "/tmp/workspace",
    kind: "pi",
    agentSessionId: "pi-seeded",
    terminalId: null,
    state: "running",
    status: null,
    label: null,
    launch: null,
    launchError: null,
    createdAt: 1,
  };
  const reason = "Could not check Chat availability.";

  try {
    tasks.set({ loaded: true, tasks: [task] });
    sessions.set({ loaded: true, sessions: [session] });

    await openSeededTask("Reasoning retry");
    // The chooser owns the capability Retry; the composer's own menu only acts on known levels.
    await prefixShifted("m");
    const dialog = page.getByRole("dialog", { name: "Reasoning level" });
    await expect.element(dialog.getByText(reason)).toBeVisible();
    await expect
      .element(dialog.getByText("This agent does not support changing reasoning."))
      .not.toBeInTheDocument();

    // Retry restores the driver's own levels; choosing one is still the user's action.
    await dialog.getByRole("button", { name: "Retry", exact: true }).click();
    expect(retry).toHaveBeenCalledTimes(1);
    await expect.element(dialog.getByText(reason)).not.toBeInTheDocument();
    await page.getByRole("button", { name: "High", exact: true }).click();
    await vi.waitFor(() =>
      expect(setReasoning).toHaveBeenCalledExactlyOnceWith({
        sessionId: chatSession,
        level: "high",
      }),
    );
  } finally {
    tasks.set({ loaded: true, tasks: [] });
    sessions.set({ loaded: true, sessions: [] });
    chatStore.close();
  }
});

test("model level discovery shows loading, failure and recovery instead of waiting forever", async () => {
  const state = workingChat({
    model: { provider: "stub", id: "stub-1", name: "Stub One" },
    models: [
      { provider: "stub", id: "stub-1", name: "Stub One" },
      { provider: "stub", id: "stub-2", name: "Stub Two" },
    ],
    reasoning: "medium",
    reasoningLevels: ["off", "medium", "high"],
  });
  const capabilities = new Store<ChatCapabilitiesSnapshot>({
    loaded: true,
    failed: false,
    drivers: [
      {
        kind: "pi",
        steer: true,
        followUp: true,
        approvals: true,
        modelSwitch: true,
        modelRefresh: true,
        reasoningLevels: true,
      },
    ],
  });
  const { client, real, tasks, sessions, chatStore, chatState, chatSession, refreshModels } =
    seededClient(state, async () => undefined, {
      subscribe: capabilities.subscribe,
      getSnapshot: capabilities.getSnapshot,
      retry: () => {},
      close: () => {},
    });
  const { repo } = await appWithProject(client);
  const project = await vi.waitFor(() => {
    const found = real.projects.getSnapshot().projects.find((each) => each.path === repo);
    if (found === undefined) throw new Error("the project is not in the list yet");
    return found;
  });
  await vi.waitFor(() => expect(real.sessions.getSnapshot().loaded).toBe(true));

  const task: Task = {
    id: "task-chat-levels-pending",
    projectId: project.id,
    title: "Levels pending",
    titleSource: "user",
    prompt: null,
    primarySessionId: chatSession,
    branch: "main",
    workspacePath: project.path,
    ownsWorktree: false,
    workspaceRevision: 0,
    state: "active",
    seenAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    createdAt: 1,
  };
  const session: Session = {
    id: chatSession,
    taskId: task.id,
    launchCwd: "/tmp/workspace",
    kind: "pi",
    agentSessionId: "pi-seeded",
    terminalId: null,
    state: "running",
    status: null,
    label: null,
    launch: null,
    launchError: null,
    createdAt: 1,
  };

  try {
    tasks.set({ loaded: true, tasks: [task] });
    sessions.set({ loaded: true, sessions: [session] });

    await openSeededTask("Levels pending");
    await page.getByRole("button", { name: "Model Stub One" }).click();
    const dialog = page.getByRole("dialog", { name: "Chat model" });
    const thinking = page.getByRole("group", { name: "Thinking levels" });
    await userEvent.keyboard("{ArrowRight}");
    await expect.element(thinking).toBeVisible();
    chatState.set({
      ...chatState.getSnapshot(),
      sequence: 1,
      state: {
        ...state,
        model: { provider: "stub", id: "stub-2", name: "Stub Two" },
        reasoningLevels: [],
        reasoningStatus: "loading",
      },
    });
    await expect.element(thinking).toHaveAttribute("aria-busy", "true");
    await expect
      .element(page.getByRole("button", { name: "Medium", exact: true }))
      .not.toBeInTheDocument();

    chatState.set({
      ...chatState.getSnapshot(),
      sequence: 2,
      state: {
        ...state,
        model: { provider: "stub", id: "stub-2", name: "Stub Two" },
        reasoningLevels: [],
        reasoningStatus: "error",
      },
    });
    await expect.element(thinking).toMatchTextContent("Could not load reasoning levels.");
    expect(thinking.element().getAttribute("aria-busy")).toBeNull();

    chatState.set({
      ...chatState.getSnapshot(),
      sequence: 3,
      state: {
        ...state,
        model: { provider: "stub", id: "stub-2", name: "Stub Two" },
        reasoningLevels: ["off", "medium", "high"],
        reasoningStatus: "ready",
      },
    });
    await expect.element(page.getByRole("button", { name: "Medium", exact: true })).toBeVisible();
    expect(thinking.element().getAttribute("aria-busy")).toBeNull();

    chatState.set({
      ...chatState.getSnapshot(),
      sequence: 4,
      state: { ...state, modelsStatus: "error", reasoningStatus: "error" },
    });
    await expect.element(dialog).toMatchTextContent("Could not load the model list.");
    refreshModels.mockRejectedValueOnce(new Error("provider secret"));
    await dialog.getByRole("button", { name: "Retry" }).click();
    await vi.waitFor(() => expect(refreshModels).toHaveBeenCalledWith({ sessionId: chatSession }));
    await expect.element(dialog).not.toMatchTextContent("provider secret");

    chatState.set({
      ...chatState.getSnapshot(),
      sequence: 5,
      state: { ...state, modelsStatus: "ready", reasoningStatus: "ready" },
    });
    await expect.element(dialog).not.toMatchTextContent("Could not load the model list.");
    chatState.set({
      ...chatState.getSnapshot(),
      sequence: 6,
      state: { ...state, modelsStatus: "error", reasoningStatus: "error" },
    });
    await dialog.getByRole("button", { name: "Retry" }).click();
    await vi.waitFor(() => expect(refreshModels).toHaveBeenCalledTimes(2));
    chatState.set({
      ...chatState.getSnapshot(),
      sequence: 7,
      state: {
        ...state,
        modelsStatus: "ready",
        reasoningStatus: "error",
        models: [state.models[1]!],
      },
    });
    await expect.element(dialog).not.toMatchTextContent("Could not load the model list.");
    await expect
      .element(page.getByRole("group", { name: "Thinking levels" }))
      .toMatchTextContent("Could not load reasoning levels.");

    chatState.set({
      ...chatState.getSnapshot(),
      sequence: 8,
      state: {
        ...state,
        model: null,
        selection: { model: { provider: "stub", id: "stub-2" }, level: "high" },
        modelsStatus: "ready",
        reasoningStatus: "error",
        models: [{ ...state.models[1]!, reasoningLevels: ["medium", "high"] }],
      },
    });
    await expect.element(page.getByRole("button", { name: "High", exact: true })).toBeVisible();
    await expect
      .element(page.getByRole("group", { name: "Thinking levels" }))
      .not.toMatchTextContent("Could not load reasoning levels.");

    // A successful but incomplete live list omits the selected model: it stays named, the
    // composer's variant is not predicted as Default, and refresh is offered in place.
    chatState.set({
      ...chatState.getSnapshot(),
      sequence: 9,
      state: {
        ...state,
        model: null,
        selection: { model: { provider: "stub", id: "missing-model" }, level: null },
        modelsStatus: "ready",
        reasoningStatus: "ready",
        models: [state.models[1]!],
      },
    });
    await expect.element(dialog).toMatchTextContent("The selected model was not confirmed");
    await expect
      .element(page.getByRole("button", { name: "Default", exact: true }))
      .not.toBeInTheDocument();
    await dialog.getByRole("button", { name: "Retry" }).click();
    await vi.waitFor(() => expect(refreshModels).toHaveBeenCalledTimes(3));
  } finally {
    tasks.set({ loaded: true, tasks: [] });
    sessions.set({ loaded: true, sessions: [] });
    chatStore.close();
  }
});

test("an unavailable selected level is explained and does not read as the picker's choice", async () => {
  const state = workingChat({
    model: { provider: "stub", id: "stub-2", name: "Stub Two" },
    models: [
      {
        provider: "stub",
        id: "stub-2",
        name: "Stub Two",
        reasoningLevels: ["off", "medium", "high"],
      },
    ],
    reasoning: "medium",
    reasoningLevels: ["off", "medium", "high"],
    selection: { model: { provider: "stub", id: "stub-2" }, level: "max" },
    selectionIssue: { level: "max", reason: "unavailable" },
  });
  const { client, real, tasks, sessions, setReasoning, chatStore, chatSession } =
    seededClient(state);
  const { repo } = await appWithProject(client);
  const project = await vi.waitFor(() => {
    const found = real.projects.getSnapshot().projects.find((each) => each.path === repo);
    if (found === undefined) throw new Error("the project is not in the list yet");
    return found;
  });
  await vi.waitFor(() => expect(real.sessions.getSnapshot().loaded).toBe(true));

  const task: Task = {
    id: "task-chat-unavailable-level",
    projectId: project.id,
    title: "Unavailable level",
    titleSource: "user",
    prompt: null,
    primarySessionId: chatSession,
    branch: "main",
    workspacePath: project.path,
    workspaceRevision: 0,
    ownsWorktree: false,
    state: "active",
    seenAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    createdAt: 1,
  };
  const session: Session = {
    id: chatSession,
    taskId: task.id,
    launchCwd: project.path,
    kind: "pi",
    agentSessionId: "pi-seeded",
    terminalId: null,
    state: "running",
    status: null,
    label: null,
    launch: null,
    launchError: null,
    createdAt: 1,
  };

  try {
    tasks.set({ loaded: true, tasks: [task] });
    sessions.set({ loaded: true, sessions: [session] });

    await openSeededTask("Unavailable level");
    // The composer reports what the agent actually runs, not the stored request.
    await expect
      .element(page.getByRole("button", { name: "Reasoning Default (Medium)" }))
      .toBeVisible();
    await page.getByRole("textbox", { name: "Message" }).click();
    await prefixShifted("m");
    const dialog = page.getByRole("dialog", { name: "Reasoning level" });
    await expect.element(dialog).toBeVisible();
    // The reason lives in the level submenu, beside the model row it belongs to.
    await expect
      .element(page.getByRole("group", { name: "Thinking levels" }))
      .toMatchTextContent(
        "The selected thinking level is no longer available. Choose another level.",
      );
    for (const level of ["Off", "Medium", "High"]) {
      const option = page.getByRole("button", { name: level, exact: true });
      expect(option.element().getAttribute("aria-pressed")).toBe("false");
    }
    await page.getByRole("button", { name: "High", exact: true }).click();
    await vi.waitFor(() =>
      expect(setReasoning).toHaveBeenCalledExactlyOnceWith({
        sessionId: chatSession,
        level: "high",
      }),
    );
  } finally {
    tasks.set({ loaded: true, tasks: [] });
    sessions.set({ loaded: true, sessions: [] });
    chatStore.close();
  }
});

test("with no reported thinking levels, the composer level control is disabled", async () => {
  const { client, real, tasks, sessions, chatStore, chatSession } = seededClient(workingChat());
  const { repo } = await appWithProject(client);
  const project = await vi.waitFor(() => {
    const found = real.projects.getSnapshot().projects.find((each) => each.path === repo);
    if (found === undefined) throw new Error("the project is not in the list yet");
    return found;
  });
  await vi.waitFor(() => expect(real.sessions.getSnapshot().loaded).toBe(true));

  const task: Task = {
    id: "task-chat-empty-thinking",
    projectId: project.id,
    title: "Empty thinking",
    titleSource: "user",
    prompt: null,
    primarySessionId: chatSession,
    branch: "main",
    workspacePath: project.path,
    ownsWorktree: false,
    workspaceRevision: 0,
    state: "active",
    seenAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    createdAt: 1,
  };
  const session: Session = {
    id: chatSession,
    taskId: task.id,
    launchCwd: "/tmp/workspace",
    kind: "pi",
    agentSessionId: "pi-seeded",
    terminalId: null,
    state: "running",
    status: null,
    label: null,
    launch: null,
    launchError: null,
    createdAt: 1,
  };

  try {
    tasks.set({ loaded: true, tasks: [task] });
    sessions.set({ loaded: true, sessions: [session] });

    await openSeededTask("Empty thinking");
    const thinking = page.getByRole("button", { name: "Reasoning Unknown" });
    // A level menu with nothing to offer is disabled rather than opening an empty list.
    await expect.element(thinking).toBeDisabled();
    await expect.element(thinking).toHaveTextContent("Unknown");

    // The chord still opens the chooser; with no model row there is nowhere to hang a level card.
    await page.getByRole("textbox", { name: "Message" }).click();
    await prefixShifted("m");
    const levelDialog = page.getByRole("dialog", { name: "Reasoning level" });
    await expect.element(levelDialog).toBeVisible();
    await expect
      .element(page.getByRole("group", { name: "Thinking levels" }))
      .not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await expect.element(levelDialog).not.toBeInTheDocument();
  } finally {
    tasks.set({ loaded: true, tasks: [] });
    sessions.set({ loaded: true, sessions: [] });
    chatStore.close();
  }
});

test("a stopped chat names its stored next-turn model and falls back to the launch model", async () => {
  const state = workingChat({
    model: null,
    models: [],
    reasoning: null,
    reasoningLevels: [],
    selection: { model: { provider: "stub", id: "stub-1" }, level: null },
  });
  const { client, real, tasks, sessions, chatStore, chatState, chatSession } = seededClient(state);
  const { repo } = await appWithProject(client);
  const project = await vi.waitFor(() => {
    const found = real.projects.getSnapshot().projects.find((each) => each.path === repo);
    if (found === undefined) throw new Error("the project is not in the list yet");
    return found;
  });
  await vi.waitFor(() => expect(real.sessions.getSnapshot().loaded).toBe(true));

  // The model catalog resolves a task on the server, so this stopped chat's task is real.
  const task = await client.connection.api.tasks.create({
    projectId: project.id,
    title: "Stopped model",
    workspace: { type: "main-worktree" },
  });
  const session: Session = {
    id: chatSession,
    taskId: task.id,
    launchCwd: "/tmp/workspace",
    kind: "pi",
    agentSessionId: "pi-seeded",
    terminalId: null,
    state: "stopped",
    status: null,
    label: null,
    launch: null,
    launchError: null,
    createdAt: 1,
  };

  try {
    tasks.set({ loaded: true, tasks: [task] });
    sessions.set({ loaded: true, sessions: [session] });

    await openSeededTask("Stopped model");
    const form = page.getByRole("form", { name: "Chat message" });
    await expect.element(form.getByText("Stub One", { exact: true })).toBeVisible();
    await expect.element(form.getByText("Default", { exact: true })).toBeVisible();
    expect(form.element().textContent).not.toContain("stub-1");
    expect(form.element().textContent).not.toContain("Choose model");

    chatState.set({
      ...chatState.getSnapshot(),
      state: { ...chatState.getSnapshot().state, selection: null },
    });
    sessions.set({
      loaded: true,
      sessions: [
        {
          ...session,
          launch: {
            kind: "pi",
            profile: null,
            model: null,
            provider: null,
            expectedModel: { provider: "stub", id: "stub-2" },
            env: [],
          },
        },
      ],
    });
    await expect.element(form.getByText("Stub Two", { exact: true })).toBeVisible();
    expect(form.element().textContent).not.toContain("stub-2");
  } finally {
    tasks.set({ loaded: true, tasks: [] });
    sessions.set({ loaded: true, sessions: [] });
    chatStore.close();
  }
});

test("a refused model keeps the chooser open with a sentence, not the RPC code", async () => {
  const state = workingChat({
    model: { provider: "stub", id: "stub-1", name: "Stub One" },
    models: [
      { provider: "stub", id: "stub-1", name: "Stub One" },
      { provider: "stub", id: "stub-2", name: "Stub Two" },
    ],
    reasoning: "medium",
    reasoningLevels: ["off", "medium", "high"],
  });
  const { client, real, tasks, sessions, chatStore, chatSession } = seededClient(
    state,
    async () => {
      throw new ORPCError("CHAT_MODEL_UNSUPPORTED", {
        defined: true,
        data: { model: { provider: "stub", id: "stub-2" } },
      });
    },
  );
  const { repo } = await appWithProject(client);
  const project = await vi.waitFor(() => {
    const found = real.projects.getSnapshot().projects.find((each) => each.path === repo);
    if (found === undefined) throw new Error("the project is not in the list yet");
    return found;
  });
  await vi.waitFor(() => expect(real.sessions.getSnapshot().loaded).toBe(true));

  const task: Task = {
    id: "task-chat-refused",
    projectId: project.id,
    title: "Refused model",
    titleSource: "user",
    prompt: null,
    primarySessionId: chatSession,
    branch: "main",
    workspacePath: project.path,
    ownsWorktree: false,
    workspaceRevision: 0,
    state: "active",
    seenAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    createdAt: 1,
  };
  const session: Session = {
    id: chatSession,
    taskId: task.id,
    launchCwd: "/tmp/workspace",
    kind: "pi",
    agentSessionId: "pi-seeded",
    terminalId: null,
    state: "running",
    status: null,
    label: null,
    launch: null,
    launchError: null,
    createdAt: 1,
  };

  try {
    tasks.set({ loaded: true, tasks: [task] });
    sessions.set({ loaded: true, sessions: [session] });

    await openSeededTask("Refused model");
    await page.getByRole("button", { name: "Model Stub One" }).click();
    const dialog = page.getByRole("dialog", { name: "Chat model" });
    await expect.element(dialog).toBeVisible();
    await dialog.getByRole("option", { name: /Stub Two/ }).click();

    // The server's data, in a sentence: the list stays open so the user can pick another model.
    await expect.element(dialog).toBeVisible();
    await expect.element(dialog).toMatchTextContent("does not offer the model stub-2");
    await expect.element(dialog).not.toMatchTextContent("CHAT_MODEL_UNSUPPORTED");
  } finally {
    tasks.set({ loaded: true, tasks: [] });
    sessions.set({ loaded: true, sessions: [] });
    chatStore.close();
  }
});
