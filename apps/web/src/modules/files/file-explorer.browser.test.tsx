import type { CorralClient } from "@corral/client/corral-client";
import type { Task } from "@corral/protocol/rpc";
import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { stubClipboard } from "../../../test/clipboard.ts";
import { writeConfig } from "../../../test/config-command.ts";
import { createGitRepo } from "../../../test/git-repo.ts";
import { expectPromptValue } from "../../../test/prompt-value.ts";
import { prefixShifted, realServerClients } from "../../../test/real-client.ts";
import { renderApp } from "../../../test/render-app.tsx";

const { newClient } = realServerClients();

interface Seeded {
  client: CorralClient;
  repo: string;
  projectId: string;
  task: Task;
  href: string;
}

async function seedTask(
  files: Record<string, string>,
  options: { primary?: boolean; title?: string } = {},
): Promise<Seeded> {
  const client = newClient();
  await expect.poll(() => client.connection.state.getSnapshot().status).toBe("connected");
  const repo = await createGitRepo("explorer", [], files);
  const { api } = client.connection;
  const project = await api.projects.add({ path: repo });
  const task = await api.tasks.create({
    projectId: project.id,
    title: options.title ?? "Explorer",
    ...(options.primary === false ? {} : { agent: { kind: "pi" } }),
    workspace: { type: "main-worktree" },
  });
  return {
    client,
    repo,
    projectId: project.id,
    task,
    href: `/?project=${project.id}&task=${task.id}`,
  };
}

function replaceFiles(client: CorralClient, files: typeof client.connection.api.files) {
  const real = client.connection.api;
  const api = new Proxy(real, {
    get(target, property, receiver) {
      return property === "files" ? files : Reflect.get(target, property, receiver);
    },
  });
  Object.defineProperty(client.connection, "api", { configurable: true, value: api });
}

const filesTab = () => page.getByRole("tab", { name: "Files", exact: true });
const tree = () => page.getByRole("tree", { name: "Workspace files" });
const sessionTabs = () => page.getByRole("tablist", { name: "Sessions" });
const companionTabs = () => page.getByRole("tablist", { name: "Companion tabs" });
const searchInput = () => page.getByRole("searchbox", { name: "Search files" });

async function openFiles() {
  await prefixShifted("e");
  await expect.element(filesTab()).toHaveAttribute("aria-selected", "true");
  await expect.element(tree()).toBeVisible();
}

function isItalic(tab: Element): boolean {
  const label = tab.querySelector(".visual-tab-label");
  return label instanceof HTMLElement && getComputedStyle(label).fontStyle === "italic";
}

test("open-files opens the lazy tree, marks gitignored rows, and expand-all skips ignored folders", async () => {
  const seeded = await seedTask({
    "README.md": "# Explorer\n",
    ".gitignore": "node_modules/\nignored.txt\n",
    "ignored.txt": "ignored\n",
    "node_modules/pkg/index.js": "module.exports = 1;\n",
    "src/app.ts": "export const app = 1;\n",
    "src/nested/util.ts": "export const util = 2;\n",
  });
  const real = seeded.client.connection.api;
  const listCalls: Array<string | undefined> = [];
  const list = vi.fn<typeof real.files.list>(async (input, options) => {
    listCalls.push(input.path);
    return real.files.list(input, options);
  });
  const files = new Proxy(real.files, {
    get(target, property, receiver) {
      return property === "list" ? list : Reflect.get(target, property, receiver);
    },
  });
  replaceFiles(seeded.client, files);

  await renderApp(seeded.client, [seeded.href]);
  await expect.element(sessionTabs().getByRole("tab", { name: /^Chat/ })).toBeVisible();
  await openFiles();

  await expect.element(filesTab()).toHaveAttribute("aria-selected", "true");
  await userEvent.hover(filesTab());
  await expect
    .element(page.getByRole("tooltip").filter({ hasText: seeded.task.workspacePath }))
    .toBeVisible();

  const root = tree();
  await expect.element(root.getByRole("treeitem", { name: "src" })).toBeVisible();
  await expect.element(root.getByRole("treeitem", { name: "README.md" })).toBeVisible();
  expect(listCalls).toEqual([undefined]);

  const ignoredColor = getComputedStyle(
    root.getByRole("treeitem", { name: "ignored.txt" }).element(),
  ).color;
  const normalColor = getComputedStyle(
    root.getByRole("treeitem", { name: "README.md" }).element(),
  ).color;
  expect(ignoredColor).not.toBe(normalColor);

  await root.getByRole("treeitem", { name: "src" }).click();
  await expect.element(root.getByRole("treeitem", { name: "src/app.ts" })).toBeVisible();
  await expect.element(root.getByRole("treeitem", { name: "nested" })).toBeVisible();
  expect(listCalls).toEqual([undefined, "src"]);

  await root.getByRole("treeitem", { name: "nested" }).click();
  await expect.element(root.getByRole("treeitem", { name: "src/nested/util.ts" })).toBeVisible();
  expect(listCalls).toEqual([undefined, "src", "src/nested"]);

  await page.getByRole("button", { name: "Expand all folders" }).click();
  await expect.element(root.getByRole("treeitem", { name: "src/nested/util.ts" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Collapse all folders" })).toBeVisible();
  expect(listCalls.some((path) => path?.startsWith("node_modules"))).toBe(false);

  await page.getByRole("button", { name: "Collapse all folders" }).click();
  await expect.element(root.getByRole("treeitem", { name: "src/app.ts" })).not.toBeInTheDocument();
  await expect.element(root.getByRole("treeitem", { name: "src" })).toBeVisible();

  listCalls.length = 0;
  await page.getByRole("button", { name: "Refresh files" }).click();
  await expect.poll(() => listCalls[0]).toBeUndefined();
  await expect.element(root.getByRole("treeitem", { name: "src" })).toBeVisible();
});

test("single-click uses one italic preview slot, while explicit opens and Keep open pin tabs", async () => {
  const seeded = await seedTask({
    "src/a.ts": "export const a = 1;\n",
    "src/b.ts": "export const b = 2;\n",
    "src/c.ts": "export const c = 3;\n",
    "src/d.ts": "export const d = 4;\n",
  });
  await renderApp(seeded.client, [seeded.href]);
  await openFiles();
  await tree().getByRole("treeitem", { name: "src" }).click();
  await expect.element(tree().getByRole("treeitem", { name: "src/a.ts" })).toBeVisible();

  await tree().getByRole("treeitem", { name: "src/a.ts" }).click();
  const mainTabs = sessionTabs();
  await expect
    .element(mainTabs.getByRole("tab", { name: "a.ts" }))
    .toHaveAttribute("aria-selected", "true");
  expect(isItalic(mainTabs.getByRole("tab", { name: "a.ts" }).element())).toBe(true);
  expect(page.getByRole("tab", { name: "a.ts" }).elements()).toHaveLength(1);

  await tree().getByRole("treeitem", { name: "src/b.ts" }).click();
  await expect
    .element(mainTabs.getByRole("tab", { name: "b.ts" }))
    .toHaveAttribute("aria-selected", "true");
  expect(isItalic(mainTabs.getByRole("tab", { name: "b.ts" }).element())).toBe(true);
  await expect.element(mainTabs.getByRole("tab", { name: "a.ts" })).not.toBeInTheDocument();

  await userEvent.dblClick(tree().getByRole("treeitem", { name: "src/c.ts" }));
  await expect
    .element(sessionTabs().getByRole("tab", { name: "c.ts" }))
    .toHaveAttribute("aria-selected", "true");
  expect(isItalic(sessionTabs().getByRole("tab", { name: "c.ts" }).element())).toBe(false);
  await expect.element(mainTabs.getByRole("tab", { name: "b.ts" })).not.toBeInTheDocument();

  await tree().getByRole("treeitem", { name: "src/d.ts" }).click();
  const preview = mainTabs.getByRole("tab", { name: "d.ts" });
  await expect.element(preview).toHaveAttribute("aria-selected", "true");
  expect(isItalic(preview.element())).toBe(true);

  await userEvent.click(preview, { button: "right" });
  const menu = page.getByRole("menu", { name: "File actions for d.ts" });
  await expect.element(menu).toBeVisible();
  expect(
    menu
      .getByRole("menuitem")
      .elements()
      .map((element) => element.textContent),
  ).toEqual(["Keep open", "Open in editor", "Copy path", "Move to other group", "Close"]);
  await menu.getByRole("menuitem", { name: "Keep open" }).click();
  await expect
    .poll(() => preview.element().querySelector(".visual-tab-label")?.getAttribute("data-preview"))
    .toBeNull();
  expect(isItalic(preview.element())).toBe(false);

  await tree().getByRole("treeitem", { name: "src/b.ts" }).click();
  const previewB = mainTabs.getByRole("tab", { name: "b.ts" });
  await expect.element(previewB).toHaveAttribute("aria-selected", "true");
  expect(isItalic(previewB.element())).toBe(true);
  await userEvent.dblClick(previewB);
  await expect.poll(() => isItalic(previewB.element())).toBe(false);

  // A pinned tab is focused by a single click, never duplicated or demoted to a preview.
  await tree().getByRole("treeitem", { name: "src/c.ts" }).click();
  await expect
    .element(mainTabs.getByRole("tab", { name: "c.ts" }))
    .toHaveAttribute("aria-selected", "true");
  expect(isItalic(mainTabs.getByRole("tab", { name: "c.ts" }).element())).toBe(false);
  expect(page.getByRole("tab", { name: "c.ts" }).elements()).toHaveLength(1);
});

test("row menus open, copy with a toast, open in editor and add a composer mention", async () => {
  window.localStorage.setItem(
    "corral.appearance",
    JSON.stringify({ scale: 100, tabPosition: "top", openLocation: "current" }),
  );
  await writeConfig({ editor: { command: "/bin/sh -c 'sleep 60' _ {file}" } });
  const seeded = await seedTask({
    "src/app.ts": "export const app = 1;\n",
    "src/util.ts": "export const util = 2;\n",
  });
  const clipboard = stubClipboard(async () => undefined);
  try {
    await renderApp(seeded.client, [seeded.href]);
    await openFiles();
    await tree().getByRole("treeitem", { name: "src" }).click();
    await expect.element(tree().getByRole("treeitem", { name: "src/app.ts" })).toBeVisible();

    const appRow = tree().getByRole("treeitem", { name: "src/app.ts" });
    await userEvent.click(appRow, { button: "right" });
    let menu = page.getByRole("menu", { name: "File actions for src/app.ts" });
    await expect.element(menu).toBeVisible();
    expect(
      menu
        .getByRole("menuitem")
        .elements()
        .map((element) => element.textContent),
    ).toEqual(["Open", "Open to side", "Open in editor", "Copy relative path", "Add to chat"]);

    await menu.getByRole("menuitem", { name: "Copy relative path" }).click();
    await vi.waitFor(() => expect(clipboard.writeText).toHaveBeenCalledWith("src/app.ts"));
    await vi.waitFor(() =>
      expect(document.querySelector('[data-slot="toast-title"]')?.textContent).toBe("Path copied"),
    );

    await userEvent.click(appRow, { button: "right" });
    menu = page.getByRole("menu", { name: "File actions for src/app.ts" });
    await menu.getByRole("menuitem", { name: "Add to chat" }).click();
    await sessionTabs().getByRole("tab", { name: /^Chat/ }).click();
    const composer = page.getByRole("textbox", { name: "Message" });
    await expect.element(composer).toBeVisible();
    await expectPromptValue(composer, "[app.ts](src/app.ts) ");

    await filesTab().click();
    await expect.element(tree().getByRole("treeitem", { name: "src" })).toBeVisible();
    const srcRow = tree().getByRole("treeitem", { name: "src" });
    if (srcRow.element().getAttribute("aria-expanded") !== "true") await srcRow.click();
    await expect.element(tree().getByRole("treeitem", { name: "src/util.ts" })).toBeVisible();
    await userEvent.click(tree().getByRole("treeitem", { name: "src/util.ts" }), {
      button: "right",
    });
    await page
      .getByRole("menu", { name: "File actions for src/util.ts" })
      .getByRole("menuitem", { name: "Open to side" })
      .click();
    await expect
      .element(companionTabs().getByRole("tab", { name: "util.ts" }))
      .toHaveAttribute("aria-selected", "true");
    expect(isItalic(companionTabs().getByRole("tab", { name: "util.ts" }).element())).toBe(false);

    await filesTab().click();
    const srcRowForOpen = tree().getByRole("treeitem", { name: "src" });
    await expect.element(srcRowForOpen).toBeVisible();
    if (srcRowForOpen.element().getAttribute("aria-expanded") !== "true")
      await srcRowForOpen.click();
    await expect.element(tree().getByRole("treeitem", { name: "src/app.ts" })).toBeVisible();
    await userEvent.click(tree().getByRole("treeitem", { name: "src/app.ts" }), {
      button: "right",
    });
    await page
      .getByRole("menu", { name: "File actions for src/app.ts" })
      .getByRole("menuitem", { name: "Open" })
      .click();
    await expect
      .element(sessionTabs().getByRole("tab", { name: "app.ts" }))
      .toHaveAttribute("aria-selected", "true");
    expect(isItalic(sessionTabs().getByRole("tab", { name: "app.ts" }).element())).toBe(false);

    await filesTab().click();
    const srcRowForEditor = tree().getByRole("treeitem", { name: "src" });
    await expect.element(srcRowForEditor).toBeVisible();
    if (srcRowForEditor.element().getAttribute("aria-expanded") !== "true")
      await srcRowForEditor.click();
    await expect.element(tree().getByRole("treeitem", { name: "src/app.ts" })).toBeVisible();
    await userEvent.click(tree().getByRole("treeitem", { name: "src/app.ts" }), {
      button: "right",
    });
    await page
      .getByRole("menu", { name: "File actions for src/app.ts" })
      .getByRole("menuitem", { name: "Open in editor" })
      .click();
    const opened = await vi.waitFor(async () => {
      const listed = await seeded.client.connection.api.terminals.list();
      const terminal = listed.find((each) => each.command === "/bin/sh");
      if (terminal === undefined) throw new Error("the editor terminal is not open yet");
      return terminal;
    });
    expect(opened.args).toEqual(["-c", "sleep 60", "_", `${seeded.repo}/src/app.ts`]);
  } finally {
    clipboard.restore();
  }
});

test("a task without a primary chat omits Add to chat from the file menu", async () => {
  const seeded = await seedTask({ "README.md": "# Explorer\n" }, { primary: false });
  await renderApp(seeded.client, [seeded.href]);
  await openFiles();
  await userEvent.click(tree().getByRole("treeitem", { name: "README.md" }), {
    button: "right",
  });
  const menu = page.getByRole("menu", { name: "File actions for README.md" });
  await expect.element(menu).toBeVisible();
  expect(
    menu
      .getByRole("menuitem")
      .elements()
      .map((element) => element.textContent),
  ).toEqual(["Open", "Open in this group", "Open in editor", "Copy relative path"]);
});

test("the inline filter debounces files.search, shows its spinner, opens results, and clears back to the tree", async () => {
  const seeded = await seedTask({
    "README.md": "# Explorer\n",
    "src/app.ts": "export const app = 1;\n",
    "src/util.ts": "export const util = 2;\n",
    "docs/guide.md": "# Guide\n",
  });
  const real = seeded.client.connection.api;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;
  let failNext = false;
  const search = vi.fn<typeof real.files.search>(async (input, options) => {
    if (input.query === "app" && !held) {
      held = true;
      await gate;
    }
    if (failNext) {
      failNext = false;
      throw new Error("Search is temporarily unavailable.");
    }
    return real.files.search(input, options);
  });
  const files = new Proxy(real.files, {
    get(target, property, receiver) {
      return property === "search" ? search : Reflect.get(target, property, receiver);
    },
  });
  replaceFiles(seeded.client, files);

  await renderApp(seeded.client, [seeded.href]);
  await openFiles();
  await expect.element(tree()).toBeVisible();

  await userEvent.fill(searchInput(), "app");
  await expect.element(tree()).not.toBeInTheDocument();
  await expect.element(page.getByRole("status", { name: "Searching files" })).toBeVisible();
  release();
  const results = page.getByRole("list", { name: "Matching files" });
  await expect.element(results).toBeVisible();
  const appResult = results.getByRole("button", { name: "src/app.ts" });
  await expect.element(appResult).toBeVisible();
  expect(search).toHaveBeenCalledWith(
    expect.objectContaining({
      scope: { taskId: seeded.task.id, workspaceRevision: 0 },
      query: "app",
    }),
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );

  // Changing only leading or trailing whitespace keeps the same trimmed query without reloading.
  await userEvent.fill(searchInput(), "app ");
  await expect.element(appResult).toBeVisible();
  await new Promise((resolve) => setTimeout(resolve, 250));
  expect(page.getByRole("status", { name: "Searching files" }).elements()).toHaveLength(0);
  await userEvent.fill(searchInput(), " app");
  await expect.element(appResult).toBeVisible();
  await userEvent.fill(searchInput(), "app");
  await expect.element(appResult).toBeVisible();

  await page.getByRole("button", { name: "Clear search" }).click();
  await expect.element(searchInput()).toHaveValue("");
  await expect.element(tree()).toBeVisible();
  await expect.element(results).not.toBeInTheDocument();

  await userEvent.fill(searchInput(), "zzz");
  await expect.element(page.getByText("No matching files.")).toBeVisible();

  await page.getByRole("button", { name: "Clear search" }).click();
  failNext = true;
  await userEvent.fill(searchInput(), "app");
  const alert = page.getByRole("alert");
  await expect.element(alert).toMatchTextContent("Search is temporarily unavailable.");
  await alert.getByRole("button", { name: "Retry" }).click();
  await expect.element(results.getByRole("button", { name: "src/app.ts" })).toBeVisible();

  await results.getByRole("button", { name: "src/app.ts" }).click();
  await expect.element(sessionTabs().getByRole("tab", { name: "app.ts" })).toBeVisible();
  expect(isItalic(sessionTabs().getByRole("tab", { name: "app.ts" }).element())).toBe(true);
});

test("a server without files.list.v1 shows an unsupported notice without calling files.list", async () => {
  const seeded = await seedTask({ "README.md": "# Explorer\n" }, { primary: false });
  const real = seeded.client.connection.api;
  const list = vi.fn<typeof real.files.list>(real.files.list.bind(real.files));
  const server = new Proxy(real.server, {
    get(target, property, receiver) {
      if (property !== "info") return Reflect.get(target, property, receiver);
      const info = target.info.bind(target);
      return async () => {
        const result = await info();
        return {
          ...result,
          features: result.features.filter((feature) => feature !== "files.list.v1"),
        };
      };
    },
  });
  const files = new Proxy(real.files, {
    get(target, property, receiver) {
      return property === "list" ? list : Reflect.get(target, property, receiver);
    },
  });
  const api = new Proxy(real, {
    get(target, property, receiver) {
      if (property === "server") return server;
      if (property === "files") return files;
      return Reflect.get(target, property, receiver);
    },
  });
  Object.defineProperty(seeded.client.connection, "api", { configurable: true, value: api });

  await renderApp(seeded.client, [seeded.href]);
  await prefixShifted("e");
  await expect.element(filesTab()).toHaveAttribute("aria-selected", "true");
  await expect.element(page.getByText("File explorer unavailable")).toBeVisible();
  expect(list).not.toHaveBeenCalled();
});

test("a failed directory listing stays local with Retry for both the root and an expanded folder", async () => {
  const seeded = await seedTask(
    {
      "README.md": "# Explorer\n",
      "src/app.ts": "export const app = 1;\n",
    },
    { primary: false },
  );
  const real = seeded.client.connection.api;
  let rootAttempts = 0;
  let srcAttempts = 0;
  const list = vi.fn<typeof real.files.list>(async (input, options) => {
    if (input.path === undefined || input.path === "") {
      rootAttempts += 1;
      if (rootAttempts === 1) throw new Error("Listing unavailable");
    }
    if (input.path === "src") {
      srcAttempts += 1;
      if (srcAttempts === 1) throw new Error("Folder unavailable");
    }
    return real.files.list(input, options);
  });
  const files = new Proxy(real.files, {
    get(target, property, receiver) {
      return property === "list" ? list : Reflect.get(target, property, receiver);
    },
  });
  replaceFiles(seeded.client, files);

  await renderApp(seeded.client, [seeded.href]);
  await prefixShifted("e");
  await expect.element(filesTab()).toHaveAttribute("aria-selected", "true");
  const rootAlert = page.getByRole("alert");
  await expect.element(rootAlert).toMatchTextContent("Listing unavailable");
  await rootAlert.getByRole("button", { name: "Retry" }).click();
  await expect.element(tree().getByRole("treeitem", { name: "README.md" })).toBeVisible();

  await tree().getByRole("treeitem", { name: "src" }).click();
  const folderAlert = tree().getByRole("alert");
  await expect.element(folderAlert).toMatchTextContent("Folder unavailable");
  await folderAlert.getByRole("button", { name: "Retry" }).click();
  await expect.element(tree().getByRole("treeitem", { name: "src/app.ts" })).toBeVisible();
});

test("DirectoryTree keyboard navigation expands folders and pins files with Enter", async () => {
  const seeded = await seedTask({
    "README.md": "# Explorer\n",
    "src/app.ts": "export const app = 1;\n",
    "src/util.ts": "export const util = 2;\n",
  });
  await renderApp(seeded.client, [seeded.href]);
  await openFiles();
  const root = tree();
  const srcRow = root.getByRole("treeitem", { name: "src" });
  await expect.element(srcRow).toBeVisible();
  const focusedItem = () => {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || active.getAttribute("role") !== "treeitem") return null;
    return active.getAttribute("aria-label") ?? active.textContent;
  };

  srcRow.element().focus();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(srcRow).toHaveAttribute("aria-expanded", "true");
  await expect.element(root.getByRole("treeitem", { name: "src/app.ts" })).toBeVisible();
  await userEvent.keyboard("{ArrowRight}");
  await expect.poll(focusedItem).toBe("src/app.ts");

  await userEvent.keyboard("{ArrowDown}");
  await expect.poll(focusedItem).toBe("src/util.ts");
  await userEvent.keyboard("{ArrowUp}");
  await expect.poll(focusedItem).toBe("src/app.ts");
  await userEvent.keyboard("{ArrowLeft}");
  await expect.poll(focusedItem).toBe("src");
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(srcRow).toHaveAttribute("aria-expanded", "false");
  await expect.element(root.getByRole("treeitem", { name: "src/app.ts" })).not.toBeInTheDocument();

  await userEvent.keyboard("{ArrowRight}");
  await expect.element(srcRow).toHaveAttribute("aria-expanded", "true");
  await expect.element(root.getByRole("treeitem", { name: "src/util.ts" })).toBeVisible();
  await userEvent.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
  await expect.poll(focusedItem).toBe("README.md");
  await userEvent.keyboard("{Enter}");
  const readmeTab = sessionTabs().getByRole("tab", { name: "README.md" });
  await expect.element(readmeTab).toHaveAttribute("aria-selected", "true");
  expect(isItalic(readmeTab.element())).toBe(false);
});

test("Scheme X clicks move an open file to the alternate group and open the editor with Mod+Click", async () => {
  await writeConfig({ editor: { command: "/bin/sh -c 'sleep 60' _ {file}" } });
  const seeded = await seedTask({
    "src/app.ts": "export const app = 1;\n",
    "src/util.ts": "export const util = 2;\n",
  });
  await renderApp(seeded.client, [seeded.href]);
  await openFiles();
  const root = tree();
  const expandSrc = async () => {
    const src = root.getByRole("treeitem", { name: "src" });
    await expect.element(src).toBeVisible();
    if (src.element().getAttribute("aria-expanded") !== "true") await src.click();
    await expect.element(root.getByRole("treeitem", { name: "src/app.ts" })).toBeVisible();
  };
  await expandSrc();

  // A plain click from the focused companion Files tab opens the preview in main.
  await root.getByRole("treeitem", { name: "src/app.ts" }).click();
  const mainApp = sessionTabs().getByRole("tab", { name: "app.ts" });
  await expect.element(mainApp).toHaveAttribute("aria-selected", "true");
  expect(isItalic(mainApp.element())).toBe(true);

  // Middle-click targets the alternate group and moves the already-open tab there.
  await filesTab().click();
  await expandSrc();
  const appRow = root.getByRole("treeitem", { name: "src/app.ts" }).element();
  appRow.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 1 }));
  appRow.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }));
  await expect
    .element(companionTabs().getByRole("tab", { name: "app.ts" }))
    .toHaveAttribute("aria-selected", "true");
  await expect.element(sessionTabs().getByRole("tab", { name: "app.ts" })).not.toBeInTheDocument();

  // Mod+Shift+Click moves a preview opened in main to the alternate companion group.
  await filesTab().click();
  await expandSrc();
  await root.getByRole("treeitem", { name: "src/util.ts" }).click();
  await expect
    .element(sessionTabs().getByRole("tab", { name: "util.ts" }))
    .toHaveAttribute("aria-selected", "true");
  await filesTab().click();
  await expandSrc();
  root
    .getByRole("treeitem", { name: "src/util.ts" })
    .element()
    .dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true, shiftKey: true }),
    );
  await expect
    .element(companionTabs().getByRole("tab", { name: "util.ts" }))
    .toHaveAttribute("aria-selected", "true");
  await expect.element(sessionTabs().getByRole("tab", { name: "util.ts" })).not.toBeInTheDocument();

  // Mod+Click opens the row in the external editor instead of creating a tab.
  await filesTab().click();
  await expandSrc();
  root
    .getByRole("treeitem", { name: "src/util.ts" })
    .element()
    .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));
  const opened = await vi.waitFor(async () => {
    const listed = await seeded.client.connection.api.terminals.list();
    const terminal = listed.find((each) => each.command === "/bin/sh");
    if (terminal === undefined) throw new Error("the editor terminal is not open yet");
    return terminal;
  });
  expect(opened.args).toEqual(["-c", "sleep 60", "_", `${seeded.repo}/src/util.ts`]);
});

test("a truncated directory listing renders a status row at the end of the listing", async () => {
  const seeded = await seedTask({
    "README.md": "# Explorer\n",
    "src/a.ts": "export const a = 1;\n",
    "src/b.ts": "export const b = 2;\n",
    "src/c.ts": "export const c = 3;\n",
  });
  const real = seeded.client.connection.api;
  const list = vi.fn<typeof real.files.list>(async (input, options) => ({
    ...(await real.files.list(input, options)),
    truncated: true,
  }));
  const files = new Proxy(real.files, {
    get(target, property, receiver) {
      return property === "list" ? list : Reflect.get(target, property, receiver);
    },
  });
  replaceFiles(seeded.client, files);

  await renderApp(seeded.client, [seeded.href]);
  await openFiles();
  const root = tree();
  await expect.element(root.getByRole("treeitem", { name: "src" })).toBeVisible();
  await expect.element(root.getByRole("status")).toHaveTextContent("Showing the first 2 entries.");
  await root.getByRole("treeitem", { name: "src" }).click();
  await expect.element(root.getByRole("treeitem", { name: "src/a.ts" })).toBeVisible();
  await expect
    .poll(() =>
      root
        .getByRole("status")
        .elements()
        .map((element) => element.textContent?.trim()),
    )
    .toEqual(["Showing the first 3 entries.", "Showing the first 2 entries."]);
});
