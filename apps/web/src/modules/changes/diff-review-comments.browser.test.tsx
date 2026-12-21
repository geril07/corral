import { resolveKeymap } from "@corral/client/resolve-keymap";
import type { CorralClient } from "@corral/client/corral-client";
import type { ReviewCommentRecord } from "@corral/protocol/composer-context";
import { defaultClientConfig, type LaunchProfile } from "@corral/protocol/config";
import type { Session, Task } from "@corral/protocol/rpc";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { cleanup, render } from "vitest-browser-react";
import { stubClipboard } from "../../../test/clipboard.ts";
import { writeFilesIn } from "../../../test/files-client.ts";
import { createGitRepo } from "../../../test/git-repo.ts";
import { runGitIn } from "../../../test/git-client.ts";
import { realServerClients } from "../../../test/real-client.ts";
import { IDLE_CHAT, recorded, scriptedChat } from "../../../test/recorded-chat.ts";
import { writeRepoFile } from "../../../test/repo-file-command.ts";
import { ToastProvider, TooltipProvider } from "../../common/ui/index.ts";
import { chatDraftKey } from "../../common/storage-keys.ts";
import { reviewCommentsStore } from "../chat/index.ts";
import { CorralClientProvider } from "../connection/index.ts";
import { AppearanceProvider } from "../settings/index.ts";
import { useTaskWorkspace } from "../shell/index.ts";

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
  await page.viewport(1024, 640);
});

interface DiffWorkspaceFixture {
  client: CorralClient;
  repo: string;
  task: Task;
  sessionId: string;
  sentFeedback: unknown[];
}

async function mountWorkspaceWithDiff(
  files: Record<string, string>,
  changes: Record<string, string>,
  options: {
    withPrimaryChat?: boolean;
    setupRepo?: ((repo: string) => Promise<void>) | undefined;
  } = {},
): Promise<DiffWorkspaceFixture> {
  const withPrimaryChat = options.withPrimaryChat ?? true;
  await page.viewport(1440, 900);
  const realClient = newClient();
  await expect.poll(() => realClient.connection.state.getSnapshot().status).toBe("connected");
  const repo = await createGitRepo("repo", [], files);
  const project = await realClient.connection.api.projects.add({ path: repo });
  const realTask = await realClient.connection.api.tasks.create({
    projectId: project.id,
    title: "Review diff",
    workspace: { type: "main-worktree" },
  });
  await writeFilesIn(repo, changes);
  await options.setupRepo?.(repo);

  const sessionId = "sess-primary-diff-review";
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

  const tabs = withPrimaryChat
    ? [
        { kind: "session", sessionId, group: "main", order: 0 },
        { kind: "changes", group: "companion", order: 0 },
      ]
    : [{ kind: "changes", group: "main", order: 0 }];
  window.localStorage.setItem(
    `corral.task-tabs.${task.id}`,
    JSON.stringify({
      version: 2,
      tabs,
      active: withPrimaryChat
        ? { main: `session:${sessionId}`, companion: "changes" }
        : { main: "changes" },
      focused: withPrimaryChat ? "companion" : "main",
      expanded: null,
      companionWidth: 640,
    }),
  );

  const realApi = realClient.connection.api;
  const sentFeedback: unknown[] = [];
  const chatProxy = new Proxy(realApi.chat, {
    get(target, property, receiver) {
      if (property === "watch") return chat.source.watch.bind(chat.source);
      if (property === "history") return () => Promise.resolve({ items: [], epoch: "ep-1" });
      if (property === "send")
        return async (input: unknown) => {
          sentFeedback.push(input);
        };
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

  return { client, repo, task, sessionId, sentFeedback };
}

function diffHostFor(path: string): HTMLElement {
  const headers = [...document.querySelectorAll<HTMLElement>("[data-diff-file-header]")];
  const header = headers.find((element) => element.dataset.diffPath === path);
  if (header === undefined) throw new Error(`Diff header for ${path} not found`);
  const host = header.closest("diffs-container");
  if (!(host instanceof HTMLElement)) throw new Error(`Diff host for ${path} not found`);
  return host;
}

function shadowText(path: string): string {
  return diffHostFor(path).shadowRoot?.textContent ?? "";
}

function diffLineCell(
  path: string,
  lineNumber: number,
  side: "old" | "new" | "context" = "new",
): HTMLElement {
  const shadowRoot = diffHostFor(path).shadowRoot;
  if (shadowRoot === null) throw new Error(`Missing shadow root for ${path}`);
  const cells = [
    ...shadowRoot.querySelectorAll<HTMLElement>(`[data-column-number="${lineNumber}"]`),
  ];
  const cell = cells.find((candidate) => {
    const lineType = candidate.getAttribute("data-line-type");
    if (side === "old") return lineType === "change-deletion";
    if (side === "new") return lineType === "change-addition" || lineType === "context";
    return lineType === "context";
  });
  if (cell === undefined) {
    throw new Error(
      `Line cell ${lineNumber} (${side}) not found in ${path}: ${cells
        .map((candidate) => candidate.getAttribute("data-line-type"))
        .join(",")}`,
    );
  }
  return cell;
}

function clickDiffLine(path: string, lineNumber: number, side: "old" | "new" | "context" = "new") {
  const cell = diffLineCell(path, lineNumber, side);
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

function pointerPoint(rect: DOMRect) {
  return {
    clientX: rect.left + rect.width / 2,
    clientY: rect.top + rect.height / 2,
  };
}

function dragDiffLines(
  path: string,
  from: { line: number; side: "old" | "new" | "context" },
  to: { line: number; side: "old" | "new" | "context" },
) {
  const start = diffLineCell(path, from.line, from.side);
  const end = diffLineCell(path, to.line, to.side);
  const startRect = start.getBoundingClientRect();
  const endRect = end.getBoundingClientRect();
  start.dispatchEvent(
    new PointerEvent("pointerdown", {
      bubbles: true,
      composed: true,
      button: 0,
      isPrimary: true,
      pointerId: 1,
      pointerType: "mouse",
      ...pointerPoint(startRect),
    }),
  );
  document.dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      composed: true,
      pointerId: 1,
      pointerType: "mouse",
      ...pointerPoint(endRect),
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
      ...pointerPoint(endRect),
    }),
  );
}

test("line selection Quote and Comment plus saved inline Edit/Delete sync with composer", async () => {
  const fixture = await mountWorkspaceWithDiff(
    {
      "src/app.ts": ["const a = 1;", "const b = 2;", "const c = 3;", "const d = 4;"].join("\n"),
    },
    {
      "src/app.ts": ["const a = 1;", "const b = 20;", "const c = 3;", "const d = 40;"].join("\n"),
    },
  );

  await expect.poll(() => shadowText("src/app.ts")).toContain("const b = 20;");
  await expect.element(page.getByRole("button", { name: "src/app.ts" })).toBeVisible();

  // Select the added line 2 on the new side -> floating Quote | Comment toolbar.
  clickDiffLine("src/app.ts", 2, "new");
  const toolbar = page.getByRole("toolbar", { name: "Selection actions" });
  await expect.element(toolbar).toBeVisible();
  await toolbar.getByRole("button", { name: "Quote" }).click();

  await expect.element(toolbar).not.toBeInTheDocument();
  await expect.poll(() => reviewCommentsStore.get(fixture.sessionId)).toHaveLength(1);
  const quote = reviewCommentsStore.get(fixture.sessionId)[0]!;
  expect(quote).toMatchObject({
    path: "src/app.ts",
    source: "diff",
    scope: "selection",
    section: "Branch vs main",
    comment: "",
    fenceLanguage: "diff",
    startLine: 2,
    endLine: 2,
    diffSide: "new",
  });
  expect(quote.excerpt).toContain("@@ -1,4 +1,4 @@");
  expect(quote.excerpt).toContain("+const b = 20;");
  expect(quote.contextBefore).toContain("const a = 1;");
  expect(quote.contextAfter).toContain("const c = 3;");
  await expect
    .element(page.getByRole("button", { name: "File excerpt, app.ts · L2" }))
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: "Edit comment" })).not.toBeInTheDocument();

  // Select added line 4 -> Comment -> inline draft opens under line 4.
  clickDiffLine("src/app.ts", 4, "new");
  await expect.element(toolbar).toBeVisible();
  await toolbar.getByRole("button", { name: "Comment" }).click();
  await expect.element(toolbar).not.toBeInTheDocument();
  const input = page.getByPlaceholder("Add a comment…");
  await expect.element(input).toBeVisible();
  await userEvent.type(input, "Use a named constant");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");

  await expect.element(page.getByText("Use a named constant", { exact: true })).toBeVisible();
  await expect.poll(() => reviewCommentsStore.get(fixture.sessionId)).toHaveLength(2);
  const saved = reviewCommentsStore.get(fixture.sessionId)[1]!;
  expect(saved).toMatchObject({
    path: "src/app.ts",
    source: "diff",
    scope: "selection",
    section: "Branch vs main",
    comment: "Use a named constant",
    startLine: 4,
    endLine: 4,
    diffSide: "new",
    fenceLanguage: "diff",
  });
  await expect
    .element(page.getByRole("button", { name: "Review comment, app.ts · L4" }))
    .toBeVisible();

  // Edit updates in place.
  await page.getByRole("button", { name: "Edit comment" }).click({ force: true });
  const editInput = page.getByPlaceholder("Add a comment…");
  await expect.element(editInput).toBeVisible();
  await userEvent.clear(editInput);
  await userEvent.type(editInput, "Updated note");
  await page.getByRole("button", { name: "Save" }).click();
  await expect.element(page.getByText("Updated note", { exact: true })).toBeVisible();
  expect(
    reviewCommentsStore.get(fixture.sessionId).find((record) => record.id === saved.id)?.comment,
  ).toBe("Updated note");

  // Delete removes inline card and composer chip.
  await page.getByRole("button", { name: "Delete comment" }).click({ force: true });
  await expect.element(page.getByText("Updated note")).not.toBeInTheDocument();
  await expect.poll(() => reviewCommentsStore.get(fixture.sessionId)).toHaveLength(1);
  await expect
    .element(page.getByRole("button", { name: "Review comment, app.ts · L4" }))
    .not.toBeInTheDocument();

  // Gutter + opens a draft directly on line 3; Escape cancels.
  const host = diffHostFor("src/app.ts");
  const row3 = host.shadowRoot!.querySelector<HTMLElement>('[data-line="3"]')!;
  row3.dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      composed: true,
      pointerType: "mouse",
      clientX: row3.getBoundingClientRect().left + 10,
      clientY: row3.getBoundingClientRect().top + 5,
    }),
  );
  await expect
    .poll(() => host.shadowRoot!.querySelector<HTMLElement>("[data-utility-button]") !== null)
    .toBe(true);
  const gutterButton = host.shadowRoot!.querySelector<HTMLElement>("[data-utility-button]")!;
  gutterButton.dispatchEvent(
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

test("cross-side drag from a deletion to an addition records a valid single-side selection", async () => {
  const oldLines = Array.from({ length: 13 }, (_, index) => `old line ${index + 1};`);
  const extras = Array.from({ length: 40 }, (_, index) => `extra line ${index + 1};`);
  const newLines = [...extras, ...oldLines.slice(0, 12), "new line 13;"];
  const fixture = await mountWorkspaceWithDiff(
    { "src/app.ts": `${oldLines.join("\n")}\n` },
    { "src/app.ts": `${newLines.join("\n")}\n` },
  );
  await page.viewport(1440, 1600);
  await expect.poll(() => shadowText("src/app.ts")).toContain("new line 13;");

  dragDiffLines("src/app.ts", { line: 13, side: "old" }, { line: 53, side: "new" });
  const toolbar = page.getByRole("toolbar", { name: "Selection actions" });
  await expect.element(toolbar).toBeVisible();
  await toolbar.getByRole("button", { name: "Quote" }).click();

  await expect.poll(() => reviewCommentsStore.get(fixture.sessionId)).toHaveLength(1);
  const quote = reviewCommentsStore.get(fixture.sessionId)[0]!;
  expect(quote).toMatchObject({
    path: "src/app.ts",
    source: "diff",
    scope: "selection",
    section: "Branch vs main",
    comment: "",
    startLine: 53,
    endLine: 53,
    diffSide: "new",
  });
  expect(quote.excerpt).toContain("@@ -10,4 +50,4 @@");
  expect(quote.excerpt).toContain("+new line 13;");
});

test("split layout resolves cross-side drags by paired visual row", async () => {
  const fixture = await mountWorkspaceWithDiff(
    { "src/app.ts": ["const old1 = 1;", "const old2 = 2;", "const old3 = 3;"].join("\n") },
    { "src/app.ts": ["const new1 = 1;", "const new2 = 2;", "const new3 = 3;"].join("\n") },
  );
  await expect.poll(() => shadowText("src/app.ts")).toContain("const new3 = 3;");
  const split = page.getByRole("radio", { name: "Split diff view" });
  await split.click();
  await expect.element(split).toHaveAttribute("aria-checked", "true");
  await expect
    .poll(() => {
      try {
        const oldCell = diffLineCell("src/app.ts", 3, "old");
        const newCell = diffLineCell("src/app.ts", 3, "new");
        return (
          Math.abs(oldCell.getBoundingClientRect().top - newCell.getBoundingClientRect().top) < 2
        );
      } catch {
        return false;
      }
    })
    .toBe(true);

  // Same paired row: old 3 -> new 3 selects only new 3.
  dragDiffLines("src/app.ts", { line: 3, side: "old" }, { line: 3, side: "new" });
  let toolbar = page.getByRole("toolbar", { name: "Selection actions" });
  await expect.element(toolbar).toBeVisible();
  await toolbar.getByRole("button", { name: "Quote" }).click();
  await expect.poll(() => reviewCommentsStore.get(fixture.sessionId)).toHaveLength(1);
  const first = reviewCommentsStore.get(fixture.sessionId)[0]!;
  expect(first).toMatchObject({
    startLine: 3,
    endLine: 3,
    diffSide: "new",
  });

  // Across paired rows: new 1 -> old 3 selects new 1..3.
  dragDiffLines("src/app.ts", { line: 1, side: "new" }, { line: 3, side: "old" });
  toolbar = page.getByRole("toolbar", { name: "Selection actions" });
  await expect.element(toolbar).toBeVisible();
  await toolbar.getByRole("button", { name: "Quote" }).click();
  await expect.poll(() => reviewCommentsStore.get(fixture.sessionId)).toHaveLength(2);
  const second = reviewCommentsStore.get(fixture.sessionId)[1]!;
  expect(second).toMatchObject({
    startLine: 1,
    endLine: 3,
    diffSide: "new",
  });
});

test("switching refs in Compare branches isolates comments per ref pair", async () => {
  const fixture = await mountWorkspaceWithDiff(
    { "src/shared.ts": "export const value = 0;\n" },
    {},
    {
      setupRepo: async (repo) => {
        await runGitIn(repo, ["checkout", "-b", "feat-a"]);
        await writeFilesIn(repo, { "src/shared.ts": "export const value = 1;\n" });
        await runGitIn(repo, ["add", "src/shared.ts"]);
        await runGitIn(repo, ["commit", "-m", "feat a"]);
        await runGitIn(repo, ["checkout", "main"]);
        await runGitIn(repo, ["checkout", "-b", "feat-b"]);
        await writeFilesIn(repo, { "src/shared.ts": "export const value = 2;\n" });
        await runGitIn(repo, ["add", "src/shared.ts"]);
        await runGitIn(repo, ["commit", "-m", "feat b"]);
        await runGitIn(repo, ["checkout", "main"]);
      },
    },
  );

  await expect.element(page.getByRole("button", { name: "Branch" })).toBeVisible();
  await page.getByRole("button", { name: "Branch" }).click();
  await page.getByRole("menuitemradio", { name: "Compare branches" }).click();
  await expect.element(page.getByRole("combobox", { name: "Base ref main" })).toBeVisible();
  await expect.element(page.getByRole("combobox", { name: "Head ref main" })).toBeVisible();

  await page.getByRole("combobox", { name: "Head ref main" }).click();
  const search = page.getByPlaceholder("Search refs…");
  await expect.element(search).toBeVisible();
  await userEvent.fill(search, "feat-a");
  await page.getByRole("option", { name: "feat-a" }).click();
  await expect.poll(() => shadowText("src/shared.ts")).toContain("export const value = 1;");

  const tab = page.getByRole("tab", { name: "Diff" });
  await userEvent.hover(tab);
  await expect
    .element(page.getByRole("tooltip").filter({ hasText: "Diff · main → feat-a" }))
    .toBeVisible();
  await userEvent.unhover(tab);

  clickDiffLine("src/shared.ts", 1, "new");
  await page
    .getByRole("toolbar", { name: "Selection actions" })
    .getByRole("button", { name: "Comment" })
    .click();
  const firstInput = page.getByPlaceholder("Add a comment…");
  await userEvent.type(firstInput, "Feat A note");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await expect.poll(() => reviewCommentsStore.get(fixture.sessionId)).toHaveLength(1);
  const featAComment = reviewCommentsStore.get(fixture.sessionId)[0]!;
  expect(featAComment).toMatchObject({
    comment: "Feat A note",
    section: "main → feat-a",
  });
  expect(featAComment.outdated).toBeUndefined();
  await expect.element(page.getByText("Feat A note", { exact: true })).toBeVisible();

  await page.getByRole("combobox", { name: "Head ref feat-a" }).click();
  const secondSearch = page.getByPlaceholder("Search refs…");
  await expect.element(secondSearch).toBeVisible();
  await userEvent.fill(secondSearch, "feat-b");
  await page.getByRole("option", { name: "feat-b" }).click();
  await expect.poll(() => shadowText("src/shared.ts")).toContain("export const value = 2;");
  await userEvent.hover(tab);
  await expect
    .element(page.getByRole("tooltip").filter({ hasText: "Diff · main → feat-b" }))
    .toBeVisible();
  await userEvent.unhover(tab);
  await expect.element(page.getByText("Feat A note")).not.toBeInTheDocument();
  expect(reviewCommentsStore.get(fixture.sessionId)[0]?.outdated).toBeUndefined();

  clickDiffLine("src/shared.ts", 1, "new");
  await page
    .getByRole("toolbar", { name: "Selection actions" })
    .getByRole("button", { name: "Comment" })
    .click();
  const secondInput = page.getByPlaceholder("Add a comment…");
  await userEvent.type(secondInput, "Feat B note");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await expect.poll(() => reviewCommentsStore.get(fixture.sessionId)).toHaveLength(2);
  expect(
    reviewCommentsStore.get(fixture.sessionId).find((record) => record.comment === "Feat B note")
      ?.section,
  ).toBe("main → feat-b");
  await expect.element(page.getByText("Feat B note", { exact: true })).toBeVisible();

  await page.getByRole("combobox", { name: "Head ref feat-b" }).click();
  const thirdSearch = page.getByPlaceholder("Search refs…");
  await expect.element(thirdSearch).toBeVisible();
  await userEvent.fill(thirdSearch, "feat-a");
  await page.getByRole("option", { name: "feat-a" }).click();
  await expect.poll(() => shadowText("src/shared.ts")).toContain("export const value = 1;");
  await expect.element(page.getByText("Feat A note", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Feat B note")).not.toBeInTheDocument();
  const records = reviewCommentsStore.get(fixture.sessionId);
  expect(records).toHaveLength(2);
  expect(records.every((record) => record.outdated === undefined)).toBe(true);
});

test("collapsing a file with an open draft clears it so another file's selection toolbar opens", async () => {
  await mountWorkspaceWithDiff(
    { "src/a.ts": "const a = 1;\n", "src/b.ts": "const b = 1;\n" },
    { "src/a.ts": "const a = 2;\n", "src/b.ts": "const b = 2;\n" },
  );
  await expect.poll(() => shadowText("src/a.ts")).toContain("const a = 2;");
  await expect.poll(() => shadowText("src/b.ts")).toContain("const b = 2;");

  const toolbar = page.getByRole("toolbar", { name: "Selection actions" });
  clickDiffLine("src/a.ts", 1, "new");
  await expect.element(toolbar).toBeVisible();
  await toolbar.getByRole("button", { name: "Comment" }).click();
  const input = page.getByPlaceholder("Add a comment…");
  await expect.element(input).toBeVisible();
  await userEvent.type(input, "Draft on a");

  const headerA = document.querySelector<HTMLElement>(
    '[data-diff-file-header][data-diff-path="src/a.ts"]',
  );
  if (headerA === null) throw new Error("file a header missing");
  const collapseA = headerA.querySelector<HTMLButtonElement>('[aria-label="Collapse diff"]');
  if (collapseA === null) throw new Error("collapse button for file a missing");
  collapseA.click();
  await expect.element(page.getByPlaceholder("Add a comment…")).not.toBeInTheDocument();

  clickDiffLine("src/b.ts", 1, "new");
  await expect.element(toolbar).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(toolbar).not.toBeInTheDocument();

  clickDiffLine("src/b.ts", 1, "new");
  await expect.element(toolbar).toBeVisible();
  await toolbar.getByRole("button", { name: "Comment" }).click();
  const secondInput = page.getByPlaceholder("Add a comment…");
  await expect.element(secondInput).toBeVisible();
  await userEvent.type(secondInput, "Draft on b");
  await page.getByRole("button", { name: "Collapse all files" }).click();
  await expect.element(page.getByRole("button", { name: "Expand all files" })).toBeVisible();
  await expect.element(page.getByPlaceholder("Add a comment…")).not.toBeInTheDocument();

  const collapsedHeaderA = document.querySelector<HTMLElement>(
    '[data-diff-file-header][data-diff-path="src/a.ts"]',
  );
  if (collapsedHeaderA === null) throw new Error("collapsed file a header missing");
  const expandA = collapsedHeaderA.querySelector<HTMLButtonElement>('[aria-label="Expand diff"]');
  if (expandA === null) throw new Error("expand button for file a missing");
  expandA.click();
  await expect.poll(() => shadowText("src/a.ts")).toContain("const a = 2;");

  clickDiffLine("src/a.ts", 1, "new");
  await expect.element(toolbar).toBeVisible();
});

test("file-level Comment on file expands a collapsed file, drafts, saves and syncs", async () => {
  const files: Record<string, string> = {};
  const changes: Record<string, string> = {};
  for (let index = 0; index < 12; index += 1) {
    const id = String(index).padStart(2, "0");
    files[`src/file-${id}.ts`] = `export const file${index} = ${index};\n`;
    changes[`src/file-${id}.ts`] = `export const file${index} = ${index + 100};\n`;
  }
  const fixture = await mountWorkspaceWithDiff(files, changes);

  await expect.element(page.getByRole("button", { name: "src/file-11.ts" })).toBeVisible();
  // 12 files auto-collapse; expand the target via its header Comment on file button.
  const header = document.querySelector<HTMLElement>(
    '[data-diff-file-header][data-diff-path="src/file-11.ts"]',
  );
  if (header === null) throw new Error("collapsed file header missing");
  const expandButton = header.querySelector<HTMLElement>('[aria-label="Expand diff"]');
  if (expandButton === null) throw new Error("Expand diff button missing");
  await expect.element(expandButton).toBeVisible();
  const commentButton = header.querySelector<HTMLButtonElement>('[aria-label="Comment on file"]');
  if (commentButton === null) throw new Error("Comment on file button missing");
  commentButton.click();

  await expect.element(page.getByPlaceholder("Add a comment…")).toBeVisible();
  const collapseButton = header.querySelector<HTMLElement>('[aria-label="Collapse diff"]');
  if (collapseButton === null) throw new Error("Collapse diff button missing");
  await expect.element(collapseButton).toBeVisible();
  const input = page.getByPlaceholder("Add a comment…");
  await userEvent.type(input, "Whole file remark");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");

  await expect.element(page.getByText("Whole file remark", { exact: true })).toBeVisible();
  await expect.poll(() => reviewCommentsStore.get(fixture.sessionId)).toHaveLength(1);
  const record: ReviewCommentRecord = reviewCommentsStore.get(fixture.sessionId)[0]!;
  expect(record).toMatchObject({
    path: "src/file-11.ts",
    source: "diff",
    scope: "file",
    section: "Branch vs main",
    comment: "Whole file remark",
    excerpt: "src/file-11.ts",
    fenceLanguage: "",
  });
  expect(record.startLine).toBeUndefined();
  expect(record.endLine).toBeUndefined();
  expect(record.diffSide).toBeUndefined();
  await expect.element(page.getByRole("group", { name: "Review feedback" })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Review comment, file-11.ts" }))
    .toBeVisible();

  // Edit and delete the file-level inline card keep the store and composer chip in sync.
  await page.getByRole("button", { name: "Edit comment" }).click({ force: true });
  const editInput = page.getByPlaceholder("Add a comment…");
  await expect.element(editInput).toBeVisible();
  await userEvent.clear(editInput);
  await userEvent.type(editInput, "Updated file remark");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await expect.element(page.getByText("Updated file remark", { exact: true })).toBeVisible();
  expect(reviewCommentsStore.get(fixture.sessionId)[0]?.comment).toBe("Updated file remark");

  await page.getByRole("button", { name: "Delete comment" }).click({ force: true });
  await expect.element(page.getByText("Updated file remark")).not.toBeInTheDocument();
  await expect.poll(() => reviewCommentsStore.get(fixture.sessionId)).toHaveLength(0);
  await expect
    .element(page.getByRole("button", { name: "Review comment, file-11.ts" }))
    .not.toBeInTheDocument();
  await expect
    .element(page.getByRole("group", { name: "Review feedback" }))
    .not.toBeInTheDocument();
});

test("Comment on file on a scrolled sticky header returns to the file top and focuses the draft", async () => {
  const lines = Array.from({ length: 120 }, (_, index) => `const line${index} = ${index};`).join(
    "\n",
  );
  await mountWorkspaceWithDiff(
    { "src/tall.ts": "const line0 = 0;\n" },
    { "src/tall.ts": `${lines}\n` },
  );
  await expect.poll(() => shadowText("src/tall.ts")).toContain("const line1 = 1;");
  const scroller = document.querySelector<HTMLElement>(".diff-code-view-surface");
  const header = document.querySelector<HTMLElement>(
    '[data-diff-file-header][data-diff-path="src/tall.ts"]',
  );
  if (scroller === null || header === null) throw new Error("tall diff surface or header missing");
  await expect.poll(() => scroller.scrollHeight).toBeGreaterThan(1500);
  scroller.scrollTop = 600;
  await expect.poll(() => scroller.scrollTop).toBeGreaterThan(400);
  await expect
    .poll(() => Math.abs(header.getBoundingClientRect().top - scroller.getBoundingClientRect().top))
    .toBeLessThanOrEqual(1);

  const commentButton = header.querySelector<HTMLButtonElement>('[aria-label="Comment on file"]');
  if (commentButton === null) throw new Error("Comment on file button missing");
  commentButton.click();

  const input = page.getByPlaceholder("Add a comment…");
  await expect.element(input).toBeVisible();
  await expect.element(input).toHaveFocus();
  await expect.poll(() => scroller.scrollTop).toBeLessThan(100);
});

test("old-side deletion selections quote and comment on the deletions side", async () => {
  const fixture = await mountWorkspaceWithDiff(
    { "src/app.ts": ["const a = 1;", "const b = 2;", "const c = 3;"].join("\n") },
    { "src/app.ts": ["const a = 1;", "const c = 3;"].join("\n") },
  );
  await expect.poll(() => shadowText("src/app.ts")).toContain("const b = 2;");

  clickDiffLine("src/app.ts", 2, "old");
  const toolbar = page.getByRole("toolbar", { name: "Selection actions" });
  await expect.element(toolbar).toBeVisible();
  await toolbar.getByRole("button", { name: "Quote" }).click();
  await expect.poll(() => reviewCommentsStore.get(fixture.sessionId)).toHaveLength(1);
  const quote = reviewCommentsStore.get(fixture.sessionId)[0]!;
  expect(quote).toMatchObject({
    source: "diff",
    scope: "selection",
    comment: "",
    startLine: 2,
    endLine: 2,
    diffSide: "old",
    fenceLanguage: "diff",
  });
  expect(quote.excerpt).toContain("-const b = 2;");

  clickDiffLine("src/app.ts", 2, "old");
  await expect.element(toolbar).toBeVisible();
  await toolbar.getByRole("button", { name: "Comment" }).click();
  const input = page.getByPlaceholder("Add a comment…");
  await userEvent.type(input, "Removed line note");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await expect.element(page.getByText("Removed line note", { exact: true })).toBeVisible();
  await expect.poll(() => reviewCommentsStore.get(fixture.sessionId)).toHaveLength(2);
  expect(reviewCommentsStore.get(fixture.sessionId)[1]).toMatchObject({
    comment: "Removed line note",
    diffSide: "old",
    startLine: 2,
    endLine: 2,
  });
});

test("file-level drafts coexist with binary diff special bodies", async () => {
  const fixture = await mountWorkspaceWithDiff(
    { "README.md": "hello\n" },
    {},
    {
      setupRepo: async (repo) => {
        await writeRepoFile(repo, "blob.bin", { base64: "AAEC/w==" });
      },
    },
  );
  await expect.element(page.getByRole("button", { name: "blob.bin" })).toBeVisible();
  await expect.element(page.getByText("Binary file").first()).toBeVisible();

  const header = document.querySelector<HTMLElement>(
    '[data-diff-file-header][data-diff-path="blob.bin"]',
  );
  if (header === null) throw new Error("binary file header missing");
  const commentButton = header.querySelector<HTMLButtonElement>('[aria-label="Comment on file"]');
  if (commentButton === null) throw new Error("Comment on file button missing");
  commentButton.click();

  const input = page.getByPlaceholder("Add a comment…");
  await expect.element(input).toBeVisible();
  await expect.element(page.getByText("Binary file").first()).toBeVisible();
  await userEvent.type(input, "Binary note");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");

  await expect.element(page.getByText("Binary note", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Binary file").first()).toBeVisible();
  await expect.poll(() => reviewCommentsStore.get(fixture.sessionId)).toHaveLength(1);
  expect(reviewCommentsStore.get(fixture.sessionId)[0]).toMatchObject({
    path: "blob.bin",
    source: "diff",
    scope: "file",
    comment: "Binary note",
    fenceLanguage: "",
  });
});

test("50-comment cap keeps an open diff draft with the user's text", async () => {
  const fixture = await mountWorkspaceWithDiff(
    { "src/app.ts": "const a = 1;\n" },
    { "src/app.ts": "const a = 2;\n" },
  );
  await expect.poll(() => shadowText("src/app.ts")).toContain("const a = 2;");

  const seed: ReviewCommentRecord[] = Array.from({ length: 50 }, (_, index) => ({
    id: `rc_seed_${index + 1}`,
    path: "src/other.ts",
    source: "diff",
    scope: "selection",
    section: "Branch vs main",
    comment: "",
    excerpt: "const x = 1;",
    fenceLanguage: "diff",
    startLine: 1,
    endLine: 1,
    diffSide: "new",
  }));
  reviewCommentsStore.setAll(fixture.sessionId, seed);
  await expect.element(page.getByRole("group", { name: "Review feedback" })).toBeVisible();

  clickDiffLine("src/app.ts", 1, "new");
  await page
    .getByRole("toolbar", { name: "Selection actions" })
    .getByRole("button", { name: "Comment" })
    .click();
  const input = page.getByPlaceholder("Add a comment…");
  await expect.element(input).toBeVisible();
  await userEvent.type(input, "Should not be lost");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");

  await expect
    .element(
      page
        .getByLabelText("Notifications")
        .getByText("Maximum of 50 review comments per message reached."),
    )
    .toBeVisible();
  expect(reviewCommentsStore.get(fixture.sessionId)).toHaveLength(50);
  await expect.element(input).toHaveValue("Should not be lost");
});

test("diff selection toolbar dismisses on Escape, outside click, scroll and comparison change", async () => {
  await mountWorkspaceWithDiff(
    { "src/app.ts": "const a = 1;\n" },
    { "src/app.ts": "const a = 2;\n" },
  );
  await expect.poll(() => shadowText("src/app.ts")).toContain("const a = 2;");
  const toolbar = page.getByRole("toolbar", { name: "Selection actions" });

  clickDiffLine("src/app.ts", 1, "new");
  await expect.element(toolbar).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(toolbar).not.toBeInTheDocument();

  clickDiffLine("src/app.ts", 1, "new");
  await expect.element(toolbar).toBeVisible();
  const host = diffHostFor("src/app.ts");
  const row = host.shadowRoot!.querySelector<HTMLElement>('[data-line="1"]')!;
  row.dispatchEvent(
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

  clickDiffLine("src/app.ts", 1, "new");
  await expect.element(toolbar).toBeVisible();
  const scroller = document.querySelector<HTMLElement>(".diff-code-view-surface")!;
  scroller.dispatchEvent(new Event("scroll"));
  await expect.element(toolbar).not.toBeInTheDocument();

  clickDiffLine("src/app.ts", 1, "new");
  await expect.element(toolbar).toBeVisible();
  await page.getByRole("button", { name: "Branch" }).click();
  await page.getByRole("menuitemradio", { name: "Uncommitted" }).click();
  await expect.element(toolbar).not.toBeInTheDocument();
});

test("diff commenting controls are omitted when there is no primary chat session", async () => {
  await mountWorkspaceWithDiff(
    { "src/app.ts": "const a = 1;\n" },
    { "src/app.ts": "const a = 2;\n" },
    { withPrimaryChat: false },
  );
  await expect.poll(() => shadowText("src/app.ts")).toContain("const a = 2;");
  expect(document.querySelector('[aria-label="Comment on file"]')).toBeNull();

  clickDiffLine("src/app.ts", 1, "new");
  await expect
    .element(page.getByRole("toolbar", { name: "Selection actions" }))
    .not.toBeInTheDocument();
});

test("diff refresh relocates shifted comments, marks rewritten ones Outdated, and falls back for vanished anchors", async () => {
  const fixture = await mountWorkspaceWithDiff(
    {
      "src/drift.ts": ["const a = 1;", "const target = 2;", "const z = 3;"].join("\n"),
    },
    {
      "src/drift.ts": ["const a = 1;", "const target = 20;", "const z = 3;"].join("\n"),
    },
  );
  await expect.poll(() => shadowText("src/drift.ts")).toContain("const target = 20;");

  clickDiffLine("src/drift.ts", 2, "new");
  await page
    .getByRole("toolbar", { name: "Selection actions" })
    .getByRole("button", { name: "Comment" })
    .click();
  const input = page.getByPlaceholder("Add a comment…");
  await userEvent.type(input, "Watch this target");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await expect.element(page.getByText("Watch this target", { exact: true })).toBeVisible();
  await expect.poll(() => reviewCommentsStore.get(fixture.sessionId)[0]?.startLine).toBe(2);

  // Shift lines down by 2 -> refresh -> comment relocates to line 4.
  await writeFilesIn(fixture.repo, {
    "src/drift.ts": [
      "// new line 1",
      "// new line 2",
      "const a = 1;",
      "const target = 20;",
      "const z = 3;",
    ].join("\n"),
  });
  await page.getByRole("button", { name: "Refresh diff" }).click();
  await expect.poll(() => reviewCommentsStore.get(fixture.sessionId)[0]?.startLine).toBe(4);
  expect(reviewCommentsStore.get(fixture.sessionId)[0]?.outdated).toBeUndefined();
  await expect.element(page.getByText("Outdated", { exact: true })).not.toBeInTheDocument();

  // Rewrite the anchored line -> refresh -> marked Outdated and kept visible.
  await writeFilesIn(fixture.repo, {
    "src/drift.ts": ["// rewritten", "// target removed", "const z = 3;"].join("\n"),
  });
  await page.getByRole("button", { name: "Refresh diff" }).click();
  await expect.poll(() => reviewCommentsStore.get(fixture.sessionId)[0]?.outdated).toBe(true);
  await expect.element(page.getByText("Outdated", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Watch this target", { exact: true })).toBeVisible();
  // The old anchor line no longer exists in any hunk -> card falls back to the top of the file.
  const card = page.getByText("Watch this target", { exact: true }).element();
  const host = diffHostFor("src/drift.ts");
  const firstRow = host.shadowRoot?.querySelector<HTMLElement>('[data-line="1"]');
  if (firstRow === null || firstRow === undefined) throw new Error("first diff row missing");
  expect(card.getBoundingClientRect().top).toBeLessThan(firstRow.getBoundingClientRect().top);
});

test("switching comparison modes keeps sections isolated without marking other comments outdated", async () => {
  const fixture = await mountWorkspaceWithDiff(
    { "src/app.ts": "const a = 1;\n" },
    { "src/app.ts": "const a = 2;\n" },
  );
  await expect.poll(() => shadowText("src/app.ts")).toContain("const a = 2;");

  clickDiffLine("src/app.ts", 1, "new");
  await page
    .getByRole("toolbar", { name: "Selection actions" })
    .getByRole("button", { name: "Comment" })
    .click();
  const input = page.getByPlaceholder("Add a comment…");
  await userEvent.type(input, "Branch section note");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await expect.poll(() => reviewCommentsStore.get(fixture.sessionId)).toHaveLength(1);
  const branchComment = reviewCommentsStore.get(fixture.sessionId)[0]!;
  expect(branchComment.section).toBe("Branch vs main");

  // Switch Branch -> Uncommitted.
  await page.getByRole("button", { name: "Branch" }).click();
  await page.getByRole("menuitemradio", { name: "Uncommitted" }).click();
  await expect.poll(() => shadowText("src/app.ts")).toContain("const a = 2;");
  await expect.element(page.getByText("Branch section note")).not.toBeInTheDocument();
  expect(reviewCommentsStore.get(fixture.sessionId)).toHaveLength(1);
  expect(reviewCommentsStore.get(fixture.sessionId)[0]?.outdated).toBeUndefined();

  // Add comment in Uncommitted section.
  clickDiffLine("src/app.ts", 1, "new");
  await page
    .getByRole("toolbar", { name: "Selection actions" })
    .getByRole("button", { name: "Comment" })
    .click();
  const secondInput = page.getByPlaceholder("Add a comment…");
  await userEvent.type(secondInput, "Uncommitted section note");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await expect.poll(() => reviewCommentsStore.get(fixture.sessionId)).toHaveLength(2);
  await expect.element(page.getByText("Uncommitted section note", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Branch section note")).not.toBeInTheDocument();

  // Switch back -> Branch comment renders, Uncommitted comment does not, neither outdated.
  await page.getByRole("button", { name: "Uncommitted" }).click();
  await page.getByRole("menuitemradio", { name: "Branch" }).click();
  await expect.poll(() => shadowText("src/app.ts")).toContain("const a = 2;");
  await expect.element(page.getByText("Branch section note", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Uncommitted section note")).not.toBeInTheDocument();
  const all = reviewCommentsStore.get(fixture.sessionId);
  expect(all).toHaveLength(2);
  expect(all.every((record) => record.outdated === undefined)).toBe(true);
});

test("ReviewFeedbackBar copies clean Markdown and sends diff review comments", async () => {
  const fixture = await mountWorkspaceWithDiff(
    { "src/app.ts": "const a = 1;\n" },
    { "src/app.ts": "const a = 2;\n" },
  );
  await expect.poll(() => shadowText("src/app.ts")).toContain("const a = 2;");

  // Line comment + file-level comment.
  clickDiffLine("src/app.ts", 1, "new");
  await page
    .getByRole("toolbar", { name: "Selection actions" })
    .getByRole("button", { name: "Comment" })
    .click();
  const input = page.getByPlaceholder("Add a comment…");
  await userEvent.type(input, "Line note");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await expect.poll(() => reviewCommentsStore.get(fixture.sessionId)).toHaveLength(1);

  const header = document.querySelector<HTMLElement>(
    '[data-diff-file-header][data-diff-path="src/app.ts"]',
  );
  if (header === null) throw new Error("header missing");
  header.querySelector<HTMLButtonElement>('[aria-label="Comment on file"]')!.click();
  const fileInput = page.getByPlaceholder("Add a comment…");
  await userEvent.type(fileInput, "File note");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await expect.poll(() => reviewCommentsStore.get(fixture.sessionId)).toHaveLength(2);

  const feedback = page.getByRole("group", { name: "Review feedback" });
  await expect.element(feedback).toBeVisible();
  await expect.element(feedback.getByText("2")).toBeVisible();

  const written: string[] = [];
  const clipboard = stubClipboard(async (text) => {
    written.push(text);
  });
  try {
    await feedback.getByRole("button", { name: "Copy review comments" }).click();
    await expect
      .poll(() => document.querySelector('[data-slot="toast"]')?.textContent ?? "")
      .toContain("Copied review comments");
    expect(written.at(-1)).toContain("## src/app.ts");
    expect(written.at(-1)).toContain("Line note");
    expect(written.at(-1)).toContain("File note");
    expect(written.at(-1)).toContain("```diff");
    expect(reviewCommentsStore.get(fixture.sessionId)).toHaveLength(2);
  } finally {
    clipboard.restore();
  }

  await vi.waitFor(() => {
    const storedDraft = window.localStorage.getItem(chatDraftKey(fixture.sessionId)) ?? "";
    expect(storedDraft).toContain("corral-context://v1/review-comment/");
  });
  await feedback.getByRole("button", { name: "Go to chat" }).click();
  await expect
    .element(page.getByRole("tab", { name: /Chat/ }))
    .toHaveAttribute("aria-selected", "true");
  await expect
    .poll(() => document.activeElement?.getAttribute("data-session-id"))
    .toBe(fixture.sessionId);

  await feedback.getByRole("button", { name: "Send feedback" }).click();
  await expect.poll(() => fixture.sentFeedback.length).toBe(1);
  const sent = fixture.sentFeedback[0] as {
    text: string;
    reviewComments?: ReviewCommentRecord[];
  };
  expect(sent.text).toContain("corral-context://v1/review-comment/");
  expect(sent.reviewComments).toHaveLength(2);
  expect(sent.reviewComments?.map((record) => record.scope).toSorted()).toEqual([
    "file",
    "selection",
  ]);
  expect(sent.reviewComments?.every((record) => record.source === "diff")).toBe(true);
  await expect.poll(() => reviewCommentsStore.get(fixture.sessionId)).toHaveLength(0);
  await expect.element(feedback).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "File excerpt, app.ts · L1" }))
    .not.toBeInTheDocument();
});
