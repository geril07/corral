import type { ChatStoreSnapshot } from "@corral/client/chat-state";
import type { ChatStore } from "@corral/client/chat-store";
import { Store } from "@corral/client/store";
import type {
  ChatItem,
  ChatSessionState,
  ChatSubagentDescriptor,
  ChatSubagentResultItem,
  ChatUserMessage,
} from "@corral/protocol/chat";
import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { createRef, useState } from "react";
import { render } from "vitest-browser-react";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "../../common/ui/index.ts";
import { SubagentsPanel } from "./chat-subagents.tsx";
import { IDLE_CHAT } from "../../../test/recorded-chat.ts";
import type { SubagentPanel } from "./use-chat-session.ts";
import { ChatView, chatTranscriptStore } from "./index.ts";
import type { ChatFiles } from "./local-links.tsx";

const NO_FILES: ChatFiles = {
  resolve: async () => [],
  read: async () => {
    throw new Error("no file reads in this test");
  },
  open: async () => undefined,
};

const panel = page.getByRole("complementary", { name: "Subagents" });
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

function storeOf(state: Store<ChatStoreSnapshot>): ChatStore {
  return {
    subscribe: state.subscribe,
    getSnapshot: state.getSnapshot,
    setWatching: () => {},
    loadOlder: async () => {},
    loadWindow: async () => {},
    reloadHistory: async () => {},
    close: () => {},
  };
}

function snapshot(
  items: readonly ChatItem[],
  subagents: readonly ChatSubagentDescriptor[],
  state: ChatSessionState = IDLE_CHAT,
): ChatStoreSnapshot {
  return {
    loaded: true,
    live: true,
    epoch: "main",
    sequence: 0,
    state,
    items,
    hasOlder: false,
    oldestSeq: 1,
    loadingOlder: false,
    failure: null,
    subagents,
  };
}

function emptyChild(): ChatStore {
  return storeOf(new Store<ChatStoreSnapshot>(snapshot([], [], IDLE_CHAT)));
}

function childItems(): ChatItem[] {
  return Array.from({ length: 40 }, (_, index): ChatItem => ({
    kind: "notice",
    id: `notice-${index + 2}`,
    text: `Child row ${index + 2}`,
  }));
}

function pagingChild() {
  const items = childItems();
  const state = new Store<ChatStoreSnapshot>({
    ...snapshot(items, [], IDLE_CHAT),
    epoch: "child",
    hasOlder: true,
    oldestSeq: 2,
  });
  const loadOlder = vi.fn<() => Promise<void>>(async () => {
    const current = state.getSnapshot();
    if (!current.hasOlder) return;
    state.set({
      ...current,
      items: [{ kind: "notice", id: "notice-1", text: "Older child row" }, ...current.items],
      hasOlder: false,
      oldestSeq: 1,
    });
  });
  return {
    state,
    loadOlder,
    store: { ...storeOf(state), loadOlder },
  };
}

function Harness({
  main,
  child,
  opened,
  send,
  abort,
  respond,
}: {
  main: Store<ChatStoreSnapshot>;
  child: ChatStore;
  opened?: (id: string) => void;
  send?: (
    subagentId: string,
    text: string,
    mode: "prompt" | "steer" | "follow-up",
  ) => Promise<void>;
  abort?: (subagentId: string) => Promise<void>;
  respond?: (
    subagentId: string,
    requestId: string,
    value: unknown,
  ) => Promise<{ status: "answered" }>;
}) {
  const [memory] = useState(() => chatTranscriptStore());
  const [open, setOpen] = useState<SubagentPanel>("closed");
  const [draft, setDraft] = useState("");
  return (
    <ChatView
      store={storeOf(main)}
      memory={memory}
      draft={draft}
      onDraftChange={setDraft}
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
      panel={open}
      subagentStore={child}
      onPanelChange={(id) => {
        if (typeof id === "object") opened?.(id.subagentId);
        setOpen(id);
      }}
      {...(send === undefined ? {} : { onSendSubagent: send })}
      {...(abort === undefined ? {} : { onAbortSubagent: abort })}
      {...(respond === undefined ? {} : { onRespondSubagent: respond })}
    />
  );
}

test("a running subagent is a launch group; its row opens the child chat, which streams and pages", async () => {
  const child = pagingChild();
  const main = new Store<ChatStoreSnapshot>(snapshot([prompt, spawnedCall], [subagent]));
  await render(
    <div className="h-screen w-full">
      <Harness main={main} child={child.store} />
    </div>,
  );

  const parent = page.getByRole("textbox", { name: "Message" });
  await parent.fill("Parent draft");
  const timelineBefore = page.getByTestId("chat-timeline").element();
  await expect.element(panel).not.toBeInTheDocument();
  // No permanent `Subagents: N` bar above the composer.
  await expect.element(page.getByText(/Subagents:/)).not.toBeInTheDocument();
  const group = page.getByRole("button", { name: "1 subagent" });
  await expect.element(group).toBeInTheDocument();
  await group.click();

  const row = page.getByRole("button", { name: "Explore, Running" });
  await expect.element(row).toBeInTheDocument();
  await row.click();
  await expect.element(page.getByRole("button", { name: "Back to list" })).toBeInTheDocument();
  await expect.element(page.getByText("Child row 41")).toBeInTheDocument();
  await expect.element(panel.getByRole("textbox", { name: "Message" })).not.toBeInTheDocument();

  await expect.element(panel.getByText(/Read-only/)).toBeVisible();
  expect(panel.getByRole("button", { name: /Stop|Fork|Edit/ }).elements()).toHaveLength(0);
  expect(timelineBefore.isConnected).toBe(true);
  expect(timelineBefore.getBoundingClientRect().right).toBeLessThanOrEqual(
    panel.element().getBoundingClientRect().left + 1,
  );
  main.set({ ...main.getSnapshot(), subagents: [{ ...subagent, status: "completed" }] });
  await expect.element(panel.getByText("Completed")).toBeVisible();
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
  const timeline = panel.getByTestId("chat-timeline");
  timeline.element().scrollTop = 0;
  timeline.element().dispatchEvent(new Event("scroll", { bubbles: true }));
  await vi.waitFor(() => expect(child.loadOlder).toHaveBeenCalled());
  await expect.element(page.getByText("Older child row")).toBeInTheDocument();
  timeline.element().scrollTop = 0;
  timeline.element().dispatchEvent(new Event("scroll", { bubbles: true }));
  const older = page.getByText("Older child row");
  await expect.element(older).toBeVisible();
  const box = timeline.element().getBoundingClientRect();
  const rect = older.element().getBoundingClientRect();
  expect(rect.top).toBeGreaterThanOrEqual(box.top - 1);
  expect(rect.bottom).toBeLessThanOrEqual(box.bottom + 1);

  await userEvent.keyboard("{Escape}");
  await expect.element(parent).toHaveValue("Parent draft");
  await expect.element(page.getByRole("button", { name: "Explore, Completed" })).toHaveFocus();
  await expect.element(page.getByText("Explore the repo")).toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Back to list" })).not.toBeInTheDocument();
});

test("a corral_managed subagent is one row in the group: Waiting, interactive composer, Stop and Escape", async () => {
  const managed: ChatSubagentDescriptor = {
    id: "managed-1",
    parentSubagentId: null,
    origin: "corral_managed",
    kind: "pi",
    runId: "run-1",
    toolCallId: null,
    title: "Pi Worker",
    subtitle: "corral/subagent/managed-1",
    status: "waiting",
    startedAt: 1,
    endedAt: null,
    pendingRequestCount: 1,
    cwd: "/tmp/worktrees/subagents/managed-1",
    branch: "corral/subagent/managed-1",
    createdAt: 1,
    updatedAt: 1,
  };
  const main = new Store<ChatStoreSnapshot>(
    snapshot([{ ...prompt, turn: { startedAt: 1 } }, spawnedCall], [managed], {
      ...IDLE_CHAT,
      turn: "working",
      turnStartedAt: 1,
    }),
  );
  const childState = new Store<ChatStoreSnapshot>({
    ...snapshot(
      [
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
      [],
      { ...IDLE_CHAT, turn: "working" },
    ),
    epoch: "managed-child",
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
      subagents: [{ ...managed, status: "running", pendingRequestCount: 0 }],
    });
    return { status: "answered" };
  });

  await render(
    <div className="h-screen w-full">
      <Harness
        main={main}
        child={storeOf(childState)}
        send={onSendSubagent}
        abort={onAbortSubagent}
        respond={onRespondSubagent}
      />
    </div>,
  );

  const parent = page.getByRole("textbox", { name: "Message" });
  await parent.fill("Only for parent");
  const group = page.getByRole("button", { name: "1 subagent" });
  await expect.element(group).toBeInTheDocument();
  await group.click();
  const row = page.getByRole("button", { name: "Pi Worker, Waiting" });
  await expect.element(row).toBeInTheDocument();
  await row.click();

  await expect
    .element(page.getByText("To: Pi Worker · corral/subagent/managed-1"))
    .toBeInTheDocument();
  await expect.element(page.getByText("Approve file write?")).toBeInTheDocument();
  const composer = panel.getByRole("textbox", { name: "Message" });
  await expect.element(composer).toBeInTheDocument();

  await page.getByRole("radio", { name: "Yes" }).click();
  await vi.waitFor(() =>
    expect(onRespondSubagent).toHaveBeenCalledWith("managed-1", "req-1", true),
  );

  await composer.fill("Keep strict types");
  await panel.getByRole("button", { name: "Steer" }).click();
  await vi.waitFor(() =>
    expect(onSendSubagent).toHaveBeenCalledWith("managed-1", "Keep strict types", "steer"),
  );

  // With the draft empty while running, the composer's Stop stops this child only.
  const stopButton = panel.getByRole("button", { name: "Stop" });
  await expect.element(stopButton).toBeInTheDocument();
  await stopButton.click();
  await vi.waitFor(() => expect(onAbortSubagent).toHaveBeenCalledWith("managed-1"));

  await expect
    .element(page.getByRole("textbox", { name: "Message" }).first())
    .toHaveValue("Only for parent");
  // Escape returns to the main chat; the answered request is no longer a waiting state.
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("button", { name: "1 subagent" })).toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Pi Worker, Running" }))
    .toBeInTheDocument();
});

test("subagents after the parent's answer: one card between the fold and the answer, with its own disclosure", async () => {
  const now = Date.now();
  const firstEnd = now - 30_000;
  const firstStart = firstEnd - 148_000;
  const secondStart = now - 20_000;
  const items: ChatItem[] = [
    {
      kind: "user-message",
      id: "u1",
      text: "Ship both checks",
      turn: { startedAt: firstStart },
    },
    {
      kind: "tool-call",
      id: "tool:t1",
      name: "Task",
      arguments: '{"task":"Launching researcher"}',
      status: "done",
      output: null,
      diff: null,
    },
    {
      kind: "tool-call",
      id: "tool:t2",
      name: "Task",
      arguments: '{"task":"Launching reviewer"}',
      status: "done",
      output: null,
      diff: null,
    },
    { kind: "assistant-message", id: "a1", text: "Both launched.", streaming: false },
  ];
  const first: ChatSubagentDescriptor = {
    ...subagent,
    id: "d1",
    toolCallId: "t1",
    title: "Researcher",
    status: "completed",
    startedAt: firstStart,
    endedAt: firstEnd,
    resultPreview: "Found the failing suite.",
    model: "claude-sonnet-4",
  };
  const second: ChatSubagentDescriptor = {
    ...subagent,
    id: "d2",
    toolCallId: "t2",
    title: "Reviewer",
    status: "waiting",
    startedAt: secondStart,
    endedAt: null,
    model: "claude-sonnet-4",
  };
  const main = new Store<ChatStoreSnapshot>(
    snapshot(items, [first, second], {
      ...IDLE_CHAT,
      turn: "settled",
      turnStartedAt: firstStart,
      turnEndedAt: firstEnd,
    }),
  );
  await render(
    <div className="h-screen w-full">
      <Harness main={main} child={emptyChild()} />
    </div>,
  );

  // Strict order: the collapsed `Worked` fold, the launch card, then the parent's answer.
  const timeline = page.getByTestId("chat-timeline").element();
  const top = (key: string) => {
    const row = timeline.querySelector(`[data-row-key="${key}"]`);
    if (row === null) throw new Error(`row ${key} is missing`);
    return row.getBoundingClientRect().top;
  };
  expect(top("turn:u1")).toBeLessThan(top("subagent-group:u1"));
  expect(top("subagent-group:u1")).toBeLessThan(top("a1"));

  const group = page.getByRole("button", { name: "2 subagents" });
  await expect.element(group).toBeInTheDocument();
  await expect.element(page.getByText("1 waiting · 1 done")).toBeInTheDocument();

  // Expanding the card shows both members; the finished one's clock has stopped at its duration.
  await group.click();
  const researcher = page.getByRole("button", { name: "Researcher, Completed" });
  const reviewer = page.getByRole("button", { name: "Reviewer, Waiting" });
  await expect.element(researcher).toBeInTheDocument();
  await expect.element(reviewer).toBeInTheDocument();
  expect(researcher.element().querySelector("[data-subagent-trace]")?.textContent).toBe("2m 28s");

  // The group's own clock keeps running while anyone is still waiting.
  const timer = group.element().querySelector("[data-subagent-group-timer]");
  if (timer === null) throw new Error("the group has no timer");
  const ticking = timer.textContent;
  await vi.waitFor(() => expect(timer.textContent).not.toBe(ticking), { timeout: 3000 });

  // The known model is in the row's tooltip on keyboard focus.
  await userEvent.keyboard("{Tab}");
  reviewer.element().focus();
  await expect.element(page.getByText("Waiting · claude-sonnet-4")).toBeInTheDocument();

  // Expanding the fold shows the delegation call, keeps the card open, and never duplicates it.
  await page.getByRole("button", { name: /^Worked/ }).click();
  await expect.element(page.getByText("Launching researcher")).toBeInTheDocument();
  await expect.element(researcher).toBeInTheDocument();
  expect(page.getByRole("button", { name: "2 subagents" }).elements()).toHaveLength(1);

  // Collapsing the card leaves the fold open: the two disclosures are independent.
  await page.getByRole("button", { name: "2 subagents" }).click();
  await expect.element(researcher).not.toBeInTheDocument();
  await expect.element(page.getByText("Launching researcher")).toBeInTheDocument();

  // The last member finishes: the summary and the stopped clock follow the store.
  main.set({
    ...main.getSnapshot(),
    subagents: [{ ...first }, { ...second, status: "completed", endedAt: now }],
  });
  await expect.element(page.getByText("2 done")).toBeInTheDocument();
  await page.getByRole("button", { name: "2 subagents" }).click();
  const stopped = group.element().querySelector("[data-subagent-group-timer]")?.textContent;
  await new Promise((resolve) => setTimeout(resolve, 1200));
  expect(group.element().querySelector("[data-subagent-group-timer]")?.textContent).toBe(stopped);
});

test("one finished subagent reads the same in the group and in its result row, and both open its chat", async () => {
  const endedAt = new Date();
  endedAt.setHours(11, 50, 0, 0);
  const finishedAt = endedAt.getTime();
  const startedAt = finishedAt - 148_000;
  const report = (id: string, title: string, status: ChatSubagentResultItem["status"]) => {
    const item: ChatSubagentResultItem = {
      kind: "subagent-result",
      id,
      subagentId: "d1",
      origin: "provider_native",
      agentKind: "claude",
      title,
      model: "claude-sonnet-4",
      status,
      endedAt: status === "completed" ? finishedAt : finishedAt - 1_000,
      resultPreview:
        status === "completed"
          ? "**Done:** the parser fix"
          : status === "failed"
            ? "The build broke"
            : null,
    };
    return item;
  };
  const descriptor: ChatSubagentDescriptor = {
    ...subagent,
    id: "d1",
    toolCallId: "t1",
    title: "Explore",
    status: "completed",
    startedAt,
    endedAt: finishedAt,
    resultPreview: "**Done:** the parser fix",
    model: "claude-sonnet-4",
  };
  const items: ChatItem[] = [
    prompt,
    {
      kind: "tool-call",
      id: "tool:t1",
      name: "Task",
      arguments: '{"task":"Launching helpers"}',
      status: "done",
      output: null,
      diff: null,
    },
    { kind: "assistant-message", id: "a1", text: "Done.", streaming: false },
    report("r1", "Explore", "completed"),
    report("r2", "Boom", "failed"),
    report("r3", "Quiet", "canceled"),
  ];
  const opened: string[] = [];
  await render(
    <div className="h-screen w-full">
      <Harness
        main={new Store<ChatStoreSnapshot>(snapshot(items, [descriptor]))}
        child={emptyChild()}
        opened={(id) => opened.push(id)}
      />
    </div>,
  );

  await page.getByRole("button", { name: "1 subagent" }).click();
  const groupRow = page.getByRole("button", { name: "Explore, Completed" });
  await expect.element(groupRow).toBeInTheDocument();
  // The row's own duration, the result's outcome and local completion time.
  expect(groupRow.element().querySelector("[data-subagent-trace]")?.textContent).toBe("2m 28s");
  const finished = page.getByRole("button", { name: "Explore, Finished" });
  await expect.element(finished).toBeInTheDocument();
  const localTime = new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
  }).format(endedAt);
  expect(finished.element().querySelector("[data-subagent-trace]")?.textContent).toBe(
    `Finished ${localTime}`,
  );
  // The same plain preview in both places, with no raw Markdown.
  expect(page.getByText("Done: the parser fix").elements()).toHaveLength(2);
  expect(document.body.textContent).not.toContain("**");

  await finished.click();
  await expect.element(page.getByRole("button", { name: "Back to list" })).toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  await groupRow.click();
  await expect.element(page.getByRole("button", { name: "Back to list" })).toBeInTheDocument();
  expect(opened).toEqual(["d1", "d1"]);
  await userEvent.keyboard("{Escape}");

  // Failure and cancel each keep their own status in colour-independent words.
  await expect.element(page.getByRole("button", { name: "Boom, Failed" })).toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Quiet, Canceled" })).toBeInTheDocument();
  await expect.element(page.getByText("The build broke")).toBeInTheDocument();
});

const permission: ChatItem = {
  kind: "user-request",
  id: "subagent:permission:toolu_1:p1",
  request: "confirm",
  category: "permission",
  title: "Explore: Allow read?",
  body: null,
  options: [],
  placeholder: null,
  prefill: null,
  expiresAt: null,
  status: "pending",
};

test("parent wait tracks only linked active members, prioritizes permission and survives one stop", async () => {
  const now = Date.now();
  const managed: ChatSubagentDescriptor = {
    ...subagent,
    id: "managed",
    origin: "corral_managed",
    stoppable: true,
    title: "Review",
    startedAt: now - 125000,
  };
  const other = { ...subagent, id: "other", title: "Unrelated" };
  const agents = [managed, { ...subagent, startedAt: now - 65000 }, other];
  const wait = {
    ...IDLE_CHAT,
    turn: "settled" as const,
    waitingOnSubagents: { startedAt: now - 75000, subagentIds: [managed.id, subagent.id] },
  };
  const items = [...childItems(), prompt, spawnedCall];
  const main = new Store(snapshot(items, agents, { ...wait, turn: "working" }));
  const pending = Promise.withResolvers<void>();
  const abort = vi.fn<(id: string) => Promise<void>>(() => pending.promise);
  await render(
    <div className="h-screen">
      <Harness main={main} child={emptyChild()} abort={abort} />
    </div>,
  );
  const header = page.getByRole("button", { name: /^Waiting/ });
  await expect.element(header).not.toBeInTheDocument();
  main.set(snapshot(items, agents, wait));
  await expect.element(header).toHaveAccessibleName("Waiting for 2 subagents");
  await header.click();
  expect(page.getByRole("button", { name: "Review, Running" }).element().textContent).toContain(
    "2m",
  );
  expect(page.getByRole("button", { name: "Explore, Running" }).element().textContent).toContain(
    "1m",
  );
  await expect.element(page.getByText("Unrelated")).not.toBeInTheDocument();
  const stop = page.getByRole("button", { name: "Stop" });
  await stop.click();
  await expect.element(stop).toBeDisabled();
  expect(abort.mock.calls).toEqual([[managed.id]]);
  pending.resolve();
  const remaining: ChatSubagentDescriptor[] = [{ ...managed, status: "canceled" }, subagent, other];
  main.set(snapshot(items, remaining, wait));
  await expect.element(header).toHaveAccessibleName("Waiting · Explore");
  expect(header.element().textContent).toMatch(/1m 1\ds/);
  const transcript = page.getByTestId("chat-timeline").element();
  transcript.scrollTop = 0;
  transcript.dispatchEvent(new Event("scroll", { bubbles: true }));
  await expect.element(page.getByText("Child row 2", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Explore, Running" }).click();
  await expect.element(panel).toBeVisible();
  expect(transcript.scrollTop).toBe(0);
  main.set(snapshot([...items, permission], remaining, wait));
  await expect.element(header).not.toBeInTheDocument();
  await expect.element(page.getByRole("heading", { name: permission.title })).toBeVisible();
  main.set(snapshot(items, remaining, wait));
  await expect.element(header).toBeVisible();
  main.set(snapshot(items, remaining, { ...wait, waitingOnSubagents: null }));
  await expect.element(header).not.toBeInTheDocument();
  main.set(snapshot(items, remaining, { ...wait, turn: "working" }));
  await expect.element(header).not.toBeInTheDocument();
  expect(transcript.scrollTop).toBe(0);
  await page.getByRole("button", { name: /Scroll to end/ }).click();
  await expect.element(page.getByRole("button", { name: "3 subagents" })).toBeVisible();
  await panel.getByRole("button", { name: "Close subagents" }).click();
  await expect.element(page.getByRole("textbox", { name: "Message" })).toHaveFocus();
});

test("OpenCode permission stays in the parent and nested completed history is navigable", async () => {
  const agents: ChatSubagentDescriptor[] = Array.from({ length: 6 }, (_, i) => ({
    ...subagent,
    kind: "opencode",
    id: i === 0 ? subagent.id : String(i),
    parentSubagentId: i === 0 ? null : i === 1 ? subagent.id : String(i - 1),
    title: i < 2 ? "Explore" : `Agent ${i}`,
    status: i === 0 ? "waiting" : "completed",
  }));
  const main = new Store(snapshot([prompt, spawnedCall, permission], agents));
  await render(
    <div className="h-screen">
      <Harness main={main} child={storeOf(new Store(snapshot([permission], [])))} />
    </div>,
  );
  await page.getByRole("button", { name: "1 subagent" }).click();
  await page.getByRole("button", { name: "Explore, Waiting" }).click();
  await expect.element(page.getByRole("heading", { name: permission.title })).toBeVisible();
  await expect.element(panel.getByRole("radio")).not.toBeInTheDocument();
  await panel.getByRole("button", { name: "Back to list" }).click();
  await expect.element(panel.getByText("opencode · Explore").first()).toBeVisible();
  const rows = panel.getByRole("listitem").elements();
  expect(rows).toHaveLength(6);
  const left = rows.map((row) => row.querySelector("button")?.getBoundingClientRect().left ?? 0);
  expect(left[3]).toBeGreaterThan(left[0] ?? 0);
  expect(left[5]).toBe(left[3]);
  await panel.getByRole("button", { name: /Agent 5/ }).click();
  await expect.element(panel.getByText("Completed")).toBeVisible();
});

test("history read failure keeps status and retry; removed history loses its result link", async () => {
  const result: ChatSubagentResultItem = {
    kind: "subagent-result",
    id: "result",
    subagentId: subagent.id,
    agentKind: "claude",
    origin: "provider_native",
    title: "Explore",
    status: "completed",
    endedAt: 1,
    resultPreview: null,
  };
  const main = new Store(snapshot([prompt, result], [{ ...subagent, status: "completed" }]));
  const child = new Store<ChatStoreSnapshot>({
    ...snapshot([], []),
    loaded: false,
    live: false,
    failure: { code: "ERROR", message: "Read failed" },
  });
  const setWatching = vi.fn<(watch: boolean) => void>((watch: boolean) => {
    if (watch) child.set(snapshot(childItems(), []));
  });
  await render(
    <div className="h-screen">
      <Harness main={main} child={{ ...storeOf(child), setWatching }} />
    </div>,
  );
  const link = page.getByRole("button", { name: "Explore, Finished" });
  await link.click();
  await expect.element(panel.getByText("Completed")).toBeVisible();
  await panel.getByRole("button", { name: "Retry" }).click();
  await expect.element(panel.getByText("Child row 41")).toBeVisible();
  main.set(snapshot([prompt, result], []));
  await expect.element(panel.getByText("Subagent unavailable")).toBeVisible();
  await expect.element(link).not.toBeInTheDocument();
  await panel.getByRole("button", { name: "Back to list" }).click();
  await expect.element(panel.getByText("No subagents yet")).toBeVisible();
});

test("Escape dismisses a child menu before closing the panel", async () => {
  const close = vi.fn<() => void>();
  await render(
    <SubagentsPanel
      panel={createRef()}
      selected={subagent}
      agents={[subagent]}
      detail
      onOpen={() => {}}
      onBack={() => {}}
      onClose={close}
    >
      <DropdownMenu>
        <DropdownMenuTrigger>Open menu</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem>Rename…</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </SubagentsPanel>,
  );
  const opener = panel.getByRole("button", { name: "Open menu" });
  await opener.click();
  await expect.element(page.getByRole("menu")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(opener).toHaveFocus();
  expect(close).not.toHaveBeenCalled();
  await userEvent.keyboard("{Escape}");
  expect(close).toHaveBeenCalledOnce();
});
