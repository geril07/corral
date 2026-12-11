import { createChatStore, type ChatStore } from "@corral/client/chat-store";
import type { ConnectionState } from "@corral/client/connection-state";
import { Store } from "@corral/client/store";
import type {
  ChatItem,
  ChatProviderSwitch,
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

function createControlledStore(initialItems: ChatItem[]) {
  const connection = new Store<ConnectionState>({ status: "connected" });
  const queue: ChatStreamMessage[] = [
    {
      type: "snapshot",
      snapshot: {
        epoch: "ep-1",
        sequence: initialItems.length,
        state: IDLE_CHAT,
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

  return { store, pushItem };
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
        onRespond={async () => undefined}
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

  const banner = page.getByRole("status", { name: "Staged provider switch" });
  await expect.element(banner).toBeVisible();
  await expect.element(banner).toHaveTextContent("Next turn: OpenCode / gpt-5");

  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.fill("Continue in OpenCode");
  await page.getByRole("button", { name: "Send" }).click();

  await vi.waitFor(() => expect(switchCalls).toHaveLength(1));
  expect(switchCalls[0]).toEqual({
    target: initialStaged.target,
    text: "Continue in OpenCode",
    mode: "prompt",
  });
  await expect.element(banner).not.toBeInTheDocument();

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
      onRespond={async () => undefined}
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
  const retryButton = page.getByRole("button", { name: "Retry" });
  await expect.element(retryButton).toBeVisible();
  await retryButton.click();

  await vi.waitFor(() => expect(retried).toBe(1));
  await expect.element(page.getByText("Recovered reply")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Retry" })).not.toBeInTheDocument();
});
