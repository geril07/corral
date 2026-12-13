import { createChatStore } from "@corral/client/chat-store";
import type { ChatItem, ChatSessionState, ChatStreamMessage } from "@corral/protocol/chat";
import { useState } from "react";
import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { ToastProvider } from "../../common/ui/index.ts";
import { chatTranscriptStore } from "./chat-transcript.ts";
import { ChatView } from "./chat-view.tsx";
import type { ChatFiles } from "./local-links.tsx";

const NO_FILES: ChatFiles = {
  resolve: async () => [],
  read: async () => {
    throw new Error("unused");
  },
  open: async () => undefined,
};

const IDLE_STATE: ChatSessionState = {
  turn: "idle",
  turnStartedAt: null,
  turnEndedAt: null,
  steering: [],
  followUp: [],
  model: { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet" },
  models: [
    { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet" },
    { provider: "openai", id: "gpt-5", name: "GPT-5" },
  ],
  reasoning: "medium",
  reasoningLevels: ["low", "medium", "high"],
  selectionIssue: null,
  context: null,
  sendBlocked: null,
};

function createControlledStore(initialItems: ChatItem[], initialState = IDLE_STATE) {
  let seq = initialItems.length;
  const queue: ChatStreamMessage[] = [
    {
      type: "snapshot",
      snapshot: {
        epoch: "ep-1",
        sequence: seq,
        state: initialState,
        items: initialItems.map((item, i) => ({ seq: i + 1, item })),
        hasOlder: false,
        oldestSeq: initialItems.length > 0 ? 1 : null,
        subagents: [],
      },
    },
  ];
  let notify: (() => void) | undefined;
  let closed = false;
  const push = (message: ChatStreamMessage) => {
    queue.push(message);
    notify?.();
    notify = undefined;
  };
  const connection = {
    getSnapshot: () => ({ status: "connected" as const, attempt: 0 }),
    subscribe: () => () => undefined,
  };
  const store = createChatStore(
    {
      state: connection,
      watch: async (_input, signal) => {
        signal?.addEventListener("abort", () => {
          closed = true;
          notify?.();
        });
        return {
          [Symbol.asyncIterator]: () => ({
            next: async () => {
              while (queue.length === 0 && !closed) {
                await new Promise<void>((resolve) => {
                  notify = resolve;
                });
              }
              const next = queue.shift();
              if (next === undefined) return { done: true, value: undefined };
              return { done: false, value: next };
            },
            return: async () => {
              closed = true;
              notify?.();
              return { done: true, value: undefined };
            },
          }),
        };
      },
    },
    "sess-1",
    { watch: true },
  );
  return {
    store,
    pushState: (state: ChatSessionState) => {
      seq += 1;
      push({ type: "event", sequence: seq, event: { type: "state", state } });
    },
    close: () => {
      closed = true;
      notify?.();
      store.close();
    },
  };
}

test("blocked-send marker appears at Send when queue is empty, jumps to affected item, and clears on idle", async () => {
  const { store, pushState, close } = createControlledStore(
    [
      { kind: "user-message", id: "u1", text: "Check deployment" },
      {
        kind: "error",
        id: "chat:queue:q1",
        text: "Turn outcome unknown after disconnect.",
      },
    ],
    {
      ...IDLE_STATE,
      queue: [
        {
          id: "q1",
          text: "Check deployment",
          status: "boundary-unknown",
          selection: null,
        },
      ],
      sendBlocked: {
        reason: "boundary-unknown",
        message: "Turn outcome unknown; sending is paused until confirmed.",
        queueId: "q1",
        itemId: "chat:queue:q1",
      },
    },
  );
  const sends: string[] = [];

  function Harness() {
    const [draft, setDraft] = useState("Follow-up");
    return (
      <ToastProvider>
        <div className="h-screen">
          <ChatView
            store={store}
            memory={chatTranscriptStore()}
            draft={draft}
            onDraftChange={setDraft}
            agent="claude"
            followUp={true}
            canChooseAgent={true}
            aborting={false}
            files={NO_FILES}
            onSend={async (text) => {
              sends.push(text);
            }}
            onAbort={async () => undefined}
            onRespond={async () => ({ status: "answered" })}
            onChangeModel={() => undefined}
            onChangeReasoning={() => undefined}
          />
        </div>
      </ToastProvider>
    );
  }

  await render(<Harness />);

  // No redundant "Waiting for the previous message..." banner above the composer.
  await expect.element(page.getByText(/Waiting for the previous message/)).not.toBeInTheDocument();

  // Blocked marker is focusable right next to Send and Send is disabled while blocked.
  const marker = page.getByRole("button", {
    name: "Turn outcome unknown; sending is paused until confirmed.",
  });
  await expect.element(marker).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Send" })).toBeDisabled();

  // Activating the marker focuses the affected transcript item.
  await marker.click();
  await vi.waitFor(() => {
    const active = document.activeElement as HTMLElement | null;
    expect(active?.dataset["itemId"]).toBe("chat:queue:q1");
  });
  expect(sends).toHaveLength(0);

  // When the server clears sendBlocked (e.g. accepted-idle), the marker disappears and Send unlocks.
  pushState({
    ...IDLE_STATE,
    queue: [
      {
        id: "q1",
        text: "Check deployment",
        status: "accepted-idle",
        selection: null,
      },
    ],
    sendBlocked: null,
  });

  await expect.element(marker).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Send" })).toBeEnabled();
  // The unknown-outcome item stays in history without a composer banner.
  await expect.element(page.getByText("Turn outcome unknown after disconnect.")).toBeVisible();
  close();
});

test("undelivered restore preserves existing composer draft and attachments without duplicating", async () => {
  const { store, pushState, close } = createControlledStore([], {
    ...IDLE_STATE,
    queue: [
      {
        id: "q-undeliv",
        text: "Unsent prompt",
        status: "undelivered",
        selection: null,
        attachments: [
          {
            id: "att-1",
            filename: "notes.txt",
            mimeType: "text/plain",
            byteSize: 120,
          },
        ],
      },
    ],
  });

  function Harness() {
    const [draft, setDraft] = useState("Existing draft");
    return (
      <ToastProvider>
        <div className="h-screen">
          <ChatView
            store={store}
            memory={chatTranscriptStore()}
            draft={draft}
            onDraftChange={setDraft}
            agent="claude"
            followUp={true}
            canChooseAgent={true}
            aborting={false}
            files={NO_FILES}
            onSend={async () => undefined}
            onCancelQueued={async () => {
              pushState({ ...IDLE_STATE, queue: [] });
              return {
                status: "canceled",
                text: "Unsent prompt",
                attachments: [
                  {
                    id: "att-1",
                    filename: "notes.txt",
                    mimeType: "text/plain",
                    byteSize: 120,
                  },
                ],
              };
            }}
            onAbort={async () => undefined}
            onRespond={async () => ({ status: "answered" })}
            onChangeModel={() => undefined}
            onChangeReasoning={() => undefined}
          />
        </div>
      </ToastProvider>
    );
  }

  await render(<Harness />);

  const editBtn = page.getByRole("button", { name: "Edit in composer" });
  await expect.element(editBtn).toBeVisible();
  await editBtn.click();

  await expect.element(editBtn).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("textbox", { name: "Message" }))
    .toHaveValue("Existing draft\n\nUnsent prompt");
  await expect.element(page.getByText("notes.txt")).toBeVisible();
  close();
});

test("052: model-difference steer clarification opens at primary action and Escape dismisses without sending", async () => {
  const { store, close } = createControlledStore([], {
    ...IDLE_STATE,
    turn: "working",
    model: { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet" },
    selection: {
      model: { provider: "openai", id: "gpt-5" },
      level: null,
    },
  });
  const sends: Array<{ text: string; mode: string }> = [];

  function Harness() {
    const [draft, setDraft] = useState("Refinement");
    return (
      <ToastProvider>
        <div className="h-screen">
          <ChatView
            store={store}
            memory={chatTranscriptStore()}
            draft={draft}
            onDraftChange={setDraft}
            agent="claude"
            followUp={true}
            steer={true}
            canChooseAgent={true}
            aborting={false}
            files={NO_FILES}
            onSend={async (text, mode) => {
              sends.push({ text, mode });
            }}
            onAbort={async () => undefined}
            onRespond={async () => ({ status: "answered" })}
            onChangeModel={() => undefined}
            onChangeReasoning={() => undefined}
          />
        </div>
      </ToastProvider>
    );
  }

  await render(<Harness />);

  // No permanent choice row at rest.
  const choiceGroup = page.getByRole("group", { name: "Steer choice" });
  await expect.element(choiceGroup).not.toBeInTheDocument();

  // Submitting opens the clarification anchored at the primary action.
  const textbox = page.getByRole("textbox", { name: "Message" });
  await textbox.click();
  await userEvent.keyboard("{Enter}");

  await expect.element(choiceGroup).toBeVisible();
  await expect.element(page.getByRole("button", { name: /Steer on Claude Sonnet/ })).toBeVisible();
  await expect.element(page.getByRole("button", { name: /Queue on GPT-5/ })).toBeVisible();
  expect(sends).toHaveLength(0);

  // Pressing Escape dismisses without sending and keeps focus in the prompt.
  await userEvent.keyboard("{Escape}");
  await expect.element(choiceGroup).not.toBeInTheDocument();
  expect(sends).toHaveLength(0);
  await expect.element(textbox).toHaveFocus();
  close();
});
