import type { ChatStoreSnapshot } from "@corral/client/chat-state";
import type { ChatStore } from "@corral/client/chat-store";
import { Store } from "@corral/client/store";
import type { ChatItem, ChatSubagentDescriptor, ChatUserMessage } from "@corral/protocol/chat";
import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { useState } from "react";
import { render } from "vitest-browser-react";
import { IDLE_CHAT } from "../../../test/recorded-chat.ts";
import { ChatView, chatTranscriptStore } from "./index.ts";
import type { ChatFiles } from "./local-links.tsx";

const NO_FILES: ChatFiles = {
  resolve: async () => [],
  read: async () => {
    throw new Error("no file reads in this test");
  },
  open: async () => undefined,
};

const prompt: ChatUserMessage = { kind: "user-message", id: "u1", text: "Explore the repo" };

const spawnedCall: ChatItem = {
  kind: "tool-call",
  id: "tool:toolu_1",
  name: "Task",
  arguments: '{"description":"Explore the repository"}',
  status: "running",
  output: null,
  diff: null,
};

const subagent: ChatSubagentDescriptor = {
  id: "toolu_1",
  parentSubagentId: null,
  origin: "provider_native",
  kind: "claude",
  runId: null,
  toolCallId: "toolu_1",
  title: "Explore",
  subtitle: null,
  status: "running",
  createdAt: 1,
  updatedAt: 1,
};

function mainSnapshot(subagents: readonly ChatSubagentDescriptor[]): ChatStoreSnapshot {
  return {
    loaded: true,
    live: true,
    epoch: "main",
    sequence: 0,
    state: IDLE_CHAT,
    items: [prompt, spawnedCall],
    hasOlder: false,
    oldestSeq: 1,
    loadingOlder: false,
    failure: null,
    subagents,
  };
}

function childItems(): ChatItem[] {
  return Array.from({ length: 40 }, (_, index): ChatItem => ({
    kind: "notice",
    id: `notice-${index + 2}`,
    text: `Child row ${index + 2}`,
  }));
}

interface ChildStore {
  store: ChatStore;
  state: Store<ChatStoreSnapshot>;
  loadOlder: ReturnType<typeof vi.fn>;
}

function childStore(): ChildStore {
  const items = childItems();
  const state = new Store<ChatStoreSnapshot>({
    loaded: true,
    live: true,
    epoch: "child",
    sequence: 0,
    state: IDLE_CHAT,
    items,
    hasOlder: true,
    oldestSeq: 2,
    loadingOlder: false,
    failure: null,
    subagents: [],
  });
  const loadOlder = vi.fn<() => Promise<void>>(async () => {
    const snapshot = state.getSnapshot();
    if (!snapshot.hasOlder) return;
    state.set({
      ...snapshot,
      items: [{ kind: "notice", id: "notice-1", text: "Older child row" }, ...snapshot.items],
      hasOlder: false,
      oldestSeq: 1,
    });
  });
  return {
    state,
    loadOlder,
    store: {
      subscribe: state.subscribe,
      getSnapshot: state.getSnapshot,
      setWatching: () => {},
      loadOlder,
      loadWindow: async () => {},
      reloadHistory: async () => {},
      close: () => {},
    },
  };
}

function Harness({ child }: { child: ChildStore }) {
  const [main] = useState(() => new Store<ChatStoreSnapshot>(mainSnapshot([subagent])));
  const [memory] = useState(() => chatTranscriptStore());
  const [open, setOpen] = useState<string | null>(null);
  return (
    <ChatView
      store={{
        subscribe: main.subscribe,
        getSnapshot: main.getSnapshot,
        setWatching: () => {},
        loadOlder: async () => {},
        loadWindow: async () => {},
        reloadHistory: async () => {},
        close: () => {},
      }}
      memory={memory}
      draft=""
      onDraftChange={() => {}}
      agent="claude"
      followUp={true}
      canChooseAgent={false}
      files={NO_FILES}
      aborting={false}
      onSend={async () => {}}
      onAbort={async () => {}}
      onRespond={async () => ({ status: "answered" })}
      onChangeModel={() => {}}
      onChangeReasoning={() => {}}
      subagentId={open}
      subagentStore={child.store}
      onOpenSubagent={setOpen}
      onCloseSubagent={() => setOpen(null)}
    />
  );
}

test("a running subagent shows a card and pill; its drill-in streams, pages back and closes on Escape", async () => {
  const child = childStore();
  await render(
    <div className="h-screen w-full">
      <Harness child={child} />
    </div>,
  );

  const card = page.getByRole("button", { name: "Explore, Running" });
  await expect.element(card).toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Subagents" })).toBeInTheDocument();

  await card.click();
  await expect.element(page.getByRole("button", { name: "Back to main chat" })).toBeInTheDocument();
  await expect.element(page.getByText("Child row 41")).toBeInTheDocument();
  await expect.element(page.getByRole("textbox", { name: "Message" })).not.toBeInTheDocument();

  // A live child update reaches the same renderer.
  child.state.set({
    ...child.state.getSnapshot(),
    items: [
      ...child.state.getSnapshot().items,
      { kind: "assistant-message", id: "child-live", text: "Live child answer", streaming: false },
    ],
  });
  await expect.element(page.getByText("Live child answer")).toBeInTheDocument();

  // Scrolling the child transcript to its top asks the store for the next older page, and the
  // prepended row is in the rendered transcript, not only in the store.
  const timeline = page.getByTestId("chat-timeline");
  timeline.element().scrollTop = 0;
  timeline.element().dispatchEvent(new Event("scroll", { bubbles: true }));
  await vi.waitFor(() => expect(child.loadOlder).toHaveBeenCalled());
  // Once the prepended row has rendered, scroll back to the top of the child transcript to see it.
  await expect.element(page.getByText("Older child row")).toBeInTheDocument();
  timeline.element().scrollTop = 0;
  timeline.element().dispatchEvent(new Event("scroll", { bubbles: true }));
  const older = page.getByText("Older child row");
  await expect.element(older).toBeVisible();
  // At the top of the child transcript: the page was prepended above the rows already read.
  const box = timeline.element().getBoundingClientRect();
  const rect = older.element().getBoundingClientRect();
  expect(rect.top).toBeGreaterThanOrEqual(box.top - 1);
  expect(rect.bottom).toBeLessThanOrEqual(box.bottom + 1);

  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByText("Explore the repo")).toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Back to main chat" }))
    .not.toBeInTheDocument();
});

test("a corral_managed subagent shows attention badge on pill, enables interactive composer, Stop button and user-request approval, and closes on Escape", async () => {
  const managed: ChatSubagentDescriptor = {
    id: "managed-1",
    parentSubagentId: null,
    origin: "corral_managed",
    kind: "pi",
    runId: null,
    toolCallId: null,
    title: "Pi Worker",
    subtitle: "corral/subagent/managed-1",
    status: "running",
    cwd: "/tmp/worktrees/subagents/managed-1",
    branch: "corral/subagent/managed-1",
    pendingRequestCount: 1,
    createdAt: 1,
    updatedAt: 1,
  };

  const main = new Store<ChatStoreSnapshot>(mainSnapshot([managed]));
  const childState = new Store<ChatStoreSnapshot>({
    loaded: true,
    live: true,
    epoch: "managed-child",
    sequence: 0,
    state: { ...IDLE_CHAT, turn: "working" },
    items: [
      { kind: "user-message", id: "u-child-1", text: "Refactor parser" },
      {
        kind: "user-request",
        id: "req-1",
        request: "confirm",
        title: "Approve file write?",
        body: null,
        options: [],
        placeholder: null,
        prefill: null,
        expiresAt: null,
        status: "pending",
      },
    ],
    hasOlder: false,
    oldestSeq: 1,
    loadingOlder: false,
    failure: null,
    subagents: [],
  });

  const onSendSubagent = vi.fn<
    (subagentId: string, text: string, mode: "prompt" | "steer" | "follow-up") => Promise<void>
  >(async () => {});
  const onAbortSubagent = vi.fn<(subagentId: string) => Promise<void>>(async () => {});
  const onRespondSubagent = vi.fn<
    (subagentId: string, requestId: string, value: unknown) => Promise<{ status: "answered" }>
  >(async (_subagentId, requestId, value) => {
    childState.set({
      ...childState.getSnapshot(),
      items: childState
        .getSnapshot()
        .items.map((item) =>
          item.kind === "user-request" && item.id === requestId
            ? { ...item, status: "answered", answer: value as boolean }
            : item,
        ),
    });
    main.set({
      ...main.getSnapshot(),
      subagents: [{ ...managed, pendingRequestCount: 0 }],
    });
    return { status: "answered" };
  });

  function ManagedHarness() {
    const [memory] = useState(() => chatTranscriptStore());
    const [open, setOpen] = useState<string | null>(null);
    return (
      <ChatView
        store={{
          subscribe: main.subscribe,
          getSnapshot: main.getSnapshot,
          setWatching: () => {},
          loadOlder: async () => {},
          loadWindow: async () => {},
          reloadHistory: async () => {},
          close: () => {},
        }}
        memory={memory}
        draft=""
        onDraftChange={() => {}}
        agent="claude"
        followUp={true}
        canChooseAgent={false}
        files={NO_FILES}
        aborting={false}
        onSend={async () => {}}
        onAbort={async () => {}}
        onRespond={async () => ({ status: "answered" })}
        onChangeModel={() => {}}
        onChangeReasoning={() => {}}
        subagentId={open}
        subagentStore={{
          subscribe: childState.subscribe,
          getSnapshot: childState.getSnapshot,
          setWatching: () => {},
          loadOlder: async () => {},
          loadWindow: async () => {},
          reloadHistory: async () => {},
          close: () => {},
        }}
        onOpenSubagent={setOpen}
        onCloseSubagent={() => setOpen(null)}
        onSendSubagent={onSendSubagent}
        onAbortSubagent={onAbortSubagent}
        onRespondSubagent={onRespondSubagent}
      />
    );
  }

  await render(
    <div className="h-screen w-full">
      <ManagedHarness />
    </div>,
  );

  // Floating pill shows the waiting attention badge.
  const pill = page.getByRole("button", { name: "Subagents, 1 waiting" });
  await expect.element(pill).toBeInTheDocument();
  await expect.element(page.getByText("1 waiting")).toBeInTheDocument();

  // Open the corral_managed subagent from the pill popover.
  await pill.click();
  await page.getByRole("button", { name: "Pi Worker, Blocked" }).click();

  // Header shows branch badge; composer, Stop button, and interactive user-request are visible.
  await expect.element(page.getByText("corral/subagent/managed-1")).toBeInTheDocument();
  await expect.element(page.getByText("Approve file write?")).toBeInTheDocument();
  const composer = page.getByRole("textbox", { name: "Message" });
  await expect.element(composer).toBeInTheDocument();

  // Answer the pending user-request.
  await page.getByRole("radio", { name: "Yes" }).click();
  await vi.waitFor(() =>
    expect(onRespondSubagent).toHaveBeenCalledWith("managed-1", "req-1", true),
  );

  // Send a corrective prompt via the composer.
  await composer.fill("Keep strict types");
  await page.getByRole("button", { name: "Steer" }).click();
  await vi.waitFor(() =>
    expect(onSendSubagent).toHaveBeenCalledWith("managed-1", "Keep strict types", "steer"),
  );

  // With empty draft while running, Stop button calls onAbortSubagent.
  const stopButton = page.getByRole("button", { name: "Stop" });
  await expect.element(stopButton).toBeInTheDocument();
  await stopButton.click();
  await vi.waitFor(() => expect(onAbortSubagent).toHaveBeenCalledWith("managed-1"));

  // Escape returns to main chat and the attention badge on the pill is cleared.
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("button", { name: "Subagents" })).toBeInTheDocument();
  await expect.element(page.getByText("1 waiting")).not.toBeInTheDocument();
});
