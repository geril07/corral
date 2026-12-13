import { createChatStore, type ChatStore } from "@corral/client/chat-store";
import type { ConnectionState } from "@corral/client/connection-state";
import { Store } from "@corral/client/store";
import type {
  ChatItem,
  ChatProviderSwitch,
  ChatSessionState,
  ChatStreamMessage,
  ChatSwitchTarget,
} from "@corral/protocol/chat";
import type { ChatSendMode } from "@corral/protocol/rpc";
import { useState } from "react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { ChatViewHarness as ChatView } from "../../../test/chat-view-harness.tsx";
import { IDLE_CHAT } from "../../../test/recorded-chat.ts";
import type { StagedProviderSwitch } from "./chat-choice-dialog.tsx";
import type { ChatFiles } from "./local-links.tsx";

const NO_FILES: ChatFiles = {
  resolve: async () => [],
  read: async () => {
    throw new Error("no file reads in this test");
  },
  open: async () => undefined,
};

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
  await expect.element(stagedButton("other-client-model")).toBeVisible();

  // With no local copy, another client's clear and replacement both converge.
  pushState({ ...IDLE_CHAT, stagedSwitch: null });
  await expect.element(stagedButton("other-client-model")).not.toBeInTheDocument();
  pushState({ ...IDLE_CHAT, stagedSwitch: newer.target });
  await expect.element(stagedButton("newer-model")).toBeVisible();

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
