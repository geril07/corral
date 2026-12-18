import type { CorralClient } from "@corral/client/corral-client";
import { Store } from "@corral/client/store";
import type { ConnectionState } from "@corral/client/connection-state";
import type { ChatSendMode, FileSearchEntry, FileSearchOutput } from "@corral/protocol/rpc";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { cleanup, render } from "vitest-browser-react";
import { expectPromptValue } from "../../../test/prompt-value.ts";
import { recorded, scriptedChat, workingChat } from "../../../test/recorded-chat.ts";
import { ChatViewHarness as ChatView } from "../../../test/chat-view-harness.tsx";
import { ToastProvider } from "../../common/ui/index.ts";
import { CorralClientProvider } from "../connection/index.ts";
import type { ChatFiles } from "./local-links.tsx";
import type { ChatStreamMessage } from "@corral/protocol/chat";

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

function fakeClient(options: { features?: readonly string[] } = {}) {
  const connection = new Store<ConnectionState>({ status: "connected" });
  const info = vi.fn<
    () => Promise<{ serverId: string; protocolVersion: number; features: readonly string[] }>
  >(async () => ({
    serverId: "test",
    protocolVersion: 1,
    features: options.features ?? ["files.search.v1"],
  }));
  const search = vi.fn<(input: { query: string }) => Promise<FileSearchOutput>>(async () => ({
    entries: [...ENTRIES],
    truncated: false,
  }));
  const client = {
    connection: {
      state: connection,
      api: {
        server: { info },
        files: { search },
      },
    },
  } as unknown as CorralClient;
  return { client, info, search };
}

async function renderChat(
  client: CorralClient,
  messages: readonly ChatStreamMessage[] = recorded([]),
) {
  const script = scriptedChat(messages);
  chats.push(script);
  const sent: Array<{ text: string; mode: ChatSendMode }> = [];
  const screen = await render(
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
          />
        </div>
      </ToastProvider>
    </CorralClientProvider>,
  );
  await vi.waitFor(() => expect(script.store.getSnapshot().loaded).toBe(true));
  return { ...screen, script, sent };
}

const composer = () => page.getByRole("textbox", { name: "Message" });
const filesMenu = () => page.getByRole("listbox", { name: "Files" });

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
