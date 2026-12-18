import type { CorralClient } from "@corral/client/corral-client";
import { Store } from "@corral/client/store";
import type { ConnectionState } from "@corral/client/connection-state";
import type {
  AgentCommandItem,
  AgentSkillItem,
  ChatDriverCapabilities,
  ChatStreamMessage,
} from "@corral/protocol/chat";
import { COMPOSER_COMMANDS, type CommandsCatalog } from "@corral/protocol/models";
import type { ChatSendMode, FileSearchEntry, FileSearchOutput } from "@corral/protocol/rpc";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { cleanup, render } from "vitest-browser-react";
import { expectPromptValue } from "../../../test/prompt-value.ts";
import { IDLE_CHAT, recorded, scriptedChat, workingChat } from "../../../test/recorded-chat.ts";
import { ChatViewHarness as ChatView } from "../../../test/chat-view-harness.tsx";
import { ToastProvider } from "../../common/ui/index.ts";
import { CorralClientProvider } from "../connection/index.ts";
import type { ChatViewProps } from "./chat-view.tsx";
import type { ChatFiles } from "./local-links.tsx";

const NO_FILES: ChatFiles = {
  resolve: async () => [],
  read: async () => {
    throw new Error("no file reads in this test");
  },
  open: async () => undefined,
};

const ENTRIES: readonly FileSearchEntry[] = [
  {
    path: "apps/web/src/modules/chat/chat-attachments.tsx",
    name: "chat-attachments.tsx",
    kind: "file",
  },
  {
    path: "apps/web/src/modules/chat/chat-prompt.tsx",
    name: "chat-prompt.tsx",
    kind: "file",
  },
];

const chats: Array<ReturnType<typeof scriptedChat>> = [];
afterEach(async () => {
  await cleanup();
  for (const chat of chats.splice(0)) chat.close();
});

const COMMANDS: readonly AgentCommandItem[] = [
  { name: "review", description: "Review pending changes", argumentHint: "[scope]" },
  { name: "compact", description: "Compact conversation history" },
];

const SKILLS: readonly AgentSkillItem[] = [
  {
    name: "review-pr",
    displayName: "PR Review",
    description: "Review a pull request",
    scope: "project",
  },
  {
    name: "deploy",
    displayName: "deploy",
    description: "Ship release",
    scope: "user",
  },
];

const PI_CAPS: ChatDriverCapabilities = {
  kind: "pi",
  steer: true,
  followUp: true,
  approvals: true,
  modelSwitch: true,
  reasoningLevels: true,
  slashCommands: true,
  skills: true,
};

const CLAUDE_CAPS: ChatDriverCapabilities = {
  kind: "claude",
  steer: true,
  followUp: true,
  approvals: true,
  modelSwitch: true,
  reasoningLevels: true,
  slashCommands: true,
  skills: true,
};

const ACP_CAPS: ChatDriverCapabilities = {
  kind: "acp",
  steer: true,
  followUp: true,
  approvals: true,
  modelSwitch: true,
  reasoningLevels: true,
  slashCommands: true,
  skills: false,
};

function fakeClient(
  options: {
    features?: readonly string[];
    drivers?: readonly ChatDriverCapabilities[];
    commandsCatalog?: (input: {
      scope: { kind: string; profileId: string | null };
      context: { projectId?: string; taskId?: string };
      interim?: boolean;
      refresh?: boolean;
    }) => Promise<CommandsCatalog>;
  } = {},
) {
  const connection = new Store<ConnectionState>({ status: "connected" });
  const capabilities = new Store({
    loaded: true,
    failed: false,
    drivers: options.drivers ?? [PI_CAPS, CLAUDE_CAPS, ACP_CAPS],
  });
  const info = vi.fn<
    () => Promise<{ serverId: string; protocolVersion: number; features: readonly string[] }>
  >(async () => ({
    serverId: "test",
    protocolVersion: 1,
    features: options.features ?? ["files.search.v1", COMPOSER_COMMANDS],
  }));
  const search = vi.fn<(input: { query: string }) => Promise<FileSearchOutput>>(async () => ({
    entries: [...ENTRIES],
    truncated: false,
  }));
  const commandsCatalog = vi.fn<
    (input: {
      scope: { kind: string; profileId: string | null };
      context: { projectId?: string; taskId?: string };
      interim?: boolean;
      refresh?: boolean;
    }) => Promise<CommandsCatalog>
  >(
    options.commandsCatalog ??
      (async () => ({
        status: "ready" as const,
        fetchedAt: Date.now(),
        message: null,
        commands: [...COMMANDS],
        skills: [...SKILLS],
      })),
  );
  const emptyTasks = new Store({ loaded: true, tasks: [] });
  const emptyProjects = new Store({ loaded: true, projects: [] });
  const emptyConfig = new Store({
    loaded: true,
    profiles: [],
    config: { agents: { claude: {}, opencode: {}, pi: {}, antigravity: {}, acp: {} } },
  });
  const modelCatalog = vi.fn<
    () => Promise<{ models: []; status: "ready"; fetchedAt: null; message: null }>
  >(async () => ({ models: [], status: "ready", fetchedAt: null, message: null }));
  const client = {
    chatCapabilities: capabilities,
    tasks: { subscribe: emptyTasks.subscribe, getSnapshot: emptyTasks.getSnapshot },
    projects: { subscribe: emptyProjects.subscribe, getSnapshot: emptyProjects.getSnapshot },
    config: { subscribe: emptyConfig.subscribe, getSnapshot: emptyConfig.getSnapshot },
    connection: {
      state: connection,
      api: {
        server: { info },
        files: { search },
        models: { catalog: modelCatalog },
        chat: { commandsCatalog },
      },
    },
  } as unknown as CorralClient;
  return { client, info, search, commandsCatalog, capabilities };
}

async function renderChat(
  client: CorralClient,
  messages: readonly ChatStreamMessage[] = recorded([]),
  overrides: Partial<ChatViewProps> = {},
) {
  const script = scriptedChat(messages);
  chats.push(script);
  const sent: Array<{ text: string; mode: ChatSendMode }> = [];
  const view = (nextOverrides: Partial<ChatViewProps> = overrides) => (
    <CorralClientProvider client={client}>
      <ToastProvider>
        <div className="h-screen w-full">
          <ChatView
            store={script.store}
            agent="pi"
            followUp
            files={NO_FILES}
            onSend={async (text, mode) => {
              sent.push({ text, mode });
            }}
            onAbort={async () => undefined}
            onRespond={async () => ({ status: "answered" })}
            onChangeModel={() => undefined}
            onChangeReasoning={() => undefined}
            {...nextOverrides}
          />
        </div>
      </ToastProvider>
    </CorralClientProvider>
  );
  const screen = await render(view());
  await vi.waitFor(() => expect(script.store.getSnapshot().loaded).toBe(true));
  return {
    ...screen,
    script,
    sent,
    rerenderWith: (next: Partial<ChatViewProps>) => screen.rerender(view(next)),
  };
}

const composer = () => page.getByRole("textbox", { name: "Message" });
const filesMenu = () => page.getByRole("listbox", { name: "Files" });
const commandsMenu = () => page.getByRole("listbox", { name: "Commands" });
const skillsMenu = () => page.getByRole("listbox", { name: "Skills" });

test("typing @chatt navigates results and Enter inserts an inline chip without sending", async () => {
  const { client, info, search } = fakeClient();
  const chat = await renderChat(client);
  await vi.waitFor(() => expect(info).toHaveBeenCalled());
  const field = composer();
  await field.click();
  await userEvent.keyboard("@chatt");

  await expect.element(filesMenu()).toBeVisible();
  await vi.waitFor(() =>
    expect(search).toHaveBeenCalledWith(
      expect.objectContaining({ scope: { sessionId: "chat" }, query: "chatt" }),
      expect.anything(),
    ),
  );
  const options = filesMenu().getByRole("option");
  await expect.poll(() => options.elements().length).toBe(2);
  expect(options.elements()[0]?.getAttribute("aria-label")).toBe("chat-attachments.tsx");
  expect(options.elements()[0]?.textContent).toContain("apps/web/src/modules/chat");
  expect(options.elements()[1]?.getAttribute("aria-selected")).toBe("false");

  await userEvent.keyboard("{ArrowDown}");
  await expect.poll(() => options.elements()[1]?.getAttribute("aria-selected")).toBe("true");
  await userEvent.keyboard("{ArrowUp}");
  await expect.poll(() => options.elements()[0]?.getAttribute("aria-selected")).toBe("true");

  await userEvent.keyboard("{Enter}");
  await expect.element(filesMenu()).not.toBeInTheDocument();
  await expectPromptValue(
    field,
    "[chat-attachments.tsx](apps/web/src/modules/chat/chat-attachments.tsx) ",
  );
  expect(field.element().querySelector('[data-prompt-chip="file"]')?.textContent).toBe(
    "chat-attachments.tsx",
  );
  expect(chat.sent).toEqual([]);
  await expect.element(field).toHaveFocus();
});

test("Tab accepts the highlighted entry and inserts a chip", async () => {
  const { client } = fakeClient();
  const chat = await renderChat(client);
  const field = composer();
  await field.click();
  await userEvent.keyboard("@chat");
  await expect.element(filesMenu()).toBeVisible();
  await expect.poll(() => filesMenu().getByRole("option").elements().length).toBe(2);

  await userEvent.keyboard("{Tab}");
  await expect.element(filesMenu()).not.toBeInTheDocument();
  await expectPromptValue(
    field,
    "[chat-attachments.tsx](apps/web/src/modules/chat/chat-attachments.tsx) ",
  );
  expect(chat.sent).toEqual([]);
});

test("Escape closes only the autocomplete menu before the steer choice", async () => {
  const { client } = fakeClient();
  const a = { provider: "stub", id: "a", name: "A" };
  const b = { provider: "stub", id: "b", name: "B" };
  const chat = await renderChat(
    client,
    recorded([], {
      state: workingChat({
        model: a,
        models: [a, b],
        reasoning: "high",
        selection: { model: b, level: null },
      }),
    }),
  );
  const field = composer();
  await field.click();
  await userEvent.keyboard("Change @chat");
  await expect.element(filesMenu()).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(filesMenu()).not.toBeInTheDocument();

  await userEvent.keyboard("{Enter}");
  const choice = page.getByRole("group", { name: "Steer choice" });
  await expect.element(choice).toBeVisible();
  expect(chat.sent).toEqual([]);

  // Moving the caret inside the dismissed mention reopens the menu without editing the draft,
  // so the steer choice is still open when the menu's Escape arrives.
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(filesMenu()).toBeVisible();
  await expect.element(choice).toBeVisible();

  await userEvent.keyboard("{Escape}");
  await expect.element(filesMenu()).not.toBeInTheDocument();
  await expect.element(choice).toBeVisible();
  await expectPromptValue(field, "Change @chat");

  await userEvent.keyboard("{Escape}");
  await expect.element(choice).not.toBeInTheDocument();
  await expectPromptValue(field, "Change @chat");
});

test("emails and line references never open or query the file menu", async () => {
  const { client, search } = fakeClient();
  await renderChat(client);
  const field = composer();
  await field.click();
  await userEvent.keyboard("user@example.com @app.ts:42 @table.tsx:266-271");
  await new Promise((resolve) => setTimeout(resolve, 200));
  await expect.element(filesMenu()).not.toBeInTheDocument();
  expect(search).not.toHaveBeenCalled();
});

test("a server without files.search.v1 keeps @ inactive without calling files.search", async () => {
  const { client, info, search } = fakeClient({ features: [] });
  await renderChat(client);
  await vi.waitFor(() => expect(info).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 0));
  const field = composer();
  await field.click();
  await userEvent.keyboard("@chatt");
  await new Promise((resolve) => setTimeout(resolve, 200));
  await expect.element(filesMenu()).not.toBeInTheDocument();
  expect(search).not.toHaveBeenCalled();
});

test("IME composition never opens or queries the file menu", async () => {
  const { client, search } = fakeClient();
  await renderChat(client);
  const field = composer();
  await field.click();
  const element = field.element();
  element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  await userEvent.keyboard("@chat");
  await new Promise((resolve) => setTimeout(resolve, 200));
  await expect.element(filesMenu()).not.toBeInTheDocument();
  expect(search).not.toHaveBeenCalled();
  element.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
});

test("/ at prompt start lists commands with hint and description and inserts without sending", async () => {
  const { client, commandsCatalog } = fakeClient();
  const chat = await renderChat(
    client,
    recorded([], {
      state: { ...IDLE_CHAT, commands: [...COMMANDS], skills: [...SKILLS] },
    }),
  );
  const field = composer();
  await field.click();
  await userEvent.keyboard("/re");

  await expect.element(commandsMenu()).toBeVisible();
  const option = commandsMenu().getByRole("option", { name: "/review" });
  await expect.element(option).toBeVisible();
  expect(option.element().textContent).toContain("[scope]");
  expect(option.element().textContent).toContain("Review pending changes");
  // Live state satisfied both commands and skills, so no cold RPC is needed.
  expect(commandsCatalog).not.toHaveBeenCalled();

  await userEvent.keyboard("{Enter}");
  await expect.element(commandsMenu()).not.toBeInTheDocument();
  await expectPromptValue(field, "/review ");
  expect(chat.sent).toEqual([]);
  await expect.element(field).toHaveFocus();
});

test("mid-text /, /src/a.ts, and $5 never open command or skill menus", async () => {
  const { client } = fakeClient();
  await renderChat(
    client,
    recorded([], {
      state: { ...IDLE_CHAT, commands: [...COMMANDS], skills: [...SKILLS] },
    }),
  );
  const field = composer();
  await field.click();
  await userEvent.keyboard("Check /rev and /src/a.ts for $5");
  await new Promise((resolve) => setTimeout(resolve, 150));
  await expect.element(commandsMenu()).not.toBeInTheDocument();
  await expect.element(skillsMenu()).not.toBeInTheDocument();
});

test("$ lists skills, inserts a skill chip without sending, and chips sent messages", async () => {
  const { client } = fakeClient();
  const chat = await renderChat(
    client,
    recorded([], {
      state: { ...IDLE_CHAT, commands: [...COMMANDS], skills: [...SKILLS] },
      items: [{ kind: "user-message", id: "u1", text: "Please run $review-pr and skip $unknown" }],
    }),
  );
  const sentArticle = page.getByRole("article", { name: "Your message" }).element();
  expect(sentArticle.querySelectorAll('[data-kind="skill"]')).toHaveLength(1);
  expect(sentArticle.querySelector('[data-kind="skill"]')?.textContent).toBe("$review-pr");

  const field = composer();
  await field.click();
  await userEvent.keyboard("Use $rev");

  await expect.element(skillsMenu()).toBeVisible();
  const option = skillsMenu().getByRole("option", { name: "$review-pr" });
  await expect.element(option).toBeVisible();
  expect(option.element().textContent).toContain("PR Review");
  expect(option.element().textContent).toContain("project");
  expect(option.element().textContent).toContain("Review a pull request");

  await userEvent.keyboard("{Tab}");
  await expect.element(skillsMenu()).not.toBeInTheDocument();
  await expectPromptValue(field, "Use $review-pr ");
  expect(field.element().querySelector('[data-prompt-chip="skill"]')?.textContent).toBe(
    "$review-pr",
  );
  expect(chat.sent).toEqual([]);
});

test("cold stopped chat loads commands and skills via chat.commandsCatalog with interim", async () => {
  const { client, commandsCatalog } = fakeClient();
  await renderChat(client, recorded([], { state: IDLE_CHAT }), {
    stopped: {},
    modelContext: { taskId: "task-1" },
    catalogProfileId: "pi-work",
    catalogProfileRevision: "rev-1",
  });

  await vi.waitFor(() =>
    expect(commandsCatalog).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: { kind: "pi", profileId: "pi-work" },
        context: { taskId: "task-1" },
        expectedProfileRevision: "rev-1",
        interim: true,
      }),
    ),
  );
  const field = composer();
  await field.click();
  await userEvent.keyboard("$dep");
  await expect.element(skillsMenu()).toBeVisible();
  await expect.element(skillsMenu().getByRole("option", { name: "$deploy" })).toBeVisible();
});

test("live session updates refresh open command menu and reconcile skill chips", async () => {
  const { client } = fakeClient();
  const chat = await renderChat(
    client,
    recorded([], {
      state: {
        ...IDLE_CHAT,
        commands: [{ name: "alpha", description: "Old command" }],
        skills: [{ name: "review-pr", description: "Review" }],
      },
    }),
  );
  const field = composer();
  await field.click();
  await userEvent.keyboard("Run $review-pr ");
  expect(field.element().querySelector('[data-prompt-chip="skill"]')?.textContent).toBe(
    "$review-pr",
  );

  // Push live state removing review-pr and adding live-only command.
  chat.script.push({
    type: "event",
    sequence: 1,
    event: {
      type: "state",
      state: {
        ...IDLE_CHAT,
        commands: [{ name: "live-cmd", description: "Added live" }],
        skills: [{ name: "new-skill", description: "Fresh" }],
      },
    },
  });

  await vi.waitFor(() =>
    expect(field.element().querySelector('[data-prompt-chip="skill"]')).toBeNull(),
  );
  await expectPromptValue(field, "Run $review-pr ");

  await field.fill("");
  await field.click();
  await userEvent.keyboard("/live");
  await expect.element(commandsMenu()).toBeVisible();
  await expect.element(commandsMenu().getByRole("option", { name: "/live-cmd" })).toBeVisible();
});

test("staging a provider switch refreshes skills from target catalog and reconciles chips", async () => {
  const { client, commandsCatalog } = fakeClient({
    commandsCatalog: async (input) => {
      if (input.scope.kind === "claude") {
        return {
          status: "ready",
          fetchedAt: Date.now(),
          message: null,
          commands: [{ name: "claude-cmd", description: "Claude command" }],
          skills: [{ name: "claude-only", description: "Only in Claude", scope: "user" }],
        };
      }
      return {
        status: "ready",
        fetchedAt: Date.now(),
        message: null,
        commands: [...COMMANDS],
        skills: [...SKILLS],
      };
    },
  });

  const chat = await renderChat(
    client,
    recorded([], {
      state: { ...IDLE_CHAT, commands: [...COMMANDS], skills: [...SKILLS] },
      items: [{ kind: "user-message", id: "u1", text: "Try $review-pr and $claude-only" }],
    }),
  );
  const field = composer();
  await field.click();
  await userEvent.keyboard("Use $review-pr ");
  expect(field.element().querySelector('[data-prompt-chip="skill"]')?.textContent).toBe(
    "$review-pr",
  );
  const article = page.getByRole("article", { name: "Your message" }).element();
  expect(
    Array.from(article.querySelectorAll('[data-kind="skill"]')).map((node) => node.textContent),
  ).toEqual(["$review-pr"]);

  await chat.rerenderWith({
    stagedSwitch: {
      key: "profile:claude-pro",
      label: "Claude",
      target: {
        kind: "claude",
        profileId: "claude-pro",
        profileRevision: "rev-2",
        model: null,
        level: null,
      },
    },
  });

  await vi.waitFor(() =>
    expect(commandsCatalog).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: { kind: "claude", profileId: "claude-pro" },
        expectedProfileRevision: "rev-2",
      }),
    ),
  );
  await vi.waitFor(() =>
    expect(
      Array.from(article.querySelectorAll('[data-kind="skill"]')).map((node) => node.textContent),
    ).toEqual(["$claude-only"]),
  );
  expect(field.element().querySelector('[data-prompt-chip="skill"]')).toBeNull();
});

test("generic acp shows live / commands, skips cold catalog, and never opens $", async () => {
  const { client, commandsCatalog } = fakeClient();
  await renderChat(
    client,
    recorded([], {
      state: {
        ...IDLE_CHAT,
        commands: [{ name: "acp-help", description: "Live ACP command" }],
        skills: [{ name: "should-ignore", description: "Must not show" }],
      },
    }),
    { agent: "acp" },
  );

  const field = composer();
  await field.click();
  await userEvent.keyboard("/acp");
  await expect.element(commandsMenu()).toBeVisible();
  await expect.element(commandsMenu().getByRole("option", { name: "/acp-help" })).toBeVisible();
  await userEvent.keyboard("{Escape}");

  await field.fill("");
  await userEvent.keyboard("$should");
  await new Promise((resolve) => setTimeout(resolve, 150));
  await expect.element(skillsMenu()).not.toBeInTheDocument();
  expect(commandsCatalog).not.toHaveBeenCalled();
});

test("a server without composer.commands.v1 degrades cleanly without calling commandsCatalog", async () => {
  const { client, info, commandsCatalog } = fakeClient({ features: ["files.search.v1"] });
  await renderChat(client, recorded([], { state: IDLE_CHAT }), { stopped: {} });
  await vi.waitFor(() => expect(info).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 50));

  const field = composer();
  await field.click();
  await userEvent.keyboard("/rev");
  await new Promise((resolve) => setTimeout(resolve, 150));
  await expect.element(commandsMenu()).not.toBeInTheDocument();
  expect(commandsCatalog).not.toHaveBeenCalled();
});
