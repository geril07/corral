import { resolveKeymap } from "@corral/client/resolve-keymap";
import type { CorralClient } from "@corral/client/corral-client";
import {
  MAX_REVIEW_COMMENTS_PER_MESSAGE,
  type ReviewCommentRecord,
} from "@corral/protocol/composer-context";
import { defaultClientConfig, type LaunchProfile } from "@corral/protocol/config";
import type { Session, Task } from "@corral/protocol/rpc";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { cleanup, render } from "vitest-browser-react";
import { writeFilesIn } from "../../../test/files-client.ts";
import { createGitRepo } from "../../../test/git-repo.ts";
import { realServerClients } from "../../../test/real-client.ts";
import { IDLE_CHAT, recorded, scriptedChat } from "../../../test/recorded-chat.ts";
import { ToastProvider, TooltipProvider } from "../../common/ui/index.ts";
import { chatDraftKey } from "../../common/storage-keys.ts";
import { reviewCommentsStore } from "../chat/review-comments-store.ts";
import { CorralClientProvider } from "../connection/index.ts";
import { AppearanceProvider } from "../settings/index.ts";
import { useTaskWorkspace } from "../shell/index.ts";
import { fileTabId } from "../shell/task-tabs.ts";

const { newClient } = realServerClients();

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
  reviewCommentsStore.resetMemory();
  window.localStorage.clear();
});

function rowsForLine(line: number): HTMLElement[] {
  return [...document.querySelectorAll("diffs-container")].flatMap((host) => {
    const row = host.shadowRoot?.querySelector<HTMLElement>(`[data-line="${line}"]`);
    return row === null || row === undefined ? [] : [row];
  });
}

function clickLineNumber(line: number) {
  const cell = lineNumberCell(line);
  cell.dispatchEvent(
    new PointerEvent("pointerdown", {
      bubbles: true,
      composed: true,
      button: 0,
      isPrimary: true,
      pointerId: 1,
      pointerType: "mouse",
    }),
  );
  document.dispatchEvent(
    new PointerEvent("pointerup", {
      bubbles: true,
      composed: true,
      button: 0,
      isPrimary: true,
      pointerId: 1,
      pointerType: "mouse",
    }),
  );
}

function lineNumberCell(line: number): HTMLElement {
  for (const host of document.querySelectorAll("diffs-container")) {
    const cell = host.shadowRoot?.querySelector<HTMLElement>(`[data-column-number="${line}"]`);
    if (cell !== null && cell !== undefined) return cell;
  }
  throw new Error(`Line number cell for line ${line} not found`);
}

function selectTextRange(startNode: Node, startOffset: number, endNode: Node, endOffset: number) {
  const selection = window.getSelection();
  if (selection === null) throw new Error("window.getSelection() unavailable");
  const range = document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  selection.removeAllRanges();
  selection.addRange(range);
  document.dispatchEvent(new Event("selectionchange"));
}

function firstTextNode(element: Element): Text {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node !== null) {
    if ((node.textContent ?? "").trim().length > 0) return node as Text;
    node = walker.nextNode();
  }
  throw new Error(`No non-empty text node inside ${element.tagName}`);
}

interface WorkspaceFixture {
  client: CorralClient;
  repo: string;
  task: Task;
  sessionId: string;
}

async function mountWorkspaceWithFile(
  files: Record<string, string>,
  filePath: string,
  options: { withPrimaryChat?: boolean } = {},
): Promise<WorkspaceFixture> {
  const withPrimaryChat = options.withPrimaryChat ?? true;
  const realClient = newClient();
  await expect.poll(() => realClient.connection.state.getSnapshot().status).toBe("connected");
  const repo = await createGitRepo("repo", [], files);
  const project = await realClient.connection.api.projects.add({ path: repo });
  const realTask = await realClient.connection.api.tasks.create({
    projectId: project.id,
    title: "Review",
    workspace: { type: "main-worktree" },
  });

  const sessionId = "sess-primary-review";
  const chat = scriptedChat(recorded([], { state: IDLE_CHAT }));
  chats.push(chat);

  const task: Task = {
    ...realTask,
    primarySessionId: withPrimaryChat ? sessionId : null,
  };
  const session: Session = {
    id: sessionId,
    taskId: task.id,
    launchCwd: repo,
    kind: "pi",
    agentSessionId: null,
    state: "running",
    status: { state: "idle", updatedAt: 1 },
    label: null,
    createdAt: 1,
    launch: null,
    launchError: null,
  };

  const fileId = fileTabId(filePath);
  const tabs = withPrimaryChat
    ? [
        { kind: "session", sessionId, group: "main", order: 0 },
        { kind: "file", path: filePath, group: "companion", order: 0 },
      ]
    : [{ kind: "file", path: filePath, group: "main", order: 0 }];
  window.localStorage.setItem(
    `corral.task-tabs.${task.id}`,
    JSON.stringify({
      version: 2,
      tabs,
      active: withPrimaryChat
        ? { main: `session:${sessionId}`, companion: fileId }
        : { main: fileId },
      focused: withPrimaryChat ? "companion" : "main",
      expanded: null,
      companionWidth: 640,
    }),
  );

  // Proxy only `chat.watch` / `chat.history` to the scripted chat while keeping real `files.*` and `server.*`.
  const realApi = realClient.connection.api;
  const chatProxy = new Proxy(realApi.chat, {
    get(target, property, receiver) {
      if (property === "watch") return chat.source.watch.bind(chat.source);
      if (property === "history") return () => Promise.resolve({ items: [], epoch: "ep-1" });
      return Reflect.get(target, property, receiver);
    },
  });
  const apiProxy = new Proxy(realApi, {
    get(target, property, receiver) {
      if (property === "chat") return chatProxy;
      return Reflect.get(target, property, receiver);
    },
  });
  const connectionProxy = new Proxy(realClient.connection, {
    get(target, property, receiver) {
      if (property === "api") return apiProxy;
      return Reflect.get(target, property, receiver);
    },
  });
  const client = new Proxy(realClient, {
    get(target, property, receiver) {
      if (property === "connection") return connectionProxy;
      return Reflect.get(target, property, receiver);
    },
  });

  const config = defaultClientConfig(repo);
  const keymap = resolveKeymap(config.keys, { host: "browser" });

  function WorkspaceHarness() {
    const controller = useTaskWorkspace({
      client,
      task,
      sessions: withPrimaryChat ? [session] : [],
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
    <CorralClientProvider client={client}>
      <AppearanceProvider>
        <TooltipProvider>
          <ToastProvider>
            <WorkspaceHarness />
          </ToastProvider>
        </TooltipProvider>
      </AppearanceProvider>
    </CorralClientProvider>,
  );

  return { client, repo, task, sessionId };
}

test("File Source: line selection Quote & Comment, gutter +, Edit/Delete sync with composer", async () => {
  const fixture = await mountWorkspaceWithFile(
    {
      "src/app.ts": [
        "const a = 1;",
        "const b = 2;",
        "const c = 3;",
        "const d = 4;",
        "const e = 5;",
      ].join("\n"),
    },
    "src/app.ts",
  );

  await expect
    .poll(() => rowsForLine(2).some((row) => row.textContent?.includes("const b = 2;")))
    .toBe(true);

  // 1. Select line 2 -> floating Quote | Comment toolbar appears.
  clickLineNumber(2);

  const toolbar = page.getByRole("toolbar", { name: "Selection actions" });
  await expect.element(toolbar).toBeVisible();
  await toolbar.getByRole("button", { name: "Quote" }).click();

  // Quote inserts record + composer chip, clears toolbar, leaves NO persistent inline card.
  await expect.element(toolbar).not.toBeInTheDocument();
  await expect.poll(() => reviewCommentsStore.get(fixture.sessionId)).toHaveLength(1);
  const quote = reviewCommentsStore.get(fixture.sessionId)[0]!;
  expect(quote).toMatchObject({
    path: "src/app.ts",
    source: "file",
    scope: "selection",
    section: "File excerpt",
    comment: "",
    excerpt: "const b = 2;",
    fenceLanguage: "ts",
    startLine: 2,
    endLine: 2,
    contextBefore: "const a = 1;",
    contextAfter: "const c = 3;\nconst d = 4;\nconst e = 5;",
  });
  await expect
    .element(page.getByRole("button", { name: "File excerpt, app.ts · L2" }))
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: "Edit comment" })).not.toBeInTheDocument();

  // 2. Select line 3 -> click Comment -> inline draft card opens, toolbar hides.
  clickLineNumber(3);
  await expect.element(toolbar).toBeVisible();
  await toolbar.getByRole("button", { name: "Comment" }).click();
  await expect.element(toolbar).not.toBeInTheDocument();

  const draftInput = page.getByPlaceholder("Add a comment…");
  await expect.element(draftInput).toBeVisible();
  await userEvent.type(draftInput, "Rename c to count");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");

  // Saved inline comment card appears beneath line 3 and inserts chip in composer.
  await expect.element(page.getByText("Rename c to count", { exact: true })).toBeVisible();
  await expect.poll(() => reviewCommentsStore.get(fixture.sessionId)).toHaveLength(2);
  const savedComment = reviewCommentsStore.get(fixture.sessionId)[1]!;
  expect(savedComment).toMatchObject({
    path: "src/app.ts",
    source: "file",
    comment: "Rename c to count",
    startLine: 3,
    endLine: 3,
  });
  await expect
    .element(page.getByRole("button", { name: "Review comment, app.ts · L3" }))
    .toBeVisible();

  // 3. Edit inline comment -> updates record in place preserving ID & chip.
  const editButton = page.getByRole("button", { name: "Edit comment" });
  await editButton.click({ force: true });
  const editInput = page.getByPlaceholder("Add a comment…");
  await expect.element(editInput).toBeVisible();
  await userEvent.clear(editInput);
  await userEvent.type(editInput, "Updated comment text");
  await page.getByRole("button", { name: "Save" }).click();

  await expect.element(page.getByText("Updated comment text", { exact: true })).toBeVisible();
  expect(
    reviewCommentsStore.get(fixture.sessionId).find((r) => r.id === savedComment.id)?.comment,
  ).toBe("Updated comment text");

  // 4. Delete inline comment -> removes from store AND strips chip from composer draft.
  const deleteButton = page.getByRole("button", { name: "Delete comment" });
  await deleteButton.click({ force: true });
  await expect.element(page.getByText("Updated comment text")).not.toBeInTheDocument();
  await expect.poll(() => reviewCommentsStore.get(fixture.sessionId)).toHaveLength(1);
  await expect
    .element(page.getByRole("button", { name: "Review comment, app.ts · L3" }))
    .not.toBeInTheDocument();

  // 5. Escape cancels an open inline draft box, and clicking the gutter `+` button also opens it.
  clickLineNumber(4);
  await page
    .getByRole("toolbar", { name: "Selection actions" })
    .getByRole("button", { name: "Comment" })
    .click();
  await expect.element(page.getByPlaceholder("Add a comment…")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByPlaceholder("Add a comment…")).not.toBeInTheDocument();

  // Hover line 5 to reveal the gutter `+` button and click it.
  const host = document.querySelector("diffs-container")!;
  const row5 = host.shadowRoot!.querySelector<HTMLElement>('[data-line="5"]')!;
  row5.dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      composed: true,
      pointerType: "mouse",
      clientX: row5.getBoundingClientRect().left + 10,
      clientY: row5.getBoundingClientRect().top + 5,
    }),
  );
  await expect
    .poll(() => host.shadowRoot!.querySelector<HTMLElement>("[data-utility-button]") !== null)
    .toBe(true);
  const gutterBtn = host.shadowRoot!.querySelector<HTMLElement>("[data-utility-button]")!;
  gutterBtn.dispatchEvent(
    new PointerEvent("pointerdown", {
      bubbles: true,
      composed: true,
      button: 0,
      isPrimary: true,
      pointerId: 1,
      pointerType: "mouse",
    }),
  );
  document.dispatchEvent(
    new PointerEvent("pointerup", {
      bubbles: true,
      composed: true,
      button: 0,
      isPrimary: true,
      pointerId: 1,
      pointerType: "mouse",
    }),
  );
  await expect.element(page.getByPlaceholder("Add a comment…")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByPlaceholder("Add a comment…")).not.toBeInTheDocument();
});

test("File Source: truncated file supports line selection and Quote", async () => {
  const line = `${"x".repeat(95)}\n`;
  const big = `first-line-marker\n${line.repeat(12000)}`;
  const fixture = await mountWorkspaceWithFile({ "big.txt": big }, "big.txt");

  await expect
    .element(page.getByRole("status").filter({ hasText: "Preview limited" }))
    .toBeVisible();
  await expect
    .poll(() => rowsForLine(1).some((row) => row.textContent?.includes("first-line-marker")))
    .toBe(true);

  clickLineNumber(1);
  await page
    .getByRole("toolbar", { name: "Selection actions" })
    .getByRole("button", { name: "Quote" })
    .click();
  await expect.poll(() => reviewCommentsStore.get(fixture.sessionId)).toHaveLength(1);
  expect(reviewCommentsStore.get(fixture.sessionId)[0]?.excerpt).toBe("first-line-marker");
});

test("File Source: disables Quote & Comment when there is no primary chat session", async () => {
  await mountWorkspaceWithFile({ "src/solo.ts": "const solo = true;\n" }, "src/solo.ts", {
    withPrimaryChat: false,
  });

  await expect
    .poll(() => rowsForLine(1).some((row) => row.textContent?.includes("const solo = true;")))
    .toBe(true);

  clickLineNumber(1);

  await expect
    .element(page.getByRole("toolbar", { name: "Selection actions" }))
    .not.toBeInTheDocument();
});

test("Markdown Preview: AST source lines, table rows, cross-block, fenced code, and Preview->Source card", async () => {
  const md = [
    "# Architecture", // L1
    "", // L2
    "Intro **paragraph** here.", // L3
    "", // L4
    "| Key | Value |", // L5
    "| --- | --- |", // L6
    "| alpha | one |", // L7
    "| beta | two |", // L8
    "", // L9
    "```ts", // L10
    "const fenced = 123;", // L11
    "```", // L12
  ].join("\n");

  const fixture = await mountWorkspaceWithFile({ "docs/spec.md": md }, "docs/spec.md");

  const heading = page.getByRole("heading", { level: 1, name: "Architecture" });
  await expect.element(heading).toBeVisible();

  // Verify AST data-source-line-start/end attributes on heading, paragraph, table rows, and code block.
  const mdRoot = document.querySelector(".file-viewer-markdown")!;
  const h1 = mdRoot.querySelector("h1")!;
  const p = mdRoot.querySelector("p")!;
  const bodyRows = [...mdRoot.querySelectorAll("tbody tr")];
  const codeBlock = mdRoot.querySelector('[data-streamdown="code-block-body"]')!;

  expect(h1.getAttribute("data-source-line-start")).toBe("1");
  expect(h1.getAttribute("data-source-line-end")).toBe("1");
  expect(p.getAttribute("data-source-line-start")).toBe("3");
  expect(p.getAttribute("data-source-line-end")).toBe("3");
  expect(bodyRows).toHaveLength(2);
  expect(bodyRows[0]!.getAttribute("data-source-line-start")).toBe("7");
  expect(bodyRows[1]!.getAttribute("data-source-line-start")).toBe("8");
  expect(codeBlock.getAttribute("data-source-line-start")).toBe("10");
  expect(codeBlock.getAttribute("data-source-line-end")).toBe("12");

  // 1. Select across table rows 7..8 -> Quote captures L7-L8 (not whole table L5-L8).
  const row0Text = firstTextNode(bodyRows[0]!);
  const row1Text = firstTextNode(bodyRows[1]!);
  selectTextRange(row0Text, 0, row1Text, row1Text.length);
  const toolbar = page.getByRole("toolbar", { name: "Selection actions" });
  await expect.element(toolbar).toBeVisible();
  await toolbar.getByRole("button", { name: "Quote" }).click();

  await expect.poll(() => reviewCommentsStore.get(fixture.sessionId)).toHaveLength(1);
  expect(reviewCommentsStore.get(fixture.sessionId)[0]).toMatchObject({
    path: "docs/spec.md",
    source: "markdown-preview",
    section: "Markdown preview",
    comment: "",
    startLine: 7,
    endLine: 8,
  });

  // 2. Cross-block selection (h1 L1 -> p L3) -> Quote captures L1-L3.
  const h1Text = firstTextNode(h1);
  const pText = firstTextNode(p);
  selectTextRange(h1Text, 0, pText, pText.length);
  await expect.element(toolbar).toBeVisible();
  await toolbar.getByRole("button", { name: "Quote" }).click();

  await expect.poll(() => reviewCommentsStore.get(fixture.sessionId)).toHaveLength(2);
  expect(reviewCommentsStore.get(fixture.sessionId)[1]).toMatchObject({
    source: "markdown-preview",
    startLine: 1,
    endLine: 3,
  });

  // 3. Selection inside fenced code block -> Comment opens popover and captures L10-L12 without <mark> tags.
  // Re-query the live code block after Shiki finishes highlighting so we never select a detached node.
  await expect
    .poll(() =>
      mdRoot
        .querySelector('[data-streamdown="code-block-body"]')
        ?.textContent?.includes("const fenced = 123;"),
    )
    .toBe(true);
  const liveCodeBlock = mdRoot.querySelector('[data-streamdown="code-block-body"]')!;
  expect(liveCodeBlock.getAttribute("data-source-line-start")).toBe("10");
  expect(liveCodeBlock.getAttribute("data-source-line-end")).toBe("12");
  const codeText = firstTextNode(liveCodeBlock);
  selectTextRange(codeText, 0, codeText, codeText.length);
  await expect.element(toolbar).toBeVisible();
  await toolbar.getByRole("button", { name: "Comment" }).click();

  const popoverInput = page.getByPlaceholder("Add a comment…");
  await expect.element(popoverInput).toBeVisible();
  await userEvent.type(popoverInput, "Explain this constant");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");

  await expect.poll(() => reviewCommentsStore.get(fixture.sessionId)).toHaveLength(3);
  expect(reviewCommentsStore.get(fixture.sessionId)[2]).toMatchObject({
    source: "markdown-preview",
    comment: "Explain this constant",
    startLine: 10,
    endLine: 12,
  });
  expect(mdRoot.querySelector("mark")).toBeNull();

  // 4. Switching Preview -> Source renders the anchored inline comment card beneath L12.
  await page.getByRole("button", { name: "Show markdown source" }).click();
  await expect.element(page.getByText("Explain this constant", { exact: true })).toBeVisible();
});

test("File refresh relocates shifted comments and marks rewritten comments Outdated without dropping them", async () => {
  const fixture = await mountWorkspaceWithFile(
    {
      "src/drift.ts": ["const a = 1;", "const target = 2;", "const z = 3;"].join("\n"),
    },
    "src/drift.ts",
  );

  await expect
    .poll(() => rowsForLine(2).some((row) => row.textContent?.includes("const target = 2;")))
    .toBe(true);

  // Add a comment on line 2.
  clickLineNumber(2);
  await page
    .getByRole("toolbar", { name: "Selection actions" })
    .getByRole("button", { name: "Comment" })
    .click();
  const input = page.getByPlaceholder("Add a comment…");
  await userEvent.type(input, "Watch this target");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");

  await expect.element(page.getByText("Watch this target", { exact: true })).toBeVisible();
  await expect.poll(() => reviewCommentsStore.get(fixture.sessionId)[0]?.startLine).toBe(2);

  // 1. Shift lines down by 2 -> Refresh -> comment relocates cleanly to line 4.
  await writeFilesIn(fixture.repo, {
    "src/drift.ts": [
      "// new line 1",
      "// new line 2",
      "const a = 1;",
      "const target = 2;",
      "const z = 3;",
    ].join("\n"),
  });
  await page.getByRole("button", { name: "Refresh file" }).click();

  await expect.poll(() => reviewCommentsStore.get(fixture.sessionId)[0]?.startLine).toBe(4);
  expect(reviewCommentsStore.get(fixture.sessionId)[0]?.outdated).toBeUndefined();
  await expect.element(page.getByText("Outdated", { exact: true })).not.toBeInTheDocument();

  // 2. Rewrite anchored line -> Refresh -> comment is marked outdated: true and displays Outdated badge.
  await writeFilesIn(fixture.repo, {
    "src/drift.ts": ["// completely rewritten", "const different = 99;"].join("\n"),
  });
  await page.getByRole("button", { name: "Refresh file" }).click();

  await expect.poll(() => reviewCommentsStore.get(fixture.sessionId)[0]?.outdated).toBe(true);
  await expect.element(page.getByText("Outdated", { exact: true })).toBeVisible();
  // Never dropped from store or feedback bar.
  expect(reviewCommentsStore.get(fixture.sessionId)).toHaveLength(1);
  await expect.element(page.getByRole("group", { name: "Review feedback" })).toBeVisible();
  // Draft still contains the inline reference token.
  const commentId = reviewCommentsStore.get(fixture.sessionId)[0]!.id;
  await vi.waitFor(() => {
    const storedDraft = window.localStorage.getItem(chatDraftKey(fixture.sessionId)) ?? "";
    expect(storedDraft).toContain(`corral-context://v1/review-comment/${commentId}`);
  });
});

test("Markdown Preview: scrolling .file-viewer-surface repositions/hides toolbar and endOffset=0 stays scoped to selected block", async () => {
  const fillers = Array.from({ length: 60 }, (_, idx) => `Filler paragraph ${idx + 1}.`).join(
    "\n\n",
  );
  const md = ["# Title Line", "", "Second paragraph text.", "", fillers].join("\n");
  const fixture = await mountWorkspaceWithFile({ "docs/scroll.md": md }, "docs/scroll.md");

  await expect.element(page.getByRole("heading", { level: 1, name: "Title Line" })).toBeVisible();

  const surface = document.querySelector<HTMLElement>(".file-viewer-surface")!;
  const mdRoot = document.querySelector<HTMLElement>(".file-viewer-markdown")!;
  const h1 = mdRoot.querySelector("h1")!;
  const p = mdRoot.querySelector("p")!;

  // 1. Simulate Chromium triple-click on h1 where range ends at (nextBlock, 0).
  const h1Text = firstTextNode(h1);
  selectTextRange(h1Text, 0, p, 0);

  const toolbar = page.getByRole("toolbar", { name: "Selection actions" });
  await expect.element(toolbar).toBeVisible();
  const initialTop = toolbar.element().getBoundingClientRect().top;

  // 2. Scrolling `.file-viewer-surface` down slightly repositions the toolbar, and scrolling far hides it.
  surface.scrollTop = 40;
  surface.dispatchEvent(new Event("scroll"));
  await expect.poll(() => toolbar.element().getBoundingClientRect().top).toBeLessThan(initialTop);

  surface.scrollTop = surface.scrollHeight;
  surface.dispatchEvent(new Event("scroll"));
  await expect.element(toolbar).not.toBeInTheDocument();

  // Scroll back to top and quote the triple-click selection -> must resolve strictly to L1..L1 (not L1..L3).
  surface.scrollTop = 0;
  surface.dispatchEvent(new Event("scroll"));
  await expect.element(toolbar).toBeVisible();
  await toolbar.getByRole("button", { name: "Quote" }).click();

  await expect.poll(() => reviewCommentsStore.get(fixture.sessionId)).toHaveLength(1);
  expect(reviewCommentsStore.get(fixture.sessionId)[0]).toMatchObject({
    path: "docs/scroll.md",
    source: "markdown-preview",
    startLine: 1,
    endLine: 1,
  });
});

test("File Source: clicking inside code body dismisses the floating Quote | Comment toolbar", async () => {
  await mountWorkspaceWithFile(
    {
      "src/dismiss.ts": ["const first = 1;", "const second = 2;", "const third = 3;"].join("\n"),
    },
    "src/dismiss.ts",
  );

  await expect
    .poll(() => rowsForLine(2).some((row) => row.textContent?.includes("const second = 2;")))
    .toBe(true);

  clickLineNumber(2);
  const toolbar = page.getByRole("toolbar", { name: "Selection actions" });
  await expect.element(toolbar).toBeVisible();

  // Clicking on the code body (not a line number or gutter utility) dismisses the toolbar.
  const host = document.querySelector("diffs-container")!;
  const codeCell =
    host.shadowRoot!.querySelector<HTMLElement>('[data-line="2"] [data-column-content]') ??
    host.shadowRoot!.querySelector<HTMLElement>('[data-line="2"]')!;
  codeCell.dispatchEvent(
    new PointerEvent("pointerdown", {
      bubbles: true,
      composed: true,
      button: 0,
      isPrimary: true,
      pointerId: 1,
      pointerType: "mouse",
    }),
  );

  await expect.element(toolbar).not.toBeInTheDocument();
});

test("File Source: hitting the 50-comment cap shows an error toast and inserts no orphan chip", async () => {
  const fixture = await mountWorkspaceWithFile(
    {
      "src/cap.ts": ["const one = 1;", "const two = 2;"].join("\n"),
    },
    "src/cap.ts",
  );

  await expect
    .poll(() => rowsForLine(1).some((row) => row.textContent?.includes("const one = 1;")))
    .toBe(true);

  const seed: ReviewCommentRecord[] = Array.from(
    { length: MAX_REVIEW_COMMENTS_PER_MESSAGE },
    (_, idx) => ({
      id: `rc_seed_${idx + 1}`,
      path: "src/other.ts",
      source: "file",
      scope: "selection",
      section: "File excerpt",
      comment: "",
      excerpt: `const v${idx + 1} = ${idx + 1};`,
      fenceLanguage: "ts",
      startLine: idx + 1,
      endLine: idx + 1,
    }),
  );
  reviewCommentsStore.setAll(fixture.sessionId, seed);
  expect(reviewCommentsStore.get(fixture.sessionId)).toHaveLength(MAX_REVIEW_COMMENTS_PER_MESSAGE);

  // Attempt to add a 51st comment via the inline draft card.
  clickLineNumber(1);
  await page
    .getByRole("toolbar", { name: "Selection actions" })
    .getByRole("button", { name: "Comment" })
    .click();
  const draftInput = page.getByPlaceholder("Add a comment…");
  await expect.element(draftInput).toBeVisible();
  await userEvent.type(draftInput, "Should not be lost");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");

  // Error toast appears, store stays at 50, draft stays open with user's text, and no orphan chip is in localStorage.
  await expect
    .element(
      page
        .getByLabelText("Notifications")
        .getByText(new RegExp(`Maximum of ${MAX_REVIEW_COMMENTS_PER_MESSAGE} review comments`)),
    )
    .toBeVisible();
  expect(reviewCommentsStore.get(fixture.sessionId)).toHaveLength(MAX_REVIEW_COMMENTS_PER_MESSAGE);
  await expect.element(draftInput).toHaveValue("Should not be lost");
  expect(window.localStorage.getItem(chatDraftKey(fixture.sessionId)) ?? "").toBe("");
});
