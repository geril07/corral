import type { CorralClient } from "@corral/client/corral-client";
import type { ReviewCommentRecord } from "@corral/protocol/composer-context";
import type { Task } from "@corral/protocol/rpc";
import { expect, test, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { stubClipboard } from "../../../test/clipboard.ts";
import { writeFilesIn } from "../../../test/files-client.ts";
import { createGitRepo } from "../../../test/git-repo.ts";
import { runGitIn } from "../../../test/git-client.ts";
import { prefixThen, realServerClients } from "../../../test/real-client.ts";
import { renderApp } from "../../../test/render-app.tsx";
import { writeRepoFile } from "../../../test/repo-file-command.ts";
import { ToastProvider, TooltipProvider } from "../../common/ui/index.ts";
import { reviewCommentsStore } from "../chat/index.ts";
import { DiffViewer } from "./diff-viewer.tsx";

const { newClient } = realServerClients();
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

interface Seeded {
  client: CorralClient;
  repo: string;
  projectId: string;
  task: Task;
  href: string;
}

async function seedTask(
  options: {
    files?: Record<string, string>;
    branches?: string[];
    changes?: Record<string, string>;
    title?: string;
    prompt?: string;
    agent?: boolean;
  } = {},
): Promise<Seeded> {
  const client = newClient();
  await expect.poll(() => client.connection.state.getSnapshot().status).toBe("connected");
  const { api } = client.connection;
  const repo = await createGitRepo("repo", options.branches ?? ["feature"], options.files ?? {});
  const project = await api.projects.add({ path: repo });
  const task = await api.tasks.create({
    projectId: project.id,
    title: options.title ?? "Diff review",
    ...(options.prompt === undefined ? {} : { prompt: options.prompt }),
    ...(options.agent === true ? { agent: { kind: "pi" } } : {}),
    workspace: { type: "main-worktree" },
  });
  if (options.changes !== undefined) await writeFilesIn(repo, options.changes);
  return {
    client,
    repo,
    projectId: project.id,
    task,
    href: `/?project=${project.id}&task=${task.id}`,
  };
}

async function openDiff(seeded: Seeded) {
  const screen = await renderApp(seeded.client, [seeded.href]);
  await expect.element(page.getByRole("heading", { name: seeded.task.title })).toBeVisible();
  await prefixThen("g");
  const tab = page.getByRole("tab", { name: "Diff" });
  await expect.element(tab).toBeVisible();
  return screen;
}

function shadowText(): string {
  return [...document.querySelectorAll("diffs-container")]
    .map((host) => host.shadowRoot?.textContent ?? "")
    .join("\n");
}

function shadowDiffType(): string | null {
  const host = document.querySelector("diffs-container");
  return host?.shadowRoot?.querySelector("[data-diff]")?.getAttribute("data-diff-type") ?? null;
}

function shadowOverflow(): string | null {
  const host = document.querySelector("diffs-container");
  return host?.shadowRoot?.querySelector("pre")?.getAttribute("data-overflow") ?? null;
}

test("opens the Diff tab, renders the sticky file header, copies the path, toggles collapse and opens the file from the menu", async () => {
  const seeded = await seedTask({
    files: { "src/app.ts": "export const answer = 42;\n" },
    changes: { "src/app.ts": "export const answer = 43;\n" },
  });
  await openDiff(seeded);

  const tab = page.getByRole("tab", { name: "Diff" });
  await userEvent.hover(tab);
  await expect
    .element(page.getByRole("tooltip").filter({ hasText: "Diff · Branch vs main" }))
    .toBeVisible();
  await userEvent.unhover(tab);

  const pathButton = page.getByRole("button", { name: "src/app.ts" });
  await expect.element(pathButton).toBeVisible();
  await expect.element(page.getByRole("tree", { name: "Files" })).toBeVisible();
  await expect.poll(() => shadowText()).toContain("export const answer = 43;");

  const clipboard = stubClipboard(async () => undefined);
  try {
    await page.getByRole("button", { name: "Copy path" }).click();
    await vi.waitFor(() => expect(clipboard.writeText).toHaveBeenCalledWith("src/app.ts"));
    await expect.element(page.getByRole("button", { name: "Copied" })).toBeVisible();
    expect(document.querySelector('[data-slot="toast"]')).toBeNull();
    await vi.waitFor(
      () => expect(page.getByRole("button", { name: "Copy path" }).elements()).toHaveLength(1),
      { timeout: 2500 },
    );
  } finally {
    clipboard.restore();
  }

  await userEvent.click(pathButton, { button: "right" });
  const menu = page.getByRole("menu", { name: "File actions for src/app.ts" });
  await expect.element(menu).toBeVisible();
  expect(
    menu
      .getByRole("menuitem")
      .elements()
      .map((element) => element.textContent),
  ).toEqual(["Open", "Open in this group", "Open in editor", "Copy relative path"]);
  await userEvent.keyboard("{Escape}");

  await pathButton.click();
  await expect.element(page.getByRole("button", { name: "Expand diff" })).toBeVisible();
  expect(page.getByRole("tab", { name: "app.ts" }).elements()).toHaveLength(0);
  await page.getByRole("button", { name: "Expand diff" }).click();
  await expect.element(page.getByRole("button", { name: "Collapse diff" })).toBeVisible();

  await userEvent.click(pathButton, { button: "right" });
  const openMenu = page.getByRole("menu", { name: "File actions for src/app.ts" });
  await expect.element(openMenu).toBeVisible();
  await openMenu.getByRole("menuitem", { name: "Open" }).click();
  await expect
    .element(page.getByRole("tab", { name: "app.ts" }))
    .toHaveAttribute("aria-selected", "true");
  await expect.poll(() => shadowText()).toContain("export const answer = 43;");
});

test("file tree and diff headers align and centre the chrome actions", async () => {
  const seeded = await seedTask({
    files: { "src/app.ts": "export const answer = 42;\n" },
    changes: { "src/app.ts": "export const answer = 43;\n" },
  });
  await openDiff(seeded);
  await expect.poll(() => shadowText()).toContain("export const answer = 43;");
  const treeHeader = document.querySelector<HTMLElement>("[data-file-tree-header]");
  const diffHeader = document.querySelector<HTMLElement>("[data-diff-file-header]");
  if (treeHeader === null || diffHeader === null) throw new Error("diff headers are missing");
  const treeRect = treeHeader.getBoundingClientRect();
  const headerRect = diffHeader.getBoundingClientRect();
  expect(Math.abs(treeRect.height - headerRect.height)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(treeRect.bottom - headerRect.bottom)).toBeLessThan(1);
  const actions = [...diffHeader.querySelectorAll<HTMLElement>("button.visual-icon-button")];
  expect(actions.length).toBeGreaterThanOrEqual(2);
  for (const action of actions) {
    const rect = action.getBoundingClientRect();
    const topGap = rect.top - headerRect.top;
    const bottomGap = headerRect.bottom - rect.bottom;
    expect(Math.abs(topGap - bottomGap)).toBeLessThanOrEqual(1);
    expect(topGap).toBeGreaterThanOrEqual(3);
    expect(bottomGap).toBeGreaterThanOrEqual(3);
  }
});

test("theme changes resolve both diff worker themes without worker errors", async () => {
  const wasDark = document.documentElement.classList.contains("dark");
  const errors: string[] = [];
  const errorSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
    errors.push(args.map((arg) => String(arg)).join(" "));
  });
  document.documentElement.classList.remove("dark");
  try {
    const seeded = await seedTask({
      files: { "src/theme.ts": "export const theme = 'light';\n" },
      changes: { "src/theme.ts": "export const theme = 'dark';\n" },
    });
    await openDiff(seeded);
    await expect.poll(() => shadowText()).toContain("export const theme = 'dark';");
    await expect
      .poll(() => document.querySelector("diffs-container")?.shadowRoot?.innerHTML ?? "")
      .toContain("color-scheme: light");

    document.documentElement.classList.add("dark");
    await expect
      .poll(() => document.querySelector("diffs-container")?.shadowRoot?.innerHTML ?? "")
      .toContain("color-scheme: dark");

    document.documentElement.classList.remove("dark");
    await expect
      .poll(() => document.querySelector("diffs-container")?.shadowRoot?.innerHTML ?? "")
      .toContain("color-scheme: light");
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(errors.filter((text) => /has not been resolved|Worker error/.test(text))).toEqual([]);
  } finally {
    errorSpy.mockRestore();
    document.documentElement.classList.toggle("dark", wasDark);
  }
});

test("comparison modes switch with refs combobox search and empty state", async () => {
  const seeded = await seedTask({
    files: { "src/app.ts": "export const answer = 42;\n" },
    branches: ["feature"],
  });
  await runGitIn(seeded.repo, ["checkout", "feature"]);
  await writeFilesIn(seeded.repo, { "src/feature.ts": "export const feature = 1;\n" });
  await runGitIn(seeded.repo, ["add", "src/feature.ts"]);
  await runGitIn(seeded.repo, ["commit", "-m", "feature work"]);
  await runGitIn(seeded.repo, ["checkout", "main"]);
  await writeFilesIn(seeded.repo, { "src/app.ts": "export const answer = 43;\n" });
  await openDiff(seeded);

  await expect.element(page.getByRole("button", { name: "Branch" })).toBeVisible();
  await expect.element(page.getByRole("combobox", { name: "Base ref main" })).toBeVisible();

  await page.getByRole("button", { name: "Branch" }).click();
  await page.getByRole("menuitemradio", { name: "Uncommitted" }).click();
  await expect.poll(() => page.getByRole("menuitemradio").elements().length).toBe(0);
  await expect.element(page.getByRole("button", { name: "Uncommitted" })).toBeVisible();
  await expect.poll(() => shadowText()).toContain("export const answer = 43;");

  await page.getByRole("button", { name: "Uncommitted" }).click();
  await expect.element(page.getByRole("menuitemradio", { name: "Compare branches" })).toBeVisible();
  await page.getByRole("menuitemradio", { name: "Compare branches" }).click();
  await expect.poll(() => page.getByRole("menuitemradio").elements().length).toBe(0);
  await expect.element(page.getByRole("combobox", { name: "Base ref main" })).toBeVisible();
  await expect.element(page.getByRole("combobox", { name: "Head ref main" })).toBeVisible();

  await page.getByRole("combobox", { name: "Head ref main" }).click();
  const search = page.getByPlaceholder("Search refs…");
  await expect.element(search).toBeVisible();
  await userEvent.fill(search, "nope");
  await expect.element(page.getByText("No matching refs.", { exact: true })).toBeVisible();
  await userEvent.fill(search, "feature");
  const option = page.getByRole("option", { name: "feature" });
  await expect.element(option).toBeVisible();
  await option.click();

  await expect.poll(() => shadowText()).toContain("export const feature = 1;");
  await expect.element(page.getByRole("button", { name: "src/feature.ts" })).toBeVisible();
});

test("toolbar controls persist layout, wrap and tree settings and refresh in place", async () => {
  const seeded = await seedTask({
    files: { "src/app.ts": "export const answer = 42;\n" },
    changes: { "src/app.ts": "export const answer = 43;\n" },
  });
  await openDiff(seeded);
  await expect.poll(() => shadowText()).toContain("export const answer = 43;");
  expect(shadowDiffType()).toBe("single");

  const split = page.getByRole("radio", { name: "Split diff view" });
  await split.click();
  await expect.element(split).toHaveAttribute("aria-checked", "true");
  expect(window.localStorage.getItem("corral.diff-layout")).toBe("split");
  await expect.poll(shadowDiffType).toBe("split");

  const wrap = page.getByRole("button", { name: "Enable line wrapping" });
  await wrap.click();
  await expect
    .element(page.getByRole("button", { name: "Disable line wrapping" }))
    .toHaveAttribute("aria-pressed", "true");
  expect(window.localStorage.getItem("corral.diff-line-wrap")).toBe("true");
  await expect.poll(shadowOverflow).toBe("wrap");

  await page.getByRole("button", { name: "Hide file tree" }).click();
  await expect.element(page.getByRole("tree", { name: "Files" })).not.toBeInTheDocument();
  expect(window.localStorage.getItem("corral.diff-file-tree")).toBe("false");
  await page.getByRole("button", { name: "Show file tree" }).click();
  await expect.element(page.getByRole("tree", { name: "Files" })).toBeVisible();

  await page.getByRole("button", { name: "Collapse all files" }).click();
  await expect.element(page.getByRole("button", { name: "Expand diff" })).toBeVisible();
  await page.getByRole("button", { name: "Expand all files" }).click();
  await expect.element(page.getByRole("button", { name: "Collapse diff" })).toBeVisible();

  const original = seeded.client.changes.files.bind(seeded.client.changes);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;
  const spy = vi
    .spyOn(seeded.client.changes, "files")
    .mockImplementation(async (taskId, compare) => {
      if (!held) {
        held = true;
        await gate;
      }
      return original(taskId, compare);
    });
  try {
    await page.getByRole("button", { name: "Refresh diff" }).click();
    await expect.element(page.getByRole("button", { name: "Refreshing diff…" })).toBeVisible();
    await expect.poll(() => shadowText()).toContain("export const answer = 43;");
    release();
    await expect.element(page.getByRole("button", { name: "Refresh diff" })).toBeVisible();
  } finally {
    spy.mockRestore();
  }
});

test("the file tree collapses folders and reveals a collapsed file", async () => {
  const seeded = await seedTask({
    files: { "src/a.ts": "export const a = 1;\n", "src/b.ts": "export const b = 2;\n" },
    changes: {
      "src/a.ts": "export const a = 10;\n",
      "src/b.ts": "export const b = 20;\n",
    },
  });
  await openDiff(seeded);
  await expect.poll(() => shadowText()).toContain("export const a = 10;");

  await page.getByRole("button", { name: "Collapse all folders" }).click();
  await expect.element(page.getByRole("treeitem", { name: "src/a.ts" })).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Expand all folders" })).toBeVisible();
  await page.getByRole("button", { name: "Expand all folders" }).click();
  await expect.element(page.getByRole("treeitem", { name: "src/a.ts" })).toBeVisible();

  await page.getByRole("button", { name: "Collapse all files" }).click();
  await expect.element(page.getByRole("button", { name: "Expand all files" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Expand diff" }).first()).toBeVisible();
  await page.getByRole("treeitem", { name: "src/b.ts" }).click();
  await expect.element(page.getByRole("button", { name: "Collapse diff" })).toBeVisible();
  await expect.poll(() => shadowText()).toContain("export const b = 20;");
});

test("initial loading shows the compact diff skeleton until the file list arrives", async () => {
  const seeded = await seedTask({
    files: { "src/app.ts": "export const answer = 42;\n" },
    changes: { "src/app.ts": "export const answer = 43;\n" },
  });
  const original = seeded.client.changes.files.bind(seeded.client.changes);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;
  const spy = vi
    .spyOn(seeded.client.changes, "files")
    .mockImplementation(async (taskId, compare) => {
      if (!held) {
        held = true;
        await gate;
      }
      return original(taskId, compare);
    });
  try {
    await renderApp(seeded.client, [seeded.href]);
    await expect.element(page.getByRole("heading", { name: seeded.task.title })).toBeVisible();
    await prefixThen("g");
    await expect.element(page.getByRole("tab", { name: "Diff" })).toBeVisible();
    await expect.element(page.getByRole("status", { name: "Loading diff" })).toBeVisible();
    release();
    await expect.element(page.getByRole("button", { name: "src/app.ts" })).toBeVisible();
    await expect
      .element(page.getByRole("status", { name: "Loading diff" }))
      .not.toBeInTheDocument();
  } finally {
    spy.mockRestore();
  }
});

test("clean and scratch tasks show their own empty states and disabled actions", async () => {
  const clean = await seedTask({ files: { "src/app.ts": "export const answer = 42;\n" } });
  await openDiff(clean);
  await expect.element(page.getByText("No changes.", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Branch" }).click();
  await page.getByRole("menuitemradio", { name: "Uncommitted" }).click();
  await expect
    .element(page.getByText("No changes in this comparison.", { exact: true }))
    .toBeVisible();
});

test("a scratch task says navigation is unavailable and disables toolbar actions", async () => {
  const client = newClient();
  await expect.poll(() => client.connection.state.getSnapshot().status).toBe("connected");
  const task = await client.connection.api.tasks.create({
    projectId: null,
    title: "Scratch diff",
    workspace: { type: "scratch" },
  });
  const screen = await renderApp(client, [`/?task=${task.id}`]);
  await expect.element(page.getByRole("heading", { name: "Scratch diff" })).toBeVisible();
  await prefixThen("g");
  await expect.element(page.getByRole("tab", { name: "Diff" })).toBeVisible();
  await expect
    .element(page.getByText("Diffs are unavailable for a scratch task.", { exact: true }))
    .toBeVisible();
  expect(page.getByRole("button", { name: "Refresh diff" }).element()).toBeDisabled();
  await screen.unmount();
});

test("a global diff list error shows a local strip and recovers through Retry", async () => {
  const seeded = await seedTask({
    files: { "src/app.ts": "export const answer = 42;\n" },
    changes: { "src/app.ts": "export const answer = 43;\n" },
  });
  const originalFiles = seeded.client.changes.files.bind(seeded.client.changes);
  let failFile = true;
  const filesSpy = vi
    .spyOn(seeded.client.changes, "files")
    .mockImplementation(async (taskId, compare) => {
      if (failFile && compare !== undefined) {
        failFile = false;
        throw new Error("Diff list failed");
      }
      return originalFiles(taskId, compare);
    });
  try {
    await openDiff(seeded);
    const alert = page.getByRole("alert");
    await expect.element(alert).toMatchTextContent("Diff list failed");
    await alert.getByRole("button", { name: "Retry" }).click();
    await expect.element(page.getByRole("button", { name: "src/app.ts" })).toBeVisible();
    await expect.poll(() => shadowText()).toContain("export const answer = 43;");
  } finally {
    filesSpy.mockRestore();
  }
});

test("a per-file diff error shows retry controls and recovers", async () => {
  const seeded = await seedTask({
    files: { "src/app.ts": "export const answer = 42;\n" },
    changes: { "src/app.ts": "export const answer = 43;\n" },
  });
  const originalDiff = seeded.client.changes.diff.bind(seeded.client.changes);
  let failDiff = true;
  const diffSpy = vi.spyOn(seeded.client.changes, "diff").mockImplementation(async (...args) => {
    if (failDiff) {
      failDiff = false;
      throw new Error("File diff failed");
    }
    return originalDiff(...args);
  });
  try {
    await openDiff(seeded);
    await expect.element(page.getByRole("button", { name: "src/app.ts" })).toBeVisible();
    await expect.element(page.getByRole("alert")).toMatchTextContent("File diff failed");
    await expect
      .element(page.getByRole("button", { name: "Retry loading diff" }))
      .not.toBeInTheDocument();
    await page.getByRole("alert").getByRole("button", { name: "Retry" }).click();
    await expect.poll(() => shadowText()).toContain("export const answer = 43;");
    await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
  } finally {
    diffSpy.mockRestore();
  }
});

test("truncated file lists, raw patches and truncated diff headers render their notices", async () => {
  const seeded = await seedTask({
    files: { "src/app.ts": "export const answer = 42;\n" },
    changes: { "src/app.ts": "export const answer = 43;\n" },
  });
  const originalFiles = seeded.client.changes.files.bind(seeded.client.changes);
  const filesSpy = vi
    .spyOn(seeded.client.changes, "files")
    .mockImplementation(async (taskId, compare) => {
      const snapshot = await originalFiles(taskId, compare);
      return { ...snapshot, truncated: true };
    });
  const originalDiff = seeded.client.changes.diff.bind(seeded.client.changes);
  const diffSpy = vi
    .spyOn(seeded.client.changes, "diff")
    .mockImplementation(async (taskId, path, compare, revision) => {
      const diff = await originalDiff(taskId, path, compare, revision);
      return { ...diff, text: "not a patch\nstill raw\n", truncated: true };
    });
  try {
    await openDiff(seeded);
    await expect
      .element(page.getByText("Showing the first 500 changed files.", { exact: true }))
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: "src/app.ts" })).toBeVisible();
    await expect.element(page.getByText("Showing raw patch.", { exact: true })).toBeVisible();
    await expect.element(page.getByText(/still raw/)).toBeVisible();
    await expect
      .element(page.getByRole("img", { name: "Diff truncated. Totals include all changes." }))
      .toBeVisible();
  } finally {
    filesSpy.mockRestore();
    diffSpy.mockRestore();
  }
});

test("binary and changed image files render their rows and previews", async () => {
  const seeded = await seedTask({ files: { "README.md": "hello\n" } });
  await writeRepoFile(seeded.repo, "blob.bin", { base64: "AAEC/w==" });
  await writeRepoFile(seeded.repo, "shot.png", { base64: PNG_BASE64 });
  await openDiff(seeded);

  await expect.element(page.getByRole("button", { name: "blob.bin" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "shot.png" })).toBeVisible();
  await expect.element(page.getByText("Binary file").first()).toBeVisible();
  await expect.element(page.getByText("4 B", { exact: true })).toBeVisible();
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
});

test("Open diff from a chat file link opens the Diff tab at that file", async () => {
  const seeded = await seedTask({
    files: { "src/app.ts": "export const answer = 42;\n" },
    changes: { "src/app.ts": "export const answer = 43;\n" },
    prompt: "Please review [app.ts](src/app.ts).",
    agent: true,
    title: "Link diff",
  });
  await expect
    .poll(() => seeded.client.changes.getSnapshot().byTask.get(seeded.task.id)?.files.length ?? 0)
    .toBe(1);
  await renderApp(seeded.client, [seeded.href]);
  await expect.element(page.getByRole("heading", { name: "Link diff" })).toBeVisible();
  const chip = page.getByRole("button", { name: /app\.ts/ });
  await expect.element(chip.first()).toBeVisible();
  await userEvent.click(chip.first(), { button: "right" });
  const menu = page.getByRole("menu", { name: /File actions for src\/app\.ts/ });
  await expect.element(menu).toBeVisible();
  await menu.getByRole("menuitem", { name: "Open diff" }).click();
  await expect
    .element(page.getByRole("tab", { name: "Diff" }))
    .toHaveAttribute("aria-selected", "true");
  await expect.element(page.getByRole("button", { name: "src/app.ts" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Collapse diff" })).toBeVisible();
  await expect.poll(() => shadowText()).toContain("export const answer = 43;");
});

test("an older server without compare features falls back to the default comparison", async () => {
  const seeded = await seedTask({
    files: { "src/app.ts": "export const answer = 42;\n" },
    changes: { "src/app.ts": "export const answer = 43;\n" },
  });
  const real = seeded.client.connection.api;
  const server = new Proxy(real.server, {
    get(target, property, receiver) {
      if (property !== "info") return Reflect.get(target, property, receiver);
      const info = target.info.bind(target);
      return async () => {
        const result = await info();
        return {
          ...result,
          features: result.features.filter(
            (feature) => feature !== "changes.compare.v1" && feature !== "changes.refs.v1",
          ),
        };
      };
    },
  });
  Object.defineProperty(seeded.client.connection, "api", {
    configurable: true,
    value: new Proxy(real, {
      get(target, property, receiver) {
        if (property === "server") return server;
        return Reflect.get(target, property, receiver);
      },
    }),
  });
  const refsSpy = vi.spyOn(seeded.client.changes, "refs");
  try {
    await openDiff(seeded);
    await expect.element(page.getByRole("button", { name: "src/app.ts" })).toBeVisible();
    await expect.poll(() => shadowText()).toContain("export const answer = 43;");
    expect(page.getByRole("combobox").elements()).toHaveLength(0);
    expect(page.getByRole("button", { name: "Branch" }).element()).toBeDisabled();
    expect(refsSpy).not.toHaveBeenCalled();
  } finally {
    refsSpy.mockRestore();
  }
});

test("the toolbar shows the review feedback cluster when pending review comments exist", async () => {
  const seeded = await seedTask({
    files: { "src/app.ts": "export const answer = 42;\n" },
    changes: { "src/app.ts": "export const answer = 43;\n" },
  });
  const task = await seeded.client.connection.api.tasks.create({
    projectId: seeded.projectId,
    title: "Feedback diff",
    prompt: "[app.ts](src/app.ts)",
    agent: { kind: "pi" },
    workspace: { type: "main-worktree" },
  });
  const feedbackSessionId = await vi.waitFor(() => {
    const found = seeded.client.sessions
      .getSnapshot()
      .sessions.find((session) => session.taskId === task.id);
    if (found === undefined) throw new Error("no primary session yet");
    return found.id;
  });
  await writeFilesIn(seeded.repo, { "src/app.ts": "export const answer = 43;\n" });
  const record: ReviewCommentRecord = {
    id: "rc_diff_1",
    path: "src/app.ts",
    source: "file",
    scope: "selection",
    section: "File excerpt",
    comment: "",
    excerpt: "export const answer = 43;",
    fenceLanguage: "ts",
    startLine: 1,
    endLine: 1,
  };
  reviewCommentsStore.add(feedbackSessionId, record);
  try {
    const screen = await renderApp(seeded.client, [
      `/?project=${seeded.projectId}&task=${task.id}`,
    ]);
    await expect.element(page.getByRole("heading", { name: "Feedback diff" })).toBeVisible();
    await prefixThen("g");
    await expect.element(page.getByRole("tab", { name: "Diff" })).toBeVisible();
    const feedback = page.getByRole("group", { name: "Review feedback" });
    await expect.element(feedback).toBeVisible();
    await expect
      .element(feedback.getByRole("button", { name: "Copy review comments" }))
      .toBeVisible();
    await expect.element(feedback.getByRole("button", { name: "Go to chat" })).toBeVisible();
    await expect.element(feedback.getByRole("button", { name: "Send feedback" })).toBeVisible();
    const clipboard = stubClipboard(async () => undefined);
    try {
      await feedback.getByRole("button", { name: "Copy review comments" }).click();
      await vi.waitFor(() =>
        expect(clipboard.writeText).toHaveBeenCalledWith(expect.stringContaining("## src/app.ts")),
      );
      await expect
        .poll(() => document.querySelector('[data-slot="toast"]')?.textContent ?? "")
        .toContain("Copied review comments");
    } finally {
      clipboard.restore();
    }
    await feedback.getByRole("button", { name: "Go to chat" }).click();
    await expect
      .element(page.getByRole("tab", { name: /Chat/ }))
      .toHaveAttribute("aria-selected", "true");
    await screen.unmount();
  } finally {
    reviewCommentsStore.resetMemory();
  }
});

test("a reveal expands and fetches an auto-collapsed file once the list arrives", async () => {
  const files: Record<string, string> = {};
  const changes: Record<string, string> = {};
  for (let index = 0; index < 12; index += 1) {
    const id = String(index).padStart(2, "0");
    const path = `src/file-${id}.ts`;
    files[path] = `export const file${index} = ${index};\n`;
    changes[path] = `export const file${index} = ${index + 100};\n`;
  }
  const seeded = await seedTask({ files, changes });
  const originalFiles = seeded.client.changes.files.bind(seeded.client.changes);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;
  const filesSpy = vi
    .spyOn(seeded.client.changes, "files")
    .mockImplementation(async (taskId, compare) => {
      if (!held) {
        held = true;
        await gate;
      }
      return originalFiles(taskId, compare);
    });
  const onRevealShown = vi.fn<(revealId: number | string) => void>();
  const screen = await render(
    <ToastProvider>
      <TooltipProvider>
        <div className="relative h-screen w-full">
          <DiffViewer
            client={seeded.client}
            task={seeded.task}
            openLocation="beside"
            onOpenFile={() => undefined}
            onOpenEditor={() => undefined}
            reveal={{ path: "src/file-11.ts", revealId: 17 }}
            onRevealShown={onRevealShown}
          />
        </div>
      </TooltipProvider>
    </ToastProvider>,
  );
  try {
    await expect.poll(() => filesSpy.mock.calls.length).toBeGreaterThan(0);
    expect(onRevealShown).not.toHaveBeenCalled();
    release();
    await expect.poll(() => onRevealShown.mock.calls.length).toBe(1);
    expect(onRevealShown).toHaveBeenCalledWith(17);
    await expect.element(page.getByRole("button", { name: "src/file-11.ts" })).toBeVisible();
    await expect.poll(() => shadowText()).toContain("export const file11 = 111;");
    expect(page.getByRole("button", { name: "Collapse diff" }).elements()).toHaveLength(1);
    expect(page.getByRole("button", { name: "Expand diff" }).elements().length).toBeGreaterThan(0);
  } finally {
    release();
    filesSpy.mockRestore();
    await screen.unmount();
  }
});

test("a newer snapshot workspaceRevision does not restart the file list fetch", async () => {
  const seeded = await seedTask({
    files: { "src/app.ts": "export const answer = 42;\n" },
    changes: { "src/app.ts": "export const answer = 43;\n" },
  });
  const originalFiles = seeded.client.changes.files.bind(seeded.client.changes);
  const originalDiff = seeded.client.changes.diff.bind(seeded.client.changes);
  let filesCalls = 0;
  const filesSpy = vi
    .spyOn(seeded.client.changes, "files")
    .mockImplementation(async (taskId, compare) => {
      filesCalls += 1;
      const snapshot = await originalFiles(taskId, compare);
      return { ...snapshot, workspaceRevision: seeded.task.workspaceRevision + 1 };
    });
  const revisions: number[] = [];
  const diffSpy = vi
    .spyOn(seeded.client.changes, "diff")
    .mockImplementation(async (taskId, path, compare, revision) => {
      if (revision !== undefined) revisions.push(revision);
      return originalDiff(taskId, path, compare, seeded.task.workspaceRevision);
    });
  try {
    await openDiff(seeded);
    await expect.element(page.getByRole("button", { name: "src/app.ts" })).toBeVisible();
    await expect.poll(() => shadowText()).toContain("export const answer = 43;");
    await expect.poll(() => revisions.length).toBeGreaterThan(0);
    expect(revisions.every((revision) => revision === seeded.task.workspaceRevision + 1)).toBe(
      true,
    );
    const settled = filesCalls;
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
    expect(filesCalls).toBe(settled);
    expect(settled).toBeLessThanOrEqual(2);
  } finally {
    diffSpy.mockRestore();
    filesSpy.mockRestore();
  }
});

test("Compare branches with no refs shows an empty state instead of the working-tree diff", async () => {
  const seeded = await seedTask({
    files: { "src/app.ts": "export const answer = 42;\n" },
    changes: { "src/app.ts": "export const answer = 43;\n" },
  });
  const refsSpy = vi.spyOn(seeded.client.changes, "refs").mockResolvedValue({
    currentBranch: null,
    defaultBase: null,
    local: [],
    remote: [],
  });
  try {
    await openDiff(seeded);
    await expect.element(page.getByRole("button", { name: "src/app.ts" })).toBeVisible();
    await expect.poll(() => shadowText()).toContain("export const answer = 43;");
    await page.getByRole("button", { name: "Branch" }).click();
    await page.getByRole("menuitemradio", { name: "Compare branches" }).click();
    await expect.element(page.getByText("No refs are available.", { exact: true })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "src/app.ts" })).not.toBeInTheDocument();
    expect(shadowText()).not.toContain("export const answer = 43;");
  } finally {
    refsSpy.mockRestore();
  }
});

test("expanding 35 small files at once does not thrash the parsed patch cache", async () => {
  const files: Record<string, string> = {};
  const changes: Record<string, string> = {};
  for (let index = 0; index < 35; index += 1) {
    const id = String(index).padStart(2, "0");
    const path = `src/file-${id}.ts`;
    files[path] = `export const file${index} = ${index};\n`;
    changes[path] = `export const file${index} = ${index + 100};\n`;
  }
  const seeded = await seedTask({ files, changes });
  const diffCalls = new Map<string, number>();
  const originalDiff = seeded.client.changes.diff.bind(seeded.client.changes);
  const diffSpy = vi.spyOn(seeded.client.changes, "diff").mockImplementation(async (...args) => {
    const path = args[1];
    diffCalls.set(path, (diffCalls.get(path) ?? 0) + 1);
    return originalDiff(...args);
  });
  const originalViewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1024, 4000);
  const screen = await render(
    <ToastProvider>
      <TooltipProvider>
        <div className="relative h-screen w-full">
          <DiffViewer
            client={seeded.client}
            task={seeded.task}
            openLocation="beside"
            onOpenFile={() => undefined}
            onOpenEditor={() => undefined}
          />
        </div>
      </TooltipProvider>
    </ToastProvider>,
  );
  try {
    await expect.element(page.getByRole("button", { name: "Expand all files" })).toBeVisible();
    expect(diffSpy).not.toHaveBeenCalled();
    await page.getByRole("button", { name: "Expand all files" }).click();
    await expect
      .poll(() => shadowText(), { timeout: 20_000 })
      .toContain("export const file34 = 134;");
    await expect.poll(() => diffCalls.size, { timeout: 20_000 }).toBe(35);
    // Leave time for any eviction-driven re-request loop to surface after settling.
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    const counts = [...diffCalls.values()];
    expect(diffCalls.size).toBe(35);
    expect(counts.every((count) => count === 1)).toBe(true);
  } finally {
    diffSpy.mockRestore();
    await screen.unmount();
    await page.viewport(originalViewport.width, originalViewport.height);
  }
});

test("empty sticky header background toggles collapse and portaled RowMenu actions do not", async () => {
  const seeded = await seedTask({
    files: { "src/app.ts": "export const answer = 42;\n" },
    changes: { "src/app.ts": "export const answer = 43;\n" },
  });
  await openDiff(seeded);
  await expect.poll(() => shadowText()).toContain("export const answer = 43;");
  await expect.element(page.getByRole("button", { name: "Collapse diff" })).toBeVisible();
  const pathButton = page.getByRole("button", { name: "src/app.ts" }).element();
  const header = pathButton.closest("[data-diff-file-header]");
  if (header === null) throw new Error("sticky file header is missing");
  const pathRect = pathButton.getBoundingClientRect();
  const headerRect = header.getBoundingClientRect();
  const point = { x: pathRect.right + 24, y: headerRect.top + headerRect.height / 2 };
  const target = document.elementFromPoint(point.x, point.y);
  if (!(target instanceof Node) || !header.contains(target)) {
    throw new Error("the empty header point missed the header");
  }
  const clickBackground = async () => {
    await cdp().send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      ...point,
      button: "left",
      clickCount: 1,
    });
    await cdp().send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      ...point,
      button: "left",
      clickCount: 1,
    });
  };
  await clickBackground();
  await expect.element(page.getByRole("button", { name: "Expand diff" })).toBeVisible();
  expect(page.getByRole("tab", { name: "app.ts" }).elements()).toHaveLength(0);
  await clickBackground();
  await expect.element(page.getByRole("button", { name: "Collapse diff" })).toBeVisible();

  const clipboard = stubClipboard(async () => undefined);
  try {
    await userEvent.click(pathButton, { button: "right" });
    const menu = page.getByRole("menu", { name: "File actions for src/app.ts" });
    await expect.element(menu).toBeVisible();
    await menu.getByRole("menuitem", { name: "Copy relative path" }).click();
    await vi.waitFor(() => expect(clipboard.writeText).toHaveBeenCalledWith("src/app.ts"));
    await expect.element(page.getByRole("button", { name: "Collapse diff" })).toBeVisible();
    expect(page.getByRole("button", { name: "Expand diff" }).elements()).toHaveLength(0);
  } finally {
    clipboard.restore();
  }
});
