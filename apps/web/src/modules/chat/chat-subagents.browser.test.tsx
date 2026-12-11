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
      onRespond={async () => {}}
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

  // Scrolling the child transcript to its top asks the store for the next older page.
  const timeline = page.getByTestId("chat-timeline");
  timeline.element().scrollTop = 0;
  timeline.element().dispatchEvent(new Event("scroll", { bubbles: true }));
  await vi.waitFor(() => expect(child.loadOlder).toHaveBeenCalled());

  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByText("Explore the repo")).toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Back to main chat" }))
    .not.toBeInTheDocument();
});
