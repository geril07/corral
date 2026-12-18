import type { ChatAttachmentUploadOptions } from "@corral/client/chat-attachments";
import type { ConnectionState } from "@corral/client/connection-state";
import type { CorralClient } from "@corral/client/corral-client";
import { Store } from "@corral/client/store";
import type { ChatAttachmentRef, ChatUserMessage } from "@corral/protocol/chat";
import { COMPOSER_INLINE_ATTACHMENTS } from "@corral/protocol/composer-context";
import { defaultClientConfig, type LaunchProfile } from "@corral/protocol/config";
import type { CreateTaskInput, Project } from "@corral/protocol/rpc";
import { useState } from "react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { cleanup, render } from "vitest-browser-react";
import { expectPromptValue } from "../../../test/prompt-value.ts";
import { IDLE_CHAT, recorded, scriptedChat } from "../../../test/recorded-chat.ts";
import { ToastProvider, TooltipProvider } from "../../common/ui/index.ts";
import { CorralClientProvider } from "../connection/index.ts";
import { TaskComposer, type TaskComposerDraft } from "../tasks/index.ts";
import { ChatAttachmentContext, type ChatAttachmentApi } from "./chat-attachments.tsx";
import { UserMessageItem } from "./chat-items.tsx";
import type { ChatFiles } from "./local-links.tsx";
import { pendingFiles } from "./pending-attachments.ts";
import { chatTranscriptStore } from "./chat-transcript.ts";
import { ChatView } from "./chat-view.tsx";

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  ),
  (character) => character.charCodeAt(0),
);

const NO_FILES: ChatFiles = {
  resolve: async () => [],
  read: async () => {
    throw new Error("no file reads");
  },
  open: async () => undefined,
};

const PROJECT: Project = {
  id: "proj-1",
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

const chats: Array<ReturnType<typeof scriptedChat>> = [];
afterEach(async () => {
  await cleanup();
  for (const chat of chats.splice(0)) chat.close();
});

function makeClient(
  features: readonly string[] = [COMPOSER_INLINE_ATTACHMENTS, "tasks.attachments.v1"],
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
            fetchedAt: Date.now(),
            message: null,
          })),
        },
      },
    },
  } as unknown as CorralClient;
}

function pasteFiles(target: Element, ...files: File[]) {
  const clipboardData = new DataTransfer();
  for (const file of files) clipboardData.items.add(file);
  target.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
  );
}

function pngUrl(): string {
  return URL.createObjectURL(new Blob([PNG], { type: "image/png" }));
}

function ChatHarness({
  sessionId,
  client,
  attachments,
  onSend,
  initialDraft = "",
}: {
  sessionId: string;
  client: CorralClient;
  attachments: ChatAttachmentApi;
  onSend: (text: string, mode: string, submitted: string, ids?: string[]) => Promise<void>;
  initialDraft?: string;
}) {
  const chat = useState(() => {
    const created = scriptedChat(recorded([], { state: IDLE_CHAT }));
    chats.push(created);
    return created;
  })[0];
  const [draft, setDraft] = useState(initialDraft);
  const [memory] = useState(chatTranscriptStore);
  return (
    <CorralClientProvider client={client}>
      <TooltipProvider>
        <ToastProvider>
          <div className="flex h-screen flex-col">
            <ChatView
              sessionId={sessionId}
              store={chat.store}
              memory={memory}
              draft={draft}
              onDraftChange={setDraft}
              agent="pi"
              followUp
              canChooseAgent={false}
              aborting={false}
              onAbort={async () => undefined}
              onChangeModel={() => undefined}
              onChangeReasoning={() => undefined}
              onRespond={async () => ({ status: "answered" })}
              onSend={onSend}
              attachments={attachments}
              files={NO_FILES}
            />
          </div>
        </ToastProvider>
      </TooltipProvider>
    </CorralClientProvider>
  );
}

function TaskHarness({
  client,
  uploadAttachment,
  onCreate,
}: {
  client: CorralClient;
  uploadAttachment: (
    draftId: string,
    file: File,
    options?: ChatAttachmentUploadOptions,
  ) => Promise<ChatAttachmentRef>;
  onCreate: (input: CreateTaskInput) => void;
}) {
  const [draft, setDraft] = useState<TaskComposerDraft>({
    projectId: PROJECT.id,
    prompt: "",
    agent: { kind: "pi", profile: PI_PROFILE, model: "stub-1" },
    workspaceKey: undefined,
    baseBranch: undefined,
  });
  return (
    <CorralClientProvider client={client}>
      <TooltipProvider>
        <ToastProvider>
          <TaskComposer
            draftId="draft-inline-1"
            attachmentsSupported
            uploadAttachment={uploadAttachment}
            projects={[PROJECT]}
            projectRecency={new Map()}
            config={defaultClientConfig("/tmp/corral")}
            configProblems={[]}
            profiles={[PI_PROFILE]}
            chatDrivers={["pi"]}
            capabilitiesReady
            capabilitiesFailed={false}
            onRetryCapabilities={() => undefined}
            agentAvailability={[{ kind: "pi", found: true, chatDriver: true }]}
            draft={draft}
            onDraftChange={setDraft}
            onCreate={onCreate}
            onCancel={() => undefined}
            onSetPinned={async () => undefined}
            loadBaseRefs={async () => ({ local: ["main"], remote: [], currentBranch: "main" })}
            focusRequest={0}
            onModalChange={() => undefined}
            creating={false}
            failure={undefined}
          />
        </ToastProvider>
      </TooltipProvider>
    </CorralClientProvider>
  );
}

test("ChatComposer shows inline PDF chip with delayed progress, retry on failure, delete/undo, and rewrites ID on send", async () => {
  const sessionId = `inline-pdf-${crypto.randomUUID()}`;
  const gate = Promise.withResolvers<void>();
  let attempts = 0;
  let progressCb: ((fraction: number) => void) | undefined;
  const onSend = vi.fn<
    (text: string, mode: string, submitted: string, ids?: string[]) => Promise<void>
  >(async () => undefined);
  const upload = vi.fn<ChatAttachmentApi["upload"]>(async (file, options) => {
    attempts += 1;
    progressCb = options?.onProgress;
    if (attempts === 1) {
      await gate.promise;
      throw new Error("Network blip");
    }
    return {
      id: "att-pdf-99",
      filename: file.name,
      mimeType: "application/pdf",
      byteSize: file.size,
    };
  });
  const attachments: ChatAttachmentApi = {
    upload,
    preview: async () => pngUrl(),
  };

  await render(
    <ChatHarness
      sessionId={sessionId}
      client={makeClient()}
      attachments={attachments}
      onSend={onSend}
    />,
  );

  const editor = page.getByRole("textbox", { name: "Message" });
  await editor.click();
  pasteFiles(editor.element(), new File(["%PDF-1.4"], "report.pdf", { type: "application/pdf" }));

  // Inline file chip appears inside the editor; top file-row strip stays absent (no duplication).
  await expect.element(page.getByText("report.pdf")).toBeVisible();
  await expect.element(page.getByRole("group", { name: "Attached files" })).not.toBeInTheDocument();

  // Delayed percentage appears after 150 ms.
  await vi.waitFor(() => expect(progressCb).toBeDefined());
  progressCb?.(0.42);
  await expect.element(page.getByText("42%")).toBeVisible();

  // Failure switches chip to invalid state with "upload failed" suffix; clicking retries in place.
  gate.resolve();
  const retryChip = page.getByRole("button", { name: /Retry upload for report\.pdf/ });
  await expect.element(retryChip).toBeVisible();
  await expect.element(page.getByText("upload failed")).toBeVisible();
  await retryChip.click();
  await vi.waitFor(() => expect(attempts).toBe(2));
  await expect.element(page.getByText("upload failed")).not.toBeInTheDocument();
  await vi.waitFor(() => expect(pendingFiles(sessionId).getSnapshot()).toHaveLength(1));

  // Backspace deletes the inline chip (and trailing space first) and removes the pending attachment.
  await editor.click();
  await userEvent.keyboard("{End}{Backspace}{Backspace}");
  await vi.waitFor(() => expect(pendingFiles(sessionId).getSnapshot()).toHaveLength(0));

  // Undo restores BOTH the inline chip and the staged attachment.
  await userEvent.keyboard("{Control>}z{/Control}");
  await expect.element(page.getByText("report.pdf")).toBeVisible();
  await vi.waitFor(() => expect(pendingFiles(sessionId).getSnapshot()).toHaveLength(1));

  // Sending rewrites client localId inside corral-context://v1/file/<id> to durable attachmentId.
  await page.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  const [sentText, , , sentIds] = onSend.mock.calls[0]!;
  expect(sentText).toBe("[report.pdf](corral-context://v1/file/att-pdf-99)");
  expect(sentIds).toEqual(["att-pdf-99"]);
});

test("ChatComposer image paste rules: empty prompt tile only, non-empty adds inline chip, confirm removal", async () => {
  const sessionId = `inline-img-${crypto.randomUUID()}`;
  const attachments: ChatAttachmentApi = {
    upload: async (file) => ({
      id: `att-${file.name}`,
      filename: file.name,
      mimeType: "image/png",
      byteSize: file.size,
    }),
    preview: async () => pngUrl(),
  };

  await render(
    <ChatHarness
      sessionId={sessionId}
      client={makeClient()}
      attachments={attachments}
      onSend={async () => undefined}
    />,
  );

  const editor = page.getByRole("textbox", { name: "Message" });
  await editor.click();

  // Empty prompt -> thumbnail tile only, no inline image chip in the editor.
  pasteFiles(editor.element(), new File([PNG], "first.png", { type: "image/png" }));
  await expect.element(page.getByRole("button", { name: "Remove first.png" })).toBeVisible();
  await expectPromptValue(editor, "");

  // Non-empty prompt -> thumbnail tile AND inline image chip.
  await editor.fill("Look at");
  pasteFiles(editor.element(), new File([PNG], "second.png", { type: "image/png" }));
  await expect.element(page.getByRole("button", { name: "Remove second.png" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "second.png" })).toBeVisible();

  // Backspace removes ONLY the inline image chip; the strip thumbnail tile remains.
  await editor.click();
  await userEvent.keyboard("{End}{Backspace}{Backspace}");
  await expect.element(page.getByRole("button", { name: "Remove second.png" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "second.png" })).not.toBeInTheDocument();

  // Re-insert via Undo, then click Remove (×) on the tile -> confirms and removes BOTH.
  await userEvent.keyboard("{Control>}z{/Control}");
  await expect.element(page.getByRole("button", { name: "second.png" })).toBeVisible();
  await page.getByRole("button", { name: "Remove second.png" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect.element(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Remove" }).click();
  await expect
    .element(page.getByRole("button", { name: "Remove second.png" }))
    .not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "second.png" })).not.toBeInTheDocument();
});

test("TaskComposer unifies PendingAttachment model with inline chip, delayed progress, retry, undo, and durable rewrite", async () => {
  const gate = Promise.withResolvers<void>();
  let attempts = 0;
  let progressCb: ((fraction: number) => void) | undefined;
  const onCreate = vi.fn<(input: CreateTaskInput) => void>();
  const uploadAttachment = vi.fn<
    (
      draftId: string,
      file: File,
      options?: ChatAttachmentUploadOptions,
    ) => Promise<ChatAttachmentRef>
  >(async (_draftId, file, options) => {
    attempts += 1;
    progressCb = options?.onProgress;
    if (attempts === 1) {
      await gate.promise;
      throw new Error("Upload refused temporarily");
    }
    return {
      id: "att-task-77",
      filename: file.name,
      mimeType: "application/pdf",
      byteSize: file.size,
    };
  });

  await render(
    <TaskHarness client={makeClient()} uploadAttachment={uploadAttachment} onCreate={onCreate} />,
  );

  const editor = page.getByRole("textbox", { name: "Prompt" });
  await editor.click();
  pasteFiles(editor.element(), new File(["%PDF-1.4"], "brief.pdf", { type: "application/pdf" }));

  await expect.element(page.getByText("brief.pdf")).toBeVisible();
  await expect.element(page.getByRole("group", { name: "Attached files" })).not.toBeInTheDocument();

  await vi.waitFor(() => expect(progressCb).toBeDefined());
  progressCb?.(0.58);
  await expect.element(page.getByText("58%")).toBeVisible();

  gate.resolve();
  const retryChip = page.getByRole("button", { name: /Retry upload for brief\.pdf/ });
  await expect.element(retryChip).toBeVisible();
  await retryChip.click();
  await vi.waitFor(() => expect(attempts).toBe(2));
  await expect.element(page.getByText("upload failed")).not.toBeInTheDocument();

  await editor.click();
  await userEvent.keyboard("{End}{Backspace}{Backspace}");
  await expect.element(page.getByText("brief.pdf")).not.toBeInTheDocument();
  await userEvent.keyboard("{Control>}z{/Control}");
  await expect.element(page.getByText("brief.pdf")).toBeVisible();

  await page.getByRole("button", { name: "Create task" }).click();
  await vi.waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
  expect(onCreate).toHaveBeenCalledWith(
    expect.objectContaining({
      prompt: "[brief.pdf](corral-context://v1/file/att-task-77)",
      attachmentIds: ["att-task-77"],
    }),
  );
});

test("UserMessageItem renders inline file chip once, opens lightbox on inline image chip, and keeps legacy files", async () => {
  const previewUrl = pngUrl();
  const api: ChatAttachmentApi = {
    upload: async () => {
      throw new Error("unused");
    },
    preview: async () => previewUrl,
  };
  const item: ChatUserMessage = {
    kind: "user-message",
    id: "u-1",
    text: "Check [inline.pdf](corral-context://v1/file/f-1) and ![shot.png](corral-context://v1/image/i-1)",
    attachments: [
      { id: "f-1", filename: "inline.pdf", mimeType: "application/pdf", byteSize: 512 },
      { id: "f-legacy", filename: "legacy.txt", mimeType: "text/plain", byteSize: 128 },
      { id: "i-1", filename: "shot.png", mimeType: "image/png", byteSize: 68 },
    ],
  };

  await render(
    <ChatAttachmentContext value={api}>
      <TooltipProvider>
        <UserMessageItem item={item} />
      </TooltipProvider>
    </ChatAttachmentContext>,
  );

  // Inline file chip appears once (NOT duplicated in the legacy file strip); legacy unreferenced file remains visible.
  expect(page.getByText("inline.pdf").elements()).toHaveLength(1);
  await expect.element(page.getByText("legacy.txt")).toBeVisible();

  // Clicking the inline image chip opens the MediaLightbox dialog.
  const inlineImageChip = page
    .getByRole("article", { name: "Your message" })
    .getByRole("button", { name: "Preview shot.png" })
    .nth(1);
  await inlineImageChip.click();
  await expect.element(page.getByRole("dialog")).toBeVisible();
  await expect.element(page.getByRole("dialog").getByText("shot.png")).toBeVisible();
});

test("rewound inline file chip binds to restored ready attachment without duplicating it in the strip", async () => {
  const sessionId = `inline-rewind-${crypto.randomUUID()}`;
  const files = pendingFiles(sessionId);
  files.append([
    { id: "att-rewound-1", filename: "rewound.pdf", mimeType: "application/pdf", byteSize: 1024 },
  ]);
  const attachments: ChatAttachmentApi = {
    upload: async () => {
      throw new Error("unused");
    },
    preview: async () => pngUrl(),
  };

  await render(
    <ChatHarness
      sessionId={sessionId}
      client={makeClient()}
      attachments={attachments}
      initialDraft="Revisit [rewound.pdf](corral-context://v1/file/att-rewound-1)"
      onSend={async () => undefined}
    />,
  );

  await expect.element(page.getByText("rewound.pdf")).toBeVisible();
  await expect.element(page.getByText("attach again")).not.toBeInTheDocument();
  await expect.element(page.getByRole("group", { name: "Attached files" })).not.toBeInTheDocument();
});
