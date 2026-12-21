import { resolveKeymap } from "@corral/client/resolve-keymap";
import type { ConnectionState } from "@corral/client/connection-state";
import type { CorralClient } from "@corral/client/corral-client";
import { Store } from "@corral/client/store";
import type { ChatQueuedMessage, ChatSessionState, ChatUserMessage } from "@corral/protocol/chat";
import {
  COMPOSER_INLINE_ATTACHMENTS,
  COMPOSER_REVIEW_COMMENTS,
  type ReviewCommentRecord,
} from "@corral/protocol/composer-context";
import { defaultClientConfig, type LaunchProfile } from "@corral/protocol/config";
import type { Project, Session, Task } from "@corral/protocol/rpc";
import { useState } from "react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { cleanup, render } from "vitest-browser-react";
import { stubClipboard } from "../../../test/clipboard.ts";
import { createGitRepo } from "../../../test/git-repo.ts";
import { realServerClients } from "../../../test/real-client.ts";
import { IDLE_CHAT, recorded, scriptedChat, workingChat } from "../../../test/recorded-chat.ts";
import { renderApp } from "../../../test/render-app.tsx";
import { ToastProvider, TooltipProvider } from "../../common/ui/index.ts";
import { CorralClientProvider } from "../connection/index.ts";
import { ReviewFeedbackBar } from "../files/index.ts";
import { AppearanceProvider } from "../settings/index.ts";
import { useTaskWorkspace } from "../shell/index.ts";
import { UserMessageItem } from "./chat-items.tsx";
import { chatTranscriptStore } from "./chat-transcript.ts";
import { ChatView } from "./chat-view.tsx";
import { LocalLinks, type ChatFileOpenOptions, type ChatFiles } from "./local-links.tsx";
import { formatReviewCommentReference, reviewCommentsStore } from "./review-comments-store.ts";
import type { QueuedEdit } from "./use-queued-edit.ts";

const { newClient } = realServerClients();

const PROJECT: Project = {
  id: "proj-rc",
  name: "Corral",
  path: "/tmp/corral",
  defaultBaseBranch: "main",
  pinnedAt: null,
};

const PI_PROFILE: LaunchProfile = {
  id: "pi-default",
  agent: "pi",
  name: "Pi Default",
  model: "stub-1",
  provider: null,
  env: [],
  revision: "rev-1",
};

const QUOTE_RECORD: ReviewCommentRecord = {
  id: "rc_quote_1",
  path: "src/app.ts",
  source: "file",
  scope: "selection",
  section: "File excerpt",
  comment: "",
  excerpt: "export const answer = 42;",
  fenceLanguage: "ts",
  startLine: 5,
  endLine: 8,
};

const COMMENT_RECORD: ReviewCommentRecord = {
  id: "rc_comment_1",
  path: "apps/web/src/modules/shell/task-tabs.ts",
  source: "file",
  scope: "selection",
  section: "File comment",
  comment: "Handle the new changes tab id here too.",
  excerpt: "export function tabId(tab: TaskTab): string {",
  fenceLanguage: "ts",
  startLine: 40,
  endLine: 45,
  outdated: true,
};

const chats: Array<ReturnType<typeof scriptedChat>> = [];
afterEach(async () => {
  await cleanup();
  for (const chat of chats.splice(0)) chat.close();
  reviewCommentsStore.resetMemory();
  window.localStorage.clear();
});

function makeStubClient(
  features: readonly string[] = [COMPOSER_INLINE_ATTACHMENTS, COMPOSER_REVIEW_COMMENTS],
): CorralClient {
  const connectionState = new Store<ConnectionState>({ status: "connected" });
  const chatCapabilities = new Store({
    loaded: true,
    failed: false,
    drivers: [
      {
        kind: "pi" as const,
        steer: true,
        followUp: true,
        approvals: true,
        modelSwitch: true,
        reasoningLevels: true,
        slashCommands: false,
        skills: false,
      },
    ],
  });
  const modelMemory = new Store({ loaded: true, memory: null, revision: 0 });
  const emptyPrefs = new Store({ loaded: true, items: [] });
  const emptyFailure = new Store<string | undefined>(undefined);
  const emptyTasks = new Store({ loaded: true, tasks: [] });
  const projectsStore = new Store({ loaded: true, projects: [PROJECT] });
  const configStore = new Store({
    loaded: true,
    profiles: [PI_PROFILE],
    config: defaultClientConfig("/tmp/corral"),
  });
  return {
    chatCapabilities,
    modelMemory,
    modelPreferences: {
      subscribe: emptyPrefs.subscribe,
      getSnapshot: emptyPrefs.getSnapshot,
      failure: { subscribe: emptyFailure.subscribe, getSnapshot: emptyFailure.getSnapshot },
      retry: () => undefined,
    },
    tasks: { subscribe: emptyTasks.subscribe, getSnapshot: emptyTasks.getSnapshot },
    projects: { subscribe: projectsStore.subscribe, getSnapshot: projectsStore.getSnapshot },
    config: { subscribe: configStore.subscribe, getSnapshot: configStore.getSnapshot },
    connection: {
      state: connectionState,
      api: {
        server: {
          info: vi.fn<() => Promise<unknown>>(async () => ({
            protocolVersion: 1,
            serverId: "server-test-id-000000",
            features,
            principal: { id: "local", kind: "local-bootstrap", scopes: ["read", "write"] },
          })),
        },
        models: {
          catalog: vi.fn<() => Promise<unknown>>(async () => ({
            models: [],
            status: "ready",
            fetchedAt: null,
            message: null,
          })),
        },
        files: {
          search: vi.fn<() => Promise<unknown>>(async () => ({ entries: [], truncated: false })),
        },
        chat: {
          commandsCatalog: vi.fn<() => Promise<unknown>>(async () => ({
            commands: [],
            skills: [],
          })),
        },
      },
    },
  } as unknown as CorralClient;
}

function ChatHarness({
  sessionId,
  client,
  initialDraft,
  initialState = IDLE_CHAT,
  onSend,
  onEditQueued,
  onOpenFile,
}: {
  sessionId: string;
  client: CorralClient;
  initialDraft: string;
  initialState?: ChatSessionState | undefined;
  onSend: (
    text: string,
    mode: string,
    submitted: string,
    attachmentIds?: string[],
    reviewComments?: ReviewCommentRecord[],
  ) => Promise<void>;
  onEditQueued?: QueuedEdit | undefined;
  onOpenFile?: ((path: string, options?: ChatFileOpenOptions) => void) | undefined;
}) {
  const [draft, setDraft] = useState(initialDraft);
  const [chat] = useState(() => {
    const next = scriptedChat(recorded([], { state: initialState }));
    chats.push(next);
    return next;
  });
  const [memory] = useState(() => chatTranscriptStore());
  const files: ChatFiles = {
    resolve: async () => [],
    read: async () => {
      throw new Error("no reads");
    },
    open: async () => undefined,
    openFile: onOpenFile,
  };
  return (
    <CorralClientProvider client={client}>
      <TooltipProvider>
        <ToastProvider>
          <div className="flex h-screen flex-col">
            <ChatView
              sessionId={sessionId}
              store={chat.store}
              memory={memory}
              files={files}
              draft={draft}
              onDraftChange={setDraft}
              agent="pi"
              followUp
              steer
              canChooseAgent={false}
              onRespond={async () => ({ status: "answered" })}
              onSend={onSend}
              onEditQueued={onEditQueued}
              aborting={false}
              onAbort={async () => undefined}
              onChangeModel={() => undefined}
              onChangeReasoning={() => undefined}
            />
          </div>
        </ToastProvider>
      </TooltipProvider>
    </CorralClientProvider>
  );
}

test("composer renders review-comment quote & comment chips with details popover, Open file, and bidirectional removal", async () => {
  const sessionId = "sess-rc-chips";
  reviewCommentsStore.addMany(sessionId, [QUOTE_RECORD, COMMENT_RECORD]);
  const initialDraft = `Please review ${formatReviewCommentReference(QUOTE_RECORD)} and ${formatReviewCommentReference(COMMENT_RECORD)}`;
  const onOpenFile = vi.fn<(path: string, options?: ChatFileOpenOptions) => void>();
  const onSend = vi.fn<() => Promise<void>>(async () => undefined);
  const client = makeStubClient();

  await render(
    <ChatHarness
      sessionId={sessionId}
      client={client}
      initialDraft={initialDraft}
      onSend={onSend}
      onOpenFile={onOpenFile}
    />,
  );

  const quoteChip = page.getByRole("button", { name: "File excerpt, app.ts · L5–8" });
  const commentChip = page.getByRole("button", { name: "Review comment, task-tabs.ts · L40–45" });
  await expect.element(quoteChip).toBeVisible();
  await expect.element(commentChip).toBeVisible();

  // Open the comment chip popover and verify details + Open file.
  await commentChip.click();
  await expect.element(page.getByText("apps/web/src/modules/shell/task-tabs.ts")).toBeVisible();
  await expect.element(page.getByText("Handle the new changes tab id here too.")).toBeVisible();
  await expect.element(page.getByText("Outdated")).toBeVisible();
  await page.getByRole("button", { name: "Open file" }).click();
  expect(onOpenFile).toHaveBeenCalledWith("apps/web/src/modules/shell/task-tabs.ts", {
    line: 40,
    endLine: 45,
  });

  // Reopen the comment chip popover and click Remove -> deletes from store and strips inline chip.
  await commentChip.click();
  await page.getByRole("button", { name: "Remove" }).click();
  await expect.element(commentChip).not.toBeInTheDocument();
  expect(reviewCommentsStore.get(sessionId).map((c) => c.id)).toEqual(["rc_quote_1"]);

  // Deleting the remaining chip via Backspace in PromptEditor also removes it from the store.
  const editor = page.getByRole("textbox", { name: "Message" });
  await editor.click();
  await userEvent.keyboard("{End}");
  // Backspace through " and " + the quote chip.
  for (let i = 0; i < 6; i += 1) {
    // oxlint-disable-next-line no-await-in-loop -- sequential keystrokes into editor
    await userEvent.keyboard("{Backspace}");
  }
  await expect.poll(() => reviewCommentsStore.get(sessionId).length).toBe(0);
});

test("sent user message renders quotes, comments with details popover, Open file, and safe unresolved fallback", async () => {
  const onOpenFile = vi.fn<(path: string, options?: ChatFileOpenOptions) => void>();
  const files: ChatFiles = {
    resolve: async () => [],
    read: async () => {
      throw new Error("no reads");
    },
    open: async () => undefined,
    openFile: onOpenFile,
  };
  const item: ChatUserMessage = {
    kind: "user-message",
    id: "u-sent-1",
    text: [
      `Quote ${formatReviewCommentReference(QUOTE_RECORD)}`,
      `Comment ${formatReviewCommentReference(COMMENT_RECORD)}`,
      "Legacy [missing.ts · L1](corral-context://v1/review-comment/rc_missing)",
    ].join(" "),
    reviewComments: [QUOTE_RECORD, COMMENT_RECORD],
  };

  await render(
    <TooltipProvider>
      <LocalLinks files={files} texts={[item.text]}>
        <UserMessageItem item={item} />
      </LocalLinks>
    </TooltipProvider>,
  );

  // Unresolved token falls back safely without crashing.
  await expect.element(page.getByText("missing.ts · L1")).toBeVisible();

  // Quote chip opens popover with excerpt and Open file.
  const quoteChip = page.getByRole("button", { name: "File excerpt, app.ts · L5–8" });
  await quoteChip.click();
  await expect.element(page.getByText("export const answer = 42;")).toBeVisible();
  await page.getByRole("button", { name: "Open file" }).click();
  expect(onOpenFile).toHaveBeenCalledWith("src/app.ts", {
    line: 5,
    endLine: 8,
  });

  // Comment chip opens popover with comment text and Outdated badge.
  const commentChip = page.getByRole("button", { name: "Review comment, task-tabs.ts · L40–45" });
  await commentChip.click();
  await expect.element(page.getByText("Handle the new changes tab id here too.")).toBeVisible();
  await expect.element(page.getByText("Outdated")).toBeVisible();
});

test("capability-gated send passes structured reviewComments with partial ack, and falls back to inline Markdown on older servers", async () => {
  // 1. Modern server with composer.reviewComments.v1 + concurrent edit survival (partial ack).
  const sessionId = "sess-rc-modern";
  reviewCommentsStore.addMany(sessionId, [QUOTE_RECORD, COMMENT_RECORD]);
  let releaseSend!: () => void;
  const sendCalls: Array<{ text: string; reviewComments?: ReviewCommentRecord[] | undefined }> = [];
  type SendFn = (
    text: string,
    mode: string,
    submitted: string,
    attachmentIds?: string[],
    reviewComments?: ReviewCommentRecord[],
  ) => Promise<void>;
  const onSend = vi.fn<SendFn>(async (text, _mode, _submitted, _attachmentIds, reviewComments) => {
    sendCalls.push({ text, reviewComments });
    await new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
  });
  const modernClient = makeStubClient([COMPOSER_INLINE_ATTACHMENTS, COMPOSER_REVIEW_COMMENTS]);
  await render(
    <ChatHarness
      sessionId={sessionId}
      client={modernClient}
      initialDraft={`Check ${formatReviewCommentReference(QUOTE_RECORD)} ${formatReviewCommentReference(COMMENT_RECORD)}`}
      onSend={onSend}
    />,
  );
  // Wait for server.info capability fetch to settle.
  await expect
    .poll(
      () => (modernClient.connection.api.server.info as ReturnType<typeof vi.fn>).mock.calls.length,
    )
    .toBeGreaterThan(0);

  await page.getByRole("button", { name: "Send" }).click();
  await expect.poll(() => sendCalls.length).toBe(1);
  expect(sendCalls[0]?.reviewComments?.map((c) => c.id)).toEqual(["rc_quote_1", "rc_comment_1"]);

  // Concurrently edit rc_comment_1 while send is in flight -> its revision increments so it survives!
  reviewCommentsStore.update(sessionId, "rc_comment_1", (current) => ({
    ...current,
    comment: "Edited concurrently while sending.",
  }));
  releaseSend();

  await expect
    .poll(() => reviewCommentsStore.get(sessionId).map((c) => c.id))
    .toEqual(["rc_comment_1"]);
  expect(reviewCommentsStore.get(sessionId)[0]?.comment).toBe("Edited concurrently while sending.");

  await cleanup();

  // 2. Older server WITHOUT composer.reviewComments.v1 -> no reviewComments field, clean Markdown in text.
  const oldSessionId = "sess-rc-old";
  reviewCommentsStore.add(oldSessionId, COMMENT_RECORD);
  const oldCalls: Array<{ text: string; reviewComments?: ReviewCommentRecord[] | undefined }> = [];
  const oldSend = vi.fn<SendFn>(async (text, _mode, _submitted, _attachmentIds, reviewComments) => {
    oldCalls.push({ text, reviewComments });
  });
  const oldClient = makeStubClient([COMPOSER_INLINE_ATTACHMENTS]);
  await render(
    <ChatHarness
      sessionId={oldSessionId}
      client={oldClient}
      initialDraft={`Please fix ${formatReviewCommentReference(COMMENT_RECORD)}`}
      onSend={oldSend}
    />,
  );
  await expect
    .poll(
      () => (oldClient.connection.api.server.info as ReturnType<typeof vi.fn>).mock.calls.length,
    )
    .toBeGreaterThan(0);

  await page.getByRole("button", { name: "Send" }).click();
  await expect.poll(() => oldCalls.length).toBe(1);
  expect(oldCalls[0]?.reviewComments).toBeUndefined();
  expect(oldCalls[0]?.text).toContain("## apps/web/src/modules/shell/task-tabs.ts");
  expect(oldCalls[0]?.text).toContain("Handle the new changes tab id here too.");
  expect(oldCalls[0]?.text).not.toContain("corral-context://");
  expect(oldCalls[0]?.text).not.toContain("<corral_context");
  expect(reviewCommentsStore.get(oldSessionId)).toHaveLength(0);
});

test("FileViewer feedback bar copies without clearing, exits maximize on Go to chat, sends feedback, and chat.rewind restores reviewComments", async () => {
  const written: string[] = [];
  const clipboard = stubClipboard(async (text) => {
    written.push(text);
  });
  try {
    const client = newClient();
    await expect.poll(() => client.connection.state.getSnapshot().status).toBe("connected");
    const repo = await createGitRepo("rc-feedback-repo", [], {
      "src/app.ts": "export const a = 1;\nexport const b = 2;\nexport const answer = 42;\n",
    });
    const project = await client.connection.api.projects.add({ path: repo });
    const task = await client.connection.api.tasks.create({
      projectId: project.id,
      title: "Feedback task",
      workspace: { type: "main-worktree" },
      agent: { kind: "pi" },
    });
    const sessionId = task.primarySessionId!;

    // Seed pending review comment for the primary session + open FileViewer in maximized companion group.
    reviewCommentsStore.add(sessionId, { ...QUOTE_RECORD, startLine: 3, endLine: 3 });
    window.localStorage.setItem(
      `corral.task-tabs.${task.id}`,
      JSON.stringify({
        version: 2,
        tabs: [
          { kind: "session", sessionId, group: "main", order: 0 },
          { kind: "file", path: "src/app.ts", group: "companion", order: 0 },
        ],
        active: {
          main: `session:${sessionId}`,
          companion: "file:src/app.ts",
        },
        focused: "companion",
        expanded: "companion",
        companionWidth: 600,
      }),
    );

    await renderApp(client, [`/?project=${project.id}&task=${task.id}`]);

    const feedbackGroup = page.getByRole("group", { name: "Review feedback" });
    await expect.element(feedbackGroup).toBeVisible();
    await expect.element(feedbackGroup.getByText("1")).toBeVisible();

    // 1. Copy review comments: writes clean Markdown + toast, does NOT clear draft.
    await feedbackGroup.getByRole("button", { name: "Copy review comments" }).click();
    await expect.element(page.getByText("Copied review comments")).toBeVisible();
    expect(written.at(-1)).toContain("## src/app.ts");
    expect(written.at(-1)).toContain("export const answer = 42;");
    expect(reviewCommentsStore.get(sessionId)).toHaveLength(1);

    // 2. Go to chat: exits companion maximize and focuses the primary chat composer.
    await feedbackGroup.getByRole("button", { name: "Go to chat" }).click();
    const composer = page.getByRole("textbox", { name: "Message" });
    await expect.element(composer).toBeVisible();
    await expect
      .poll(() => document.activeElement?.getAttribute("data-session-id"))
      .toBe(sessionId);

    // 3. Send feedback from FileViewer header: dispatches & clears sent comments.
    await feedbackGroup.getByRole("button", { name: "Send feedback" }).click();
    await expect.poll(() => reviewCommentsStore.get(sessionId).length).toBe(0);
    await expect.element(feedbackGroup).not.toBeInTheDocument();

    // Verify the sent message appears in the transcript with the review comment chip.
    await expect
      .element(page.getByRole("button", { name: "File excerpt, app.ts · L3" }))
      .toBeVisible();

    // 4. Rewind ("Edit from here") restores the review comment back into reviewCommentsStore & composer!
    // Answer or abort the fake agent's pending turn so Edit from here is enabled.
    await expect
      .poll(async () => {
        const history = await client.connection.api.chat.history({ sessionId });
        return history.items.some(
          (entry) =>
            entry.item.kind === "user-message" && (entry.item.reviewComments?.length ?? 0) === 1,
        );
      })
      .toBe(true);
    await client.connection.api.chat.abort({ sessionId });

    const messageBubble = page.getByRole("article", { name: "Your message" }).first();
    await messageBubble.hover();
    const editFromHere = page.getByRole("button", { name: "Edit from here" });
    await expect.element(editFromHere).toBeEnabled();
    await editFromHere.click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Edit from here" }).click();

    await expect
      .poll(() => reviewCommentsStore.get(sessionId).map((c) => c.id))
      .toEqual(["rc_quote_1"]);
  } finally {
    clipboard.restore();
  }
});

test("useQueuedEdit stashes, loads, saves, and restores reviewComments without corrupting the ordinary draft", async () => {
  const sessionId = "sess-rc-queued-edit";
  // Ordinary draft has QUOTE_RECORD; queued message has COMMENT_RECORD only (no extra text).
  reviewCommentsStore.add(sessionId, QUOTE_RECORD);
  const queuedEntry: ChatQueuedMessage = {
    id: "queued:rc-1",
    text: "",
    reviewComments: [COMMENT_RECORD],
    selection: null,
    status: "queued",
    revision: 1,
  };
  const savedInputs: Parameters<QueuedEdit>[0][] = [];
  const onEditQueued = vi.fn<QueuedEdit>(async (input) => {
    savedInputs.push(input);
    return {
      status: "updated",
      entry: {
        ...queuedEntry,
        text: input.text,
        reviewComments: input.reviewComments,
        revision: 2,
      },
    };
  });
  const client = makeStubClient();

  await render(
    <ChatHarness
      sessionId={sessionId}
      client={client}
      initialDraft={`Draft ${formatReviewCommentReference(QUOTE_RECORD)}`}
      initialState={workingChat({ queue: [queuedEntry] })}
      onSend={async () => undefined}
      onEditQueued={onEditQueued}
    />,
  );

  // 1. Open queued edit -> ordinary draft comment is stashed, queued entry comment is loaded.
  await page.getByRole("button", { name: "Edit queued message" }).click();
  expect(reviewCommentsStore.get(sessionId).map((c) => c.id)).toEqual(["rc_comment_1"]);

  // 2. Cancel edit -> ordinary draft and its review comment are restored intact.
  await page.getByRole("button", { name: "Cancel editing queued message" }).click();
  expect(reviewCommentsStore.get(sessionId).map((c) => c.id)).toEqual(["rc_quote_1"]);
  await expect
    .element(page.getByRole("button", { name: "File excerpt, app.ts · L5–8" }))
    .toBeVisible();

  // 3. Re-open and save a review-comments-only queued message -> passes reviewComments and restores stash.
  await page.getByRole("button", { name: "Edit queued message" }).click();
  expect(reviewCommentsStore.get(sessionId).map((c) => c.id)).toEqual(["rc_comment_1"]);
  await page.getByRole("button", { name: "Update queued message" }).click();

  await expect.poll(() => savedInputs.length).toBe(1);
  expect(savedInputs[0]).toMatchObject({
    id: "queued:rc-1",
    text: "",
    reviewComments: [COMMENT_RECORD],
    expectedRevision: 1,
  });
  // Ordinary draft review comment is restored after save.
  expect(reviewCommentsStore.get(sessionId).map((c) => c.id)).toEqual(["rc_quote_1"]);
});

test("ReviewFeedbackBar disabled state exposes disabledReason tooltip and keyboard focus, plus reactive sendBlocked and double-click guard", async () => {
  // 1. Direct disabledReason tooltip + focusableWhenDisabled check.
  await render(
    <TooltipProvider>
      <ToastProvider>
        <ReviewFeedbackBar
          comments={[QUOTE_RECORD]}
          canSend={false}
          sendDisabledReason="Previous turn is still sending."
          onGoToChat={() => undefined}
          onSendFeedback={() => undefined}
        />
      </ToastProvider>
    </TooltipProvider>,
  );
  const disabledSend = page.getByRole("button", { name: "Send feedback" });
  await expect.element(disabledSend).toHaveAttribute("aria-disabled", "true");
  const el = disabledSend.element();
  (el as HTMLElement).focus();
  expect(document.activeElement).toBe(el);
  await disabledSend.hover({ force: true });
  await expect.element(page.getByText("Previous turn is still sending.")).toBeVisible();
  await cleanup();

  // 2. Reactive sendBlocked update + concurrent double-click guard in useTaskWorkspace.
  const sessionId = "sess-rc-workspace";
  const taskId = "task-rc-workspace";
  reviewCommentsStore.add(sessionId, QUOTE_RECORD);
  window.localStorage.setItem(
    `corral.task-tabs.${taskId}`,
    JSON.stringify({
      version: 2,
      tabs: [
        { kind: "session", sessionId, group: "main", order: 0 },
        { kind: "file", path: "src/app.ts", group: "companion", order: 0 },
      ],
      active: { main: `session:${sessionId}`, companion: "file:src/app.ts" },
      focused: "companion",
      expanded: null,
      companionWidth: 500,
    }),
  );

  const chat = scriptedChat(recorded([], { state: IDLE_CHAT }));
  chats.push(chat);
  let releaseSend!: () => void;
  const sendSpy = vi.fn<() => Promise<void>>(
    () =>
      new Promise<void>((resolve) => {
        releaseSend = resolve;
      }),
  );
  const stubClient = makeStubClient();
  const workspaceClient = {
    ...stubClient,
    server: { url: "http://127.0.0.1:0", token: "test" },
    openChat: () => chat.store,
    connection: {
      ...stubClient.connection,
      api: {
        ...stubClient.connection.api,
        files: {
          ...stubClient.connection.api.files,
          readText: vi.fn<() => Promise<unknown>>(async () => ({
            path: "src/app.ts",
            name: "app.ts",
            size: 25,
            binary: false,
            truncated: false,
            lineCount: 1,
            text: "export const answer = 42;\n",
            mtimeMs: 1,
          })),
        },
        chat: {
          ...stubClient.connection.api.chat,
          send: sendSpy,
        },
      },
    },
  } as unknown as CorralClient;

  const task: Task = {
    id: taskId,
    projectId: PROJECT.id,
    title: "Feedback reactivity",
    titleSource: "user",
    prompt: null,
    workspacePath: "/tmp/corral",
    branch: "main",
    ownsWorktree: false,
    workspaceRevision: 1,
    primarySessionId: sessionId,
    state: "active",
    seenAt: null,
    snoozedAt: null,
    snoozedUntil: null,
    createdAt: 1,
  };
  const session: Session = {
    id: sessionId,
    taskId,
    launchCwd: "/tmp/corral",
    kind: "pi",
    agentSessionId: null,
    state: "running",
    status: null,
    label: null,
    createdAt: 1,
    launch: null,
    launchError: null,
  };
  const config = defaultClientConfig("/tmp/corral");
  const keymap = resolveKeymap(config.keys, { host: "browser" });

  function WorkspaceHarness() {
    const controller = useTaskWorkspace({
      client: workspaceClient,
      task,
      sessions: [session],
      terminals: [],
      terminalsLoaded: true,
      config,
      keymap,
      profiles: [PI_PROFILE],
      drivers: [
        {
          kind: "pi",
          steer: true,
          followUp: true,
          modelSwitch: true,
          reasoningLevels: true,
        },
      ],
      capabilitiesReady: true,
      capabilitiesFailed: false,
      retryCapabilities: () => undefined,
      position: "top",
      active: true,
    });
    return <div className="flex h-screen flex-col">{controller.main}</div>;
  }

  await render(
    <CorralClientProvider client={workspaceClient}>
      <AppearanceProvider>
        <TooltipProvider>
          <ToastProvider>
            <WorkspaceHarness />
          </ToastProvider>
        </TooltipProvider>
      </AppearanceProvider>
    </CorralClientProvider>,
  );

  const feedbackSend = page
    .getByRole("group", { name: "Review feedback" })
    .getByRole("button", { name: "Send feedback" });
  await expect.element(feedbackSend).toBeEnabled();

  // Push sendBlocked into chat.store -> Send feedback disables reactively with reason.
  chat.push({
    type: "event",
    sequence: 1,
    event: {
      type: "state",
      state: {
        ...IDLE_CHAT,
        sendBlocked: { reason: "dispatching", message: "Turn is still dispatching." },
      },
    },
  });
  await expect.element(feedbackSend).toHaveAttribute("aria-disabled", "true");

  // Clear sendBlocked -> Send feedback re-enables.
  chat.push({
    type: "event",
    sequence: 2,
    event: {
      type: "state",
      state: { ...IDLE_CHAT, sendBlocked: null },
    },
  });
  await expect.element(feedbackSend).toBeEnabled();

  // Double-click rapidly before React re-renders -> sendingFeedbackRef allows only 1 RPC.
  const buttonEl = feedbackSend.element() as HTMLButtonElement;
  buttonEl.click();
  buttonEl.click();
  await expect.poll(() => sendSpy.mock.calls.length).toBe(1);
  expect(sendSpy).toHaveBeenCalledTimes(1);
  releaseSend();
  await expect.poll(() => reviewCommentsStore.get(sessionId).length).toBe(0);
});

test("ChatComposer during an active turn with only pending review comments offers Steer/Queue instead of Stop", async () => {
  const sessionId = "sess-rc-working";
  reviewCommentsStore.add(sessionId, QUOTE_RECORD);
  const client = makeStubClient();

  await render(
    <ChatHarness
      sessionId={sessionId}
      client={client}
      initialDraft=""
      initialState={workingChat()}
      onSend={async () => undefined}
    />,
  );

  await expect.element(page.getByRole("button", { name: "Steer" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Stop" })).not.toBeInTheDocument();
});

test("PromptEditor Undo (Mod+Z) restores a deleted review-comment chip back into reviewCommentsStore", async () => {
  const sessionId = "sess-rc-undo";
  reviewCommentsStore.add(sessionId, QUOTE_RECORD);
  const client = makeStubClient();

  await render(
    <ChatHarness
      sessionId={sessionId}
      client={client}
      initialDraft={`Check ${formatReviewCommentReference(QUOTE_RECORD)}`}
      onSend={async () => undefined}
    />,
  );

  const chip = page.getByRole("button", { name: "File excerpt, app.ts · L5–8" });
  await expect.element(chip).toBeVisible();

  const editor = page.getByRole("textbox", { name: "Message" });
  await editor.click();
  await userEvent.keyboard("{End}{Backspace}");
  await expect.poll(() => reviewCommentsStore.get(sessionId).length).toBe(0);
  await expect.element(chip).not.toBeInTheDocument();

  const undoKey = /mac/i.test(navigator.platform) ? "{Meta>}z{/Meta}" : "{Control>}z{/Control}";
  await userEvent.keyboard(undoKey);
  await expect
    .poll(() => reviewCommentsStore.get(sessionId).map((c) => c.id))
    .toEqual(["rc_quote_1"]);
  await expect.element(chip).toBeVisible();
});

test("FileViewer Send feedback treats a hidden working primary chat as working (dispatches follow-up and disables when followUp is false)", async () => {
  const renderHiddenWorkingWorkspace = async ({
    sessionId,
    taskId,
    followUp,
  }: {
    sessionId: string;
    taskId: string;
    followUp: boolean;
  }) => {
    reviewCommentsStore.add(sessionId, QUOTE_RECORD);
    // Primary chat and FileViewer live in the same group with FileViewer active, so the primary
    // chat is not mounted in either group and `primaryChat` / `primarySnapshot` are null.
    window.localStorage.setItem(
      `corral.task-tabs.${taskId}`,
      JSON.stringify({
        version: 2,
        tabs: [
          { kind: "session", sessionId, group: "main", order: 0 },
          { kind: "file", path: "src/app.ts", group: "main", order: 1 },
        ],
        active: { main: "file:src/app.ts", companion: null },
        focused: "main",
        expanded: null,
        companionWidth: 500,
      }),
    );

    const openChatSpy = vi.fn<() => never>(() => {
      throw new Error("primary chat should remain hidden");
    });
    const sendSpy = vi.fn<(input: unknown) => Promise<void>>(async () => undefined);
    const stubClient = makeStubClient();
    const workspaceClient = {
      ...stubClient,
      server: { url: "http://127.0.0.1:0", token: "test" },
      openChat: openChatSpy,
      connection: {
        ...stubClient.connection,
        api: {
          ...stubClient.connection.api,
          files: {
            ...stubClient.connection.api.files,
            readText: vi.fn<() => Promise<unknown>>(async () => ({
              path: "src/app.ts",
              name: "app.ts",
              size: 25,
              binary: false,
              truncated: false,
              lineCount: 1,
              text: "export const answer = 42;\n",
              mtimeMs: 1,
            })),
          },
          chat: {
            ...stubClient.connection.api.chat,
            send: sendSpy,
          },
        },
      },
    } as unknown as CorralClient;

    const task: Task = {
      id: taskId,
      projectId: PROJECT.id,
      title: "Hidden working primary chat",
      titleSource: "user",
      prompt: null,
      workspacePath: "/tmp/corral",
      branch: "main",
      ownsWorktree: false,
      workspaceRevision: 1,
      primarySessionId: sessionId,
      state: "active",
      seenAt: null,
      snoozedAt: null,
      snoozedUntil: null,
      createdAt: 1,
    };
    const session: Session = {
      id: sessionId,
      taskId,
      launchCwd: "/tmp/corral",
      kind: "pi",
      agentSessionId: null,
      state: "running",
      status: { state: "working", updatedAt: 1 },
      label: null,
      createdAt: 1,
      launch: null,
      launchError: null,
    };
    const config = defaultClientConfig("/tmp/corral");
    const keymap = resolveKeymap(config.keys, { host: "browser" });

    function WorkspaceHarness() {
      const controller = useTaskWorkspace({
        client: workspaceClient,
        task,
        sessions: [session],
        terminals: [],
        terminalsLoaded: true,
        config,
        keymap,
        profiles: [PI_PROFILE],
        drivers: [
          {
            kind: "pi",
            steer: true,
            followUp,
            modelSwitch: true,
            reasoningLevels: true,
          },
        ],
        capabilitiesReady: true,
        capabilitiesFailed: false,
        retryCapabilities: () => undefined,
        position: "top",
        active: true,
      });
      return <div className="flex h-screen flex-col">{controller.main}</div>;
    }

    await render(
      <CorralClientProvider client={workspaceClient}>
        <AppearanceProvider>
          <TooltipProvider>
            <ToastProvider>
              <WorkspaceHarness />
            </ToastProvider>
          </TooltipProvider>
        </AppearanceProvider>
      </CorralClientProvider>,
    );

    return { sendSpy, openChatSpy };
  };

  // 1. Driver supports followUp -> Send feedback dispatches mode: "follow-up".
  const { sendSpy: followUpSend, openChatSpy: followUpOpenChat } =
    await renderHiddenWorkingWorkspace({
      sessionId: "sess-rc-hidden-working-followup",
      taskId: "task-rc-hidden-working-followup",
      followUp: true,
    });
  const feedbackSend = page
    .getByRole("group", { name: "Review feedback" })
    .getByRole("button", { name: "Send feedback" });
  await expect.element(feedbackSend).toBeEnabled();
  await feedbackSend.click();
  await expect.poll(() => followUpSend.mock.calls.length).toBe(1);
  expect(followUpSend).toHaveBeenCalledWith(
    expect.objectContaining({
      sessionId: "sess-rc-hidden-working-followup",
      mode: "follow-up",
    }),
  );
  expect(followUpOpenChat).not.toHaveBeenCalled();
  await cleanup();

  // 2. Driver does not support followUp -> Send feedback is disabled with reason tooltip.
  const { sendSpy: noFollowUpSend, openChatSpy: noFollowUpOpenChat } =
    await renderHiddenWorkingWorkspace({
      sessionId: "sess-rc-hidden-working-nofollowup",
      taskId: "task-rc-hidden-working-nofollowup",
      followUp: false,
    });
  const disabledSend = page
    .getByRole("group", { name: "Review feedback" })
    .getByRole("button", { name: "Send feedback" });
  await expect.element(disabledSend).toHaveAttribute("aria-disabled", "true");
  await disabledSend.hover({ force: true });
  await expect.element(page.getByText("Wait for the current turn to finish")).toBeVisible();
  expect(noFollowUpSend).not.toHaveBeenCalled();
  expect(noFollowUpOpenChat).not.toHaveBeenCalled();
});
