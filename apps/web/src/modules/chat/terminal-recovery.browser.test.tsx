import type { ChatStoreSnapshot } from "@corral/client/chat-state";
import type { CorralClient } from "@corral/client/corral-client";
import { Store } from "@corral/client/store";
import type { Session } from "@corral/protocol/rpc";
import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { IDLE_CHAT } from "../../../test/recorded-chat.ts";
import { ToastProvider } from "../../common/ui/index.ts";
// oxlint-disable-next-line eslint/no-restricted-imports -- Exercise the workspace draft owner with this view.
import { useChatDrafts } from "../shell/use-chat-drafts.ts";
import { chatTranscriptStore } from "./chat-transcript.ts";
import { terminalRecovery } from "./terminal-chat-recovery.ts";
import { TerminalChatView } from "./terminal-chat-view.tsx";

test("uncertain text stays local to its target and can be copied, discarded and undone", async () => {
  const state = new Store<ChatStoreSnapshot>({
    loaded: true,
    live: true,
    epoch: "test",
    sequence: 0,
    state: { ...IDLE_CHAT, terminalBinding: "A", externalInputRequired: false },
    items: [],
    hasOlder: false,
    oldestSeq: null,
    loadingOlder: false,
    failure: null,
    subagents: [],
  });
  let rejectSend: (error: Error) => void = () => {};
  const send = vi.fn<() => Promise<void>>(
    () =>
      new Promise<void>((_resolve, reject) => {
        rejectSend = reject;
      }),
  );
  const chat = { subscribe: state.subscribe, getSnapshot: state.getSnapshot, close: () => {} };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The view uses only these client methods.
  const client = {
    openTerminalChat: () => chat,
    connection: { api: { terminalChat: { send } } },
  } as unknown as CorralClient;
  const session: Session = {
    id: "recovery-test",
    taskId: "task",
    launchCwd: "/",
    kind: "opencode",
    view: "terminal",
    agentSessionId: null,
    terminalId: null,
    state: "running",
    status: null,
    label: null,
    launch: null,
    launchError: null,
    createdAt: 1,
  };
  const memory = chatTranscriptStore();
  const submissions = {
    add: (...args: Parameters<typeof terminalRecovery.addAttempt>) =>
      terminalRecovery.addAttempt(...args),
    update: (...args: Parameters<typeof terminalRecovery.updateAttempt>) =>
      terminalRecovery.updateAttempt(...args),
    remove: (id: string) => terminalRecovery.remove(id),
  };
  function Harness() {
    const draft = useChatDrafts();
    return (
      <ToastProvider>
        <div className="h-full">
          <TerminalChatView
            client={client}
            session={session}
            draft={draft}
            memory={memory}
            autoFocus={false}
            submissionActions={submissions}
            files={{
              resolve: async () => [],
              read: async () => {
                throw new Error("unused");
              },
              open: async () => {},
            }}
          />
        </div>
      </ToastProvider>
    );
  }
  let screen = await render(<Harness />);
  screen.container.style.height = "600px";
  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.fill("draft before remount");
  await screen.unmount();
  screen = await render(<Harness />);
  screen.container.style.height = "600px";
  await expect.element(composer).toHaveValue("draft before remount");
  const setItem = window.localStorage.setItem.bind(window.localStorage);
  const failRecovery = vi.spyOn(Storage.prototype, "setItem").mockImplementation((key, value) => {
    if (key.startsWith("corral.terminal-chat-recovery.v2:")) throw new Error("quota");
    setItem(key, value);
  });
  await composer.click();
  await userEvent.keyboard("{Enter}");
  await expect
    .element(
      page.getByText(
        "Message not sent. Recovery storage is unavailable; copy your draft before continuing.",
      ),
    )
    .toBeVisible();
  expect(send).not.toHaveBeenCalled();
  await expect.element(composer).toHaveValue("draft before remount");
  failRecovery.mockRestore();
  await composer.fill("uncertain text");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => send.mock.calls.length).toBe(1);
  await composer.fill("newer draft");
  rejectSend(new Error("lost reply"));
  await expect.element(page.getByText("Not confirmed", { exact: true })).toBeVisible();
  await expect.element(composer).toHaveValue("newer draft");
  const log = page.getByRole("log", { name: "Chat transcript" });
  await expect
    .element(log.getByRole("article", { name: "Unconfirmed message" }))
    .toHaveTextContent("uncertain text");
  state.set({
    ...state.getSnapshot(),
    items: [{ kind: "user-message", id: "other", text: "uncertain text" }],
  });
  await expect.element(page.getByText("Not confirmed", { exact: true })).toBeVisible();
  const details = page.getByRole("button", { name: "Details" });
  await details.click();
  await expect
    .element(page.getByText("Not confirmed. Check the terminal before sending again."))
    .toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect
    .element(page.getByText("Not confirmed. Check the terminal before sending again."))
    .not.toBeInTheDocument();
  details.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect
    .element(page.getByText("Not confirmed. Check the terminal before sending again."))
    .toBeVisible();
  await composer.click();
  await expect
    .element(page.getByText("Not confirmed. Check the terminal before sending again."))
    .not.toBeInTheDocument();
  await details.click();
  const copied = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  await page.getByRole("button", { name: "Copy" }).click();
  expect(copied).toHaveBeenCalledWith("uncertain text");
  await page.getByRole("button", { name: "Discard" }).click();
  await expect.element(page.getByText("Message discarded")).toBeVisible();
  await expect.element(page.getByText("Not confirmed", { exact: true })).not.toBeInTheDocument();
  // A discard leaves no value behind, so no other tab can revive it.
  expect(
    Object.keys(window.localStorage).filter(
      (key) => window.localStorage.getItem(key) === '{"deleted":true}',
    ),
  ).toEqual([]);
  await page.getByRole("button", { name: "Undo" }).click();
  await expect.element(page.getByText("Not confirmed", { exact: true })).toBeVisible();
  state.set({
    ...state.getSnapshot(),
    state: { ...state.getSnapshot().state, terminalBinding: "B" },
    items: [],
  });
  await expect
    .element(page.getByText("Saved text from another conversation").first())
    .toBeVisible();
  expect(page.getByRole("article", { name: "Unconfirmed message" }).elements()).toHaveLength(0);
  await expect.element(composer).toHaveValue("");
  await screen.unmount();
  const reopened = await render(<Harness />);
  reopened.container.style.height = "600px";
  await expect
    .element(page.getByText("Saved text from another conversation").first())
    .toBeVisible();
  state.set({
    ...state.getSnapshot(),
    state: { ...state.getSnapshot().state, terminalBinding: "A" },
  });
  await expect.element(page.getByText("Not confirmed", { exact: true })).toBeVisible();
  await expect.element(page.getByRole("textbox", { name: "Message" })).toHaveValue("");
  await reopened.unmount();
  state.set({
    ...state.getSnapshot(),
    state: { ...state.getSnapshot().state, terminalBinding: null },
  });
  const unknown = await render(<Harness />);
  unknown.container.style.height = "600px";
  await expect
    .element(page.getByText("Saved text from another conversation").first())
    .toBeVisible();
  expect(page.getByRole("article", { name: "Unconfirmed message" }).elements()).toHaveLength(0);
  const unknownEntries = terminalRecovery
    .getSnapshot()
    .filter((entry) => entry.sessionId === session.id);
  const attemptIndex = unknownEntries.findIndex((entry) => entry.kind === "attempt");
  await page.getByRole("button", { name: "View" }).nth(attemptIndex).click();
  await expect.element(page.getByText("uncertain text", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Copy" }).click();
  expect(copied).toHaveBeenLastCalledWith("uncertain text");
  await unknown.unmount();
  for (let index = 0; index < 49; index++) {
    expect(
      terminalRecovery.addAttempt({
        id: `capacity-${index}`,
        sessionId: session.id,
        binding: "A",
        text: `pending ${index}`,
        state: "pending",
        note: "Sending",
      }),
    ).toBe("stored");
  }
  state.set({
    ...state.getSnapshot(),
    state: { ...state.getSnapshot().state, terminalBinding: "A" },
  });
  const full = await render(<Harness />);
  full.container.style.height = "600px";
  await composer.fill("still in composer");
  await userEvent.keyboard("{Enter}");
  await expect
    .element(
      page.getByText("Message not sent. Discard a saved recovery copy before sending again."),
    )
    .toBeVisible();
  expect(send).toHaveBeenCalledTimes(1);
  await expect.element(composer).toHaveValue("still in composer");
  await full.unmount();
  copied.mockRestore();
});

/** One terminal-backed view over a scripted store, with its own session and send spy. */
function mountTerminalChat(options: {
  sessionId: string;
  state?: Partial<ChatStoreSnapshot["state"]>;
}) {
  const state = new Store<ChatStoreSnapshot>({
    loaded: true,
    live: true,
    epoch: "test",
    sequence: 0,
    state: {
      ...IDLE_CHAT,
      terminalBinding: "A",
      externalInputRequired: false,
      ...options.state,
    },
    items: [],
    hasOlder: false,
    oldestSeq: null,
    loadingOlder: false,
    failure: null,
    subagents: [],
  });
  const send = vi.fn<
    (input: { sessionId: string; text: string; binding: string }) => Promise<void>
  >(async () => {});
  const chat = { subscribe: state.subscribe, getSnapshot: state.getSnapshot, close: () => {} };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The view uses only these client methods.
  const client = {
    openTerminalChat: () => chat,
    connection: { api: { terminalChat: { send } } },
  } as unknown as CorralClient;
  const session: Session = {
    id: options.sessionId,
    taskId: "task",
    launchCwd: "/",
    kind: "opencode",
    view: "terminal",
    agentSessionId: null,
    terminalId: null,
    state: "running",
    status: null,
    label: null,
    launch: null,
    launchError: null,
    createdAt: 1,
  };
  const memory = chatTranscriptStore();
  const submissions = {
    add: (...args: Parameters<typeof terminalRecovery.addAttempt>) =>
      terminalRecovery.addAttempt(...args),
    update: (...args: Parameters<typeof terminalRecovery.updateAttempt>) =>
      terminalRecovery.updateAttempt(...args),
    remove: (id: string) => terminalRecovery.remove(id),
  };
  function Harness() {
    const draft = useChatDrafts();
    return (
      <ToastProvider>
        <div className="h-full">
          <TerminalChatView
            client={client}
            session={session}
            draft={draft}
            memory={memory}
            autoFocus={false}
            submissionActions={submissions}
            files={{
              resolve: async () => [],
              read: async () => {
                throw new Error("unused");
              },
              open: async () => {},
            }}
          />
        </div>
      </ToastProvider>
    );
  }
  return { state, send, Harness };
}

test("a message sent while the turn runs steers without the choice bar", async () => {
  const { Harness, send } = mountTerminalChat({
    sessionId: "working-send",
    state: { turn: "working" },
  });
  const screen = await render(<Harness />);
  screen.container.style.height = "600px";
  try {
    const composer = page.getByRole("textbox", { name: "Message" });
    await composer.fill("keep going");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]?.[0]).toMatchObject({ text: "keep going", binding: "A" });
    expect(page.getByRole("group", { name: "Steer choice" }).elements()).toHaveLength(0);
    await expect.element(composer).toHaveValue("");
  } finally {
    await screen.unmount();
  }
});

test("returning to the same conversation does not show its live draft as another conversation's", async () => {
  const { Harness } = mountTerminalChat({ sessionId: "same-binding" });
  let screen = await render(<Harness />);
  screen.container.style.height = "600px";
  const composer = page.getByRole("textbox", { name: "Message" });
  try {
    await composer.fill("kept draft");
    await screen.unmount();
    screen = await render(<Harness />);
    screen.container.style.height = "600px";
    await expect.element(composer).toHaveValue("kept draft");
    expect(page.getByText("Saved text from another conversation").elements()).toHaveLength(0);
    // A second round trip must not add a second retired copy of the same binding.
    await screen.unmount();
    screen = await render(<Harness />);
    screen.container.style.height = "600px";
    await expect.element(composer).toHaveValue("kept draft");
    expect(page.getByText("Saved text from another conversation").elements()).toHaveLength(0);
    expect(
      terminalRecovery
        .getSnapshot()
        .filter((entry) => entry.kind === "draft" && entry.sessionId === "same-binding"),
    ).toEqual([]);
  } finally {
    await screen.unmount();
  }
});

test("the read-only footer shows the model and variant without an agent-confirmed suffix", async () => {
  const { Harness } = mountTerminalChat({
    sessionId: "footer",
    state: {
      model: { provider: "provider", id: "model", name: "Model A" },
      variant: "high",
    },
  });
  const screen = await render(<Harness />);
  screen.container.style.height = "600px";
  try {
    const model = page.getByLabelText("Model Model A, confirmed by the agent");
    await expect.element(model).toBeVisible();
    await expect.element(model).toHaveTextContent("Model A");
    const variant = page.getByLabelText("Variant high, confirmed by the agent");
    await expect.element(variant).toBeVisible();
    await expect.element(variant).toHaveTextContent("high");
    expect(page.getByText("agent-confirmed").elements()).toHaveLength(0);
  } finally {
    await screen.unmount();
  }
});

test("an explicit native Default shows as Default", async () => {
  const { Harness } = mountTerminalChat({
    sessionId: "footer-default",
    state: {
      model: { provider: "provider", id: "model", name: "Model A" },
      variant: null,
    },
  });
  const screen = await render(<Harness />);
  screen.container.style.height = "600px";
  try {
    await expect
      .element(page.getByLabelText("Variant Default, confirmed by the agent"))
      .toHaveTextContent("Default");
  } finally {
    await screen.unmount();
  }
});
