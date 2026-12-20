import { createChatStore, type ChatStore } from "@corral/client/chat-store";
import type { ConnectionState } from "@corral/client/connection-state";
import type { CorralClient } from "@corral/client/corral-client";
import { Store } from "@corral/client/store";
import type {
  ChatItem,
  ChatProviderSwitch,
  ChatSessionState,
  ChatStreamMessage,
  ChatSwitchTarget,
} from "@corral/protocol/chat";
import type { AgentSettings } from "@corral/protocol/config";
import type { ChatSendMode } from "@corral/protocol/rpc";
import { useState } from "react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { ChatViewHarness as ChatView } from "../../../test/chat-view-harness.tsx";
import { IDLE_CHAT } from "../../../test/recorded-chat.ts";
import { ToastProvider } from "../../common/ui/index.ts";
import { CorralClientProvider } from "../connection/index.ts";
import type { StagedProviderSwitch } from "./chat-choice-dialog.tsx";
import type { ChatFiles } from "./local-links.tsx";

const NO_FILES: ChatFiles = {
  resolve: async () => [],
  read: async () => {
    throw new Error("no file reads in this test");
  },
  open: async () => undefined,
};

const AGENTS = Object.fromEntries(
  ["claude", "pi", "opencode", "antigravity", "acp", "shell"].map((kind) => [
    kind,
    { enabled: { value: true, source: "default" }, command: { value: kind, source: "default" } },
  ]),
) as unknown as AgentSettings;

const RUNNING_CLAUDE: ChatSessionState = {
  ...IDLE_CHAT,
  model: { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet" },
  models: [
    {
      provider: "anthropic",
      id: "claude-sonnet",
      name: "Claude Sonnet",
      reasoningLevels: ["low", "medium", "high"],
    },
  ],
  modelsStatus: "ready",
  reasoning: "medium",
  reasoningLevels: ["low", "medium", "high"],
  reasoningStatus: "ready",
  selection: null,
};

const STAGED_OPENCODE: StagedProviderSwitch = {
  key: "native:opencode",
  label: "OpenCode",
  target: {
    kind: "opencode",
    profileId: null,
    profileRevision: null,
    model: { provider: "openai", id: "luna" },
    level: null,
    variant: { kind: "named", name: "balanced" },
  },
};

function fakeClient(catalogImpl?: (kind: string) => Promise<unknown>) {
  const preferences = new Store<{ loaded: boolean; items: [] }>({ loaded: true, items: [] });
  const failure = new Store<undefined>(undefined);
  const connection = new Store<ConnectionState>({ status: "connected" });
  const catalog = vi.fn<(input: { scope: { kind: string } }) => Promise<unknown>>(
    async (input) =>
      catalogImpl?.(input.scope.kind) ?? {
        models: [],
        status: "ready" as const,
        fetchedAt: null,
        message: null,
      },
  );
  const thinking = vi.fn<() => Promise<{ level: null; variant: null }>>(async () => ({
    level: null,
    variant: null,
  }));
  const setModel = vi.fn<() => Promise<void>>(async () => undefined);
  const setReasoning = vi.fn<() => Promise<void>>(async () => undefined);
  const stageSwitch = vi.fn<() => Promise<void>>(async () => undefined);
  const client = {
    config: new Store({ config: { agents: AGENTS }, profiles: [] }),
    tasks: new Store({ tasks: [] }),
    projects: new Store({ projects: [] }),
    connection: {
      state: connection,
      api: {
        server: {
          info: vi.fn<() => Promise<{ features: string[] }>>(async () => ({
            features: ["models.progress.v1"],
          })),
        },
        models: { catalog, thinking },
        chat: { stageSwitch, setModel, setReasoning },
      },
    },
    modelPreferences: {
      subscribe: preferences.subscribe,
      getSnapshot: preferences.getSnapshot,
      failure: { subscribe: failure.subscribe, getSnapshot: failure.getSnapshot },
      retry: () => undefined,
      close: () => undefined,
    },
  } as unknown as CorralClient;
  return { client, catalog, setModel, setReasoning, stageSwitch };
}

const NO_SEND = async () => undefined;

function StagedHarness({
  client,
  store,
  initialStaged,
  onStage,
  onCancel,
  onChooseLevel,
  onSwitchProvider,
  onSend = NO_SEND,
}: {
  client: CorralClient;
  store: ChatStore;
  initialStaged: StagedProviderSwitch | null;
  onStage: (next: StagedProviderSwitch | null) => Promise<void> | void;
  onCancel: () => void;
  onChooseLevel: (level: string) => void;
  onSwitchProvider: (target: ChatSwitchTarget, text: string, mode?: ChatSendMode) => Promise<void>;
  onSend?: (text: string, mode: ChatSendMode) => Promise<void>;
}) {
  const [staged, setStaged] = useState<StagedProviderSwitch | null>(initialStaged);
  return (
    <CorralClientProvider client={client}>
      <ChatView
        store={store}
        agent="claude"
        followUp
        files={NO_FILES}
        onSend={onSend}
        onAbort={async () => undefined}
        onRespond={async () => ({ status: "answered" })}
        onChangeModel={() => undefined}
        onChangeReasoning={() => undefined}
        onChooseLevel={onChooseLevel}
        stagedSwitch={staged}
        onStageSwitch={async (next) => {
          await onStage(next);
          setStaged(next);
        }}
        onCancelStagedSwitch={() => {
          onCancel();
          setStaged(null);
        }}
        onSwitchProvider={onSwitchProvider}
        modelContext={{ taskId: "task-staged" }}
      />
    </CorralClientProvider>
  );
}

const stores: ChatStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function createControlledStore(
  initialItems: ChatItem[],
  initialState: ChatSessionState = IDLE_CHAT,
) {
  const connection = new Store<ConnectionState>({ status: "connected" });
  const queue: ChatStreamMessage[] = [
    {
      type: "snapshot",
      snapshot: {
        epoch: "ep-1",
        sequence: initialItems.length,
        state: initialState,
        items: initialItems.map((item, idx) => ({ seq: idx + 1, item })),
        hasOlder: false,
        oldestSeq: initialItems.length > 0 ? 1 : null,
        subagents: [],
      },
    },
  ];
  let seq = initialItems.length;
  let wake: (() => void) | undefined;
  let closed = false;

  const store = createChatStore(
    {
      state: connection,
      watch: async (_input, signal) => {
        signal?.addEventListener("abort", () => {
          closed = true;
          wake?.();
        });
        return {
          async *[Symbol.asyncIterator]() {
            while (!closed) {
              const next = queue.shift();
              if (next === undefined) {
                // oxlint-disable-next-line eslint/no-await-in-loop -- wait for pushed live message
                await new Promise<void>((resolve) => {
                  wake = resolve;
                });
                wake = undefined;
                continue;
              }
              yield next;
            }
          },
        };
      },
    },
    "sess-switch",
    { watch: true },
  );
  stores.push(store);

  const pushItem = (item: ChatItem) => {
    seq += 1;
    queue.push({ type: "event", sequence: seq, event: { type: "item", item } });
    wake?.();
  };
  const pushState = (state: ChatSessionState) => {
    seq += 1;
    queue.push({ type: "event", sequence: seq, event: { type: "state", state } });
    wake?.();
  };

  return { store, pushItem, pushState };
}

test("staged provider switch banner submits via onSwitchProvider and renders a collapsible provider-switch divider", async () => {
  const { store, pushItem } = createControlledStore([
    { kind: "user-message", id: "u1", text: "Initial pi question" },
    { kind: "assistant-message", id: "a1", text: "Initial pi answer", streaming: false },
  ]);

  const switchCalls: Array<{ target: ChatSwitchTarget; text: string; mode?: ChatSendMode }> = [];
  const initialStaged: StagedProviderSwitch = {
    key: "agent:opencode",
    label: "OpenCode",
    target: {
      kind: "opencode",
      profileId: null,
      profileRevision: null,
      model: { provider: "openai", id: "gpt-5" },
      level: null,
    },
  };

  function Harness() {
    const [staged, setStaged] = useState<StagedProviderSwitch | null>(initialStaged);
    return (
      <ChatView
        store={store}
        agent="pi"
        followUp={true}
        files={NO_FILES}
        onSend={async () => undefined}
        onAbort={async () => undefined}
        onRespond={async () => ({ status: "answered" })}
        onChangeModel={() => undefined}
        onChangeReasoning={() => undefined}
        stagedSwitch={staged}
        onCancelStagedSwitch={() => setStaged(null)}
        onSwitchProvider={async (target, text, mode) => {
          switchCalls.push({ target, text, ...(mode === undefined ? {} : { mode }) });
          const divider: ChatProviderSwitch = {
            kind: "provider-switch",
            id: "sw-1",
            fromKind: "pi",
            fromModel: { provider: "stub", id: "stub-1" },
            toKind: target.kind,
            toModel: target.model ?? null,
            handoff: { includedItems: 2, omittedItems: 0, truncated: false, charCount: 180 },
            status: "switched",
          };
          pushItem(divider);
          pushItem({
            kind: "user-message",
            id: "u2",
            text: `<chat-history-summary>\nUser: Initial pi question\n</chat-history-summary>\n\n${text}`,
          });
          pushItem({
            kind: "assistant-message",
            id: "a2",
            text: "OpenCode continued cleanly",
            streaming: false,
          });
        }}
      />
    );
  }

  await render(<Harness />);

  await expect
    .element(page.getByRole("status", { name: "Staged provider switch" }))
    .not.toBeInTheDocument();
  const stagedButton = page.getByRole("button", { name: "Next turn: OpenCode" });
  await expect.element(stagedButton).toBeVisible();

  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.fill("Continue in OpenCode");
  await page.getByRole("button", { name: "Send" }).click();

  await vi.waitFor(() => expect(switchCalls).toHaveLength(1));
  expect(switchCalls[0]).toEqual({
    target: initialStaged.target,
    text: "Continue in OpenCode",
    mode: "prompt",
  });
  await expect.element(stagedButton).not.toBeInTheDocument();

  // The collapsible provider-switch divider renders in place and strips the raw handoff wrapper from the user bubble.
  const dividerBtn = page.getByRole("button", {
    name: /pi \(stub-1\) → opencode \(gpt-5\) · 2 items/,
  });
  await expect.element(dividerBtn).toBeVisible();
  await expect.element(page.getByText("Continue in OpenCode")).toBeVisible();
  await expect.element(page.getByText("<chat-history-summary>")).not.toBeInTheDocument();
  await expect.element(page.getByText("OpenCode continued cleanly")).toBeVisible();

  // Expanding the divider shows handoff details.
  await dividerBtn.click();
  await expect.element(page.getByText(/Handoff: 2 included, 0 omitted, 180 chars\./)).toBeVisible();
});

test("an undelivered switch row offers explicit retry with its captured file, not a silent replay", async () => {
  const target: ChatSwitchTarget = {
    kind: "claude",
    profileId: null,
    profileRevision: null,
    model: { provider: null, id: "claude-model" },
    level: null,
  };
  const { store } = createControlledStore([], {
    ...IDLE_CHAT,
    queue: [
      {
        id: "queued:switch",
        text: "switch after this turn",
        selection: null,
        switchTarget: target,
        attachmentIds: ["file-1"],
        status: "undelivered",
      },
    ],
  });
  const retried: string[] = [];
  await render(
    <ChatView
      store={store}
      agent="pi"
      followUp={true}
      files={NO_FILES}
      onSend={async () => undefined}
      onAbort={async () => undefined}
      onRespond={async () => ({ status: "answered" })}
      onChangeModel={() => undefined}
      onChangeReasoning={() => undefined}
      onRetryQueuedSwitch={async (id) => {
        retried.push(id);
      }}
    />,
  );

  await expect.element(page.getByText("switch after this turn", { exact: false })).toBeVisible();
  await expect.element(page.getByText("(1 file)", { exact: false })).toBeVisible();
  const retry = page.getByRole("button", { name: "Retry switch" });
  await expect.element(retry).toBeVisible();
  (retry.element() as HTMLElement).click();
  await vi.waitFor(() => expect(retried).toEqual(["queued:switch"]));
});

test("rapid picks keep the newer optimistic target until it settles, then the server value wins", async () => {
  const older: StagedProviderSwitch = {
    key: "native:opencode",
    label: "older-model",
    target: {
      kind: "opencode",
      profileId: null,
      profileRevision: null,
      model: { provider: "openai", id: "older-model" },
      level: null,
    },
  };
  const newer: StagedProviderSwitch = {
    key: "native:opencode",
    label: "newer-model",
    target: {
      kind: "opencode",
      profileId: null,
      profileRevision: null,
      model: { provider: "openai", id: "newer-model" },
      level: null,
    },
  };
  const other: StagedProviderSwitch = {
    key: "native:opencode",
    label: "other-client-model",
    target: {
      kind: "opencode",
      profileId: null,
      profileRevision: null,
      model: { provider: "openai", id: "other-client-model" },
      level: null,
    },
  };
  const { store, pushState } = createControlledStore([], {
    ...IDLE_CHAT,
    stagedSwitch: null,
  });
  let cancelled = 0;
  const view = (staged: StagedProviderSwitch | null) => (
    <ChatView
      store={store}
      agent="pi"
      followUp={true}
      files={NO_FILES}
      onSend={async () => undefined}
      onAbort={async () => undefined}
      onRespond={async () => ({ status: "answered" })}
      onChangeModel={() => undefined}
      onChangeReasoning={() => undefined}
      stagedSwitch={staged}
      onCancelStagedSwitch={() => {
        cancelled += 1;
      }}
    />
  );

  const stagedButton = (label: string) => page.getByRole("button", { name: `Next turn: ${label}` });
  const screen = await render(view(older));
  await expect.element(stagedButton("older-model")).toBeVisible();

  // A rapid second pick replaces the first before either stage call settles.
  await screen.rerender(view(newer));
  await expect.element(stagedButton("newer-model")).toBeVisible();

  // An older response publishing its durable target must not mask the newer un-settled pick.
  pushState({ ...IDLE_CHAT, stagedSwitch: older.target });
  await expect.element(stagedButton("newer-model")).toBeVisible();

  // Once the newer stage call settles, the local copy is dropped and a different value another
  // client set in the meantime becomes visible.
  pushState({ ...IDLE_CHAT, stagedSwitch: other.target });
  await screen.rerender(view(null));
  await expect.element(stagedButton("OpenCode · other-client-model")).toBeVisible();

  // With no local copy, another client's clear and replacement both converge.
  pushState({ ...IDLE_CHAT, stagedSwitch: null });
  await expect.element(stagedButton("OpenCode · other-client-model")).not.toBeInTheDocument();
  pushState({ ...IDLE_CHAT, stagedSwitch: newer.target });
  await expect.element(stagedButton("OpenCode · newer-model")).toBeVisible();

  // An explicit local cancel is still delivered without affecting the server value by itself.
  (page.getByRole("button", { name: "Cancel provider switch" }).element() as HTMLElement).click();
  await vi.waitFor(() => expect(cancelled).toBe(1));
});

test("failed provider-switch divider displays inline error and Retry recovers cleanly", async () => {
  const failedDivider: ChatProviderSwitch = {
    kind: "provider-switch",
    id: "sw-fail",
    fromKind: "pi",
    fromModel: null,
    toKind: "claude",
    toModel: null,
    handoff: { includedItems: 2, omittedItems: 0, truncated: false, charCount: 140 },
    status: "failed",
    error: "Claude process exited early",
  };
  const { store, pushItem } = createControlledStore([
    { kind: "user-message", id: "u1", text: "Hello" },
    { kind: "assistant-message", id: "a1", text: "Hi", streaming: false },
    failedDivider,
  ]);

  let retried = 0;
  await render(
    <ChatView
      store={store}
      agent="pi"
      followUp={true}
      files={NO_FILES}
      onSend={async () => undefined}
      onAbort={async () => undefined}
      onRespond={async () => ({ status: "answered" })}
      onChangeModel={() => undefined}
      onChangeReasoning={() => undefined}
      onRetrySwitch={async () => {
        retried += 1;
        pushItem({ ...failedDivider, status: "switched", error: undefined });
        pushItem({
          kind: "assistant-message",
          id: "a2",
          text: "Recovered reply",
          streaming: false,
        });
      }}
    />,
  );

  await expect.element(page.getByText("Claude process exited early")).toBeVisible();
  const retryButton = page.getByRole("button", { name: "Retry switch", exact: true });
  await expect.element(retryButton).toBeVisible();
  await retryButton.click();

  await vi.waitFor(() => expect(retried).toBe(1));
  await expect.element(page.getByText("Recovered reply")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Retry switch", exact: true }))
    .not.toBeInTheDocument();
});

test("a failed Retry switch reports its error and re-enables the button", async () => {
  const failedDivider: ChatProviderSwitch = {
    kind: "provider-switch",
    id: "sw-fail",
    fromKind: "pi",
    fromModel: null,
    toKind: "claude",
    toModel: null,
    handoff: { includedItems: 1, omittedItems: 0, truncated: false, charCount: 40 },
    status: "failed",
    error: "Claude process exited early",
  };
  const { store } = createControlledStore([failedDivider]);
  let attempts = 0;
  await render(
    <ToastProvider>
      <ChatView
        store={store}
        agent="pi"
        followUp={true}
        files={NO_FILES}
        onSend={NO_SEND}
        onAbort={async () => undefined}
        onRespond={async () => ({ status: "answered" })}
        onChangeModel={() => undefined}
        onChangeReasoning={() => undefined}
        onRetrySwitch={async () => {
          attempts += 1;
          throw new Error("retry refused");
        }}
      />
    </ToastProvider>,
  );

  const retryButton = page.getByRole("button", { name: "Retry switch", exact: true });
  await expect.element(retryButton).toBeVisible();
  await retryButton.click();
  await vi.waitFor(() => expect(attempts).toBe(1));
  await expect.element(page.getByText("retry refused")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Retry switch", exact: true }))
    .toBeEnabled();
});

test("the composer's level menu shows and edits the staged target's variants without writing the running agent", async () => {
  const { client, catalog, setModel, setReasoning } = fakeClient(async (kind) => {
    if (kind !== "opencode") throw new Error(`unexpected catalog read for ${kind}`);
    return {
      models: [
        { provider: "openai", id: "other", name: "Other", variants: ["other-only"] },
        { provider: "openai", id: "luna", name: "Luna", variants: ["balanced", "max"] },
      ],
      status: "ready" as const,
      fetchedAt: 1,
      message: null,
    };
  });
  const { store, pushState } = createControlledStore([], {
    ...RUNNING_CLAUDE,
    stagedSwitch: STAGED_OPENCODE.target,
  });
  const stageCalls: Array<StagedProviderSwitch | null> = [];
  const switchCalls: Array<{ target: ChatSwitchTarget; text: string; mode?: ChatSendMode }> = [];
  const chooseLevel = vi.fn<(level: string) => void>();
  const sent: string[] = [];
  await render(
    <StagedHarness
      client={client}
      store={store}
      initialStaged={STAGED_OPENCODE}
      onStage={(next) => {
        stageCalls.push(next);
        if (next !== null) pushState({ ...RUNNING_CLAUDE, stagedSwitch: next.target });
      }}
      onCancel={() => {
        pushState({ ...RUNNING_CLAUDE, stagedSwitch: null });
      }}
      onChooseLevel={chooseLevel}
      onSwitchProvider={async (target, text, mode) => {
        switchCalls.push({ target, text, ...(mode === undefined ? {} : { mode }) });
      }}
      onSend={async (text) => {
        sent.push(text);
      }}
    />,
  );

  await vi.waitFor(() => expect(catalog).toHaveBeenCalled());
  const trigger = page.getByRole("button", { name: "Variant Balanced" });
  await expect.element(trigger).toBeEnabled();
  expect(page.getByRole("button", { name: "Reasoning Default (Medium)" }).elements()).toHaveLength(
    0,
  );
  await trigger.click();
  const menu = page.getByRole("menu");
  await expect.element(menu).toBeVisible();
  const options = page
    .getByRole("menuitemradio")
    .elements()
    .map((element) => element.textContent?.trim());
  expect(options).toEqual(["Default", "Balanced", "Max"]);

  await page.getByRole("menuitemradio", { name: "Max", exact: true }).click();
  await expect.element(page.getByRole("button", { name: "Variant Max" })).toBeVisible();
  expect(stageCalls).toHaveLength(1);
  expect(stageCalls[0]?.target).toEqual({
    ...STAGED_OPENCODE.target,
    level: null,
    variant: { kind: "named", name: "max" },
  });
  expect(chooseLevel).not.toHaveBeenCalled();
  expect(setModel).not.toHaveBeenCalled();
  expect(setReasoning).not.toHaveBeenCalled();

  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.fill("Run on the staged variant");
  await page.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(switchCalls).toHaveLength(1));
  expect(switchCalls[0]).toEqual({
    target: {
      ...STAGED_OPENCODE.target,
      level: null,
      variant: { kind: "named", name: "max" },
    },
    text: "Run on the staged variant",
    mode: "prompt",
  });
  expect(sent).toEqual([]);
});

test("cancelling the staged switch restores the running agent's level menu", async () => {
  const { client } = fakeClient(async (kind) => {
    if (kind !== "opencode") throw new Error(`unexpected catalog read for ${kind}`);
    return {
      models: [{ provider: "openai", id: "luna", name: "Luna", variants: ["balanced", "max"] }],
      status: "ready" as const,
      fetchedAt: 1,
      message: null,
    };
  });
  const { store, pushState } = createControlledStore([], {
    ...RUNNING_CLAUDE,
    stagedSwitch: STAGED_OPENCODE.target,
  });
  const chooseLevel = vi.fn<(level: string) => void>();
  await render(
    <StagedHarness
      client={client}
      store={store}
      initialStaged={STAGED_OPENCODE}
      onStage={() => undefined}
      onCancel={() => {
        pushState({ ...RUNNING_CLAUDE, stagedSwitch: null });
      }}
      onChooseLevel={chooseLevel}
      onSwitchProvider={async () => undefined}
    />,
  );

  const stagedTrigger = page.getByRole("button", { name: "Variant Balanced" });
  await expect.element(stagedTrigger).toBeEnabled();
  await page.getByRole("button", { name: "Cancel provider switch" }).click();
  await expect.element(stagedTrigger).not.toBeInTheDocument();

  const runningTrigger = page.getByRole("button", { name: "Reasoning Default (Medium)" });
  await expect.element(runningTrigger).toBeEnabled();
  await runningTrigger.click();
  const options = page
    .getByRole("menuitemradio")
    .elements()
    .map((element) => element.textContent?.trim());
  expect(options).toEqual(["Low", "Medium", "High"]);
  await page.getByRole("menuitemradio", { name: "High", exact: true }).click();
  expect(chooseLevel).toHaveBeenCalledWith("high");
});

test("the staged level menu shows no options while its catalog is loading or unavailable", async () => {
  const pending = Promise.withResolvers<unknown>();
  const loading = fakeClient((kind) => {
    if (kind !== "opencode") throw new Error(`unexpected catalog read for ${kind}`);
    return pending.promise;
  });
  const loadingStore = createControlledStore([], {
    ...RUNNING_CLAUDE,
    stagedSwitch: STAGED_OPENCODE.target,
  });
  const screen = await render(
    <StagedHarness
      client={loading.client}
      store={loadingStore.store}
      initialStaged={STAGED_OPENCODE}
      onStage={() => undefined}
      onCancel={() => undefined}
      onChooseLevel={() => undefined}
      onSwitchProvider={async () => undefined}
    />,
  );

  const trigger = page.getByRole("button", { name: "Variant Balanced" });
  await expect.element(trigger).toBeDisabled();
  await expect.element(trigger).toHaveAttribute("aria-busy", "true");
  await vi.waitFor(() => expect(loading.catalog).toHaveBeenCalled());
  expect(page.getByRole("button", { name: "Reasoning Default (Medium)" }).elements()).toHaveLength(
    0,
  );
  await screen.unmount();

  const failing = fakeClient((kind) => {
    if (kind !== "opencode") throw new Error(`unexpected catalog read for ${kind}`);
    return Promise.reject(new Error("catalog unavailable"));
  });
  const failingStore = createControlledStore([], {
    ...RUNNING_CLAUDE,
    stagedSwitch: STAGED_OPENCODE.target,
  });
  await render(
    <StagedHarness
      client={failing.client}
      store={failingStore.store}
      initialStaged={STAGED_OPENCODE}
      onStage={() => undefined}
      onCancel={() => undefined}
      onChooseLevel={() => undefined}
      onSwitchProvider={async () => undefined}
    />,
  );
  await vi.waitFor(() => expect(failing.catalog).toHaveBeenCalled());
  const unavailableTrigger = page.getByRole("button", { name: "Variant Balanced" });
  await expect.element(unavailableTrigger).toBeDisabled();
  expect(unavailableTrigger.element().getAttribute("aria-busy")).toBeNull();
  expect(page.getByRole("button", { name: "Reasoning Default (Medium)" }).elements()).toHaveLength(
    0,
  );
});

test("staged provider-switch chip displays agent/profile and catalog model display name", async () => {
  const { client } = fakeClient(async (kind) => {
    if (kind !== "opencode") throw new Error(`unexpected catalog read for ${kind}`);
    return {
      status: "ready" as const,
      fetchedAt: 1,
      message: null,
      models: [
        {
          provider: "openai",
          id: "luna",
          name: "Luna Pro",
          variants: ["balanced", "max"],
        },
      ],
    };
  });
  const { store } = createControlledStore([], {
    ...RUNNING_CLAUDE,
    stagedSwitch: STAGED_OPENCODE.target,
  });

  await render(
    <StagedHarness
      client={client}
      store={store}
      initialStaged={null}
      onStage={() => undefined}
      onCancel={() => undefined}
      onChooseLevel={() => undefined}
      onSwitchProvider={async () => undefined}
    />,
  );

  await expect
    .element(page.getByRole("button", { name: "Next turn: OpenCode · Luna Pro" }))
    .toBeVisible();
});

test("changing thinking level shows optimistic pending label with aria-busy until settled", async () => {
  const pending = Promise.withResolvers<void>();
  const { store, pushState } = createControlledStore([], RUNNING_CLAUDE);

  await render(
    <ChatView
      store={store}
      agent="claude"
      followUp={true}
      reasoningSupported={true}
      files={NO_FILES}
      onSend={async () => undefined}
      onAbort={async () => undefined}
      onRespond={async () => ({ status: "answered" })}
      onChangeModel={() => undefined}
      onChangeReasoning={() => undefined}
      onChooseLevel={() => pending.promise}
    />,
  );

  const trigger = page.getByRole("button", { name: "Reasoning Default (Medium)" });
  await trigger.click();
  await page.getByRole("menuitemradio", { name: "High", exact: true }).click();

  const optimistic = page.getByRole("button", { name: "Reasoning High" });
  await expect.element(optimistic).toBeVisible();
  await expect.element(optimistic).toHaveAttribute("aria-busy", "true");
  await expect.element(optimistic).toBeDisabled();

  pushState({
    ...RUNNING_CLAUDE,
    reasoning: "high",
    selection: { model: RUNNING_CLAUDE.model!, level: "high" },
    modelSelectionPending: false,
  });
  pending.resolve();
  await expect.element(optimistic).toBeEnabled();
  expect(optimistic.element().getAttribute("aria-busy")).toBeNull();
});

test("empty chat holds composer invisible while unloaded and reveals centered once loaded", async () => {
  const { store } = createControlledStore([], { ...IDLE_CHAT });
  let snapshot = { ...store.getSnapshot(), loaded: false };
  const listeners = new Set<() => void>();
  const unloadedStore: ChatStore = {
    ...store,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
  };

  await render(
    <ChatView
      store={unloadedStore}
      agent="pi"
      followUp={true}
      files={NO_FILES}
      onSend={async () => undefined}
      onAbort={async () => undefined}
      onRespond={async () => ({ status: "answered" })}
      onChangeModel={() => undefined}
      onChangeReasoning={() => undefined}
    />,
  );

  const form = page.getByRole("form", { name: "Chat message" }).element();
  const container = form.parentElement!.parentElement!;
  expect(container.className).toContain("opacity-0");

  snapshot = { ...snapshot, loaded: true };
  for (const listener of listeners) listener();

  await vi.waitFor(() => {
    expect(container.className).not.toContain("opacity-0");
    expect(container.className).toContain("inset-0");
  });
});

test("opencode variant dropdown resolves options from the shared catalog when live state models lack the active model", async () => {
  const { client } = fakeClient(async (kind) => {
    if (kind !== "opencode") throw new Error(`unexpected catalog read for ${kind}`);
    return {
      status: "ready" as const,
      fetchedAt: 1,
      message: null,
      models: [
        {
          provider: "opencode-go",
          id: "deepseek-v4.1-flash",
          name: "DeepSeek V4.1 Flash 1214",
          variants: ["low", "medium", "high"],
        },
      ],
    };
  });
  const { store } = createControlledStore([], {
    ...IDLE_CHAT,
    model: {
      provider: "opencode-go",
      id: "deepseek-v4.1-flash",
      name: "deepseek-v4.1-flash",
    },
    variant: "high",
    models: [],
  });
  const chooseLevel = vi.fn<(level: string) => void>();

  await render(
    <CorralClientProvider client={client}>
      <ChatView
        store={store}
        agent="opencode"
        variants={true}
        followUp={true}
        files={NO_FILES}
        onSend={async () => undefined}
        onAbort={async () => undefined}
        onRespond={async () => ({ status: "answered" })}
        onChangeModel={() => undefined}
        onChangeReasoning={() => undefined}
        onChooseLevel={chooseLevel}
      />
    </CorralClientProvider>,
  );

  const trigger = page.getByRole("button", { name: "Variant High" });
  await expect.element(trigger).toBeEnabled();
  await trigger.click();
  await page.getByRole("menuitemradio", { name: "Low", exact: true }).click();
  expect(chooseLevel).toHaveBeenCalledWith("low");
});
