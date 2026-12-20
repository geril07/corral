import type { CorralClient } from "@corral/client/corral-client";
import type { Task } from "@corral/protocol/rpc";
import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { stubClipboard } from "../../../test/clipboard.ts";
import { writeConfig } from "../../../test/config-command.ts";
import { writeFilesIn } from "../../../test/files-client.ts";
import { createGitRepo } from "../../../test/git-repo.ts";
import { realServerClients } from "../../../test/real-client.ts";
import { writeRepoFile } from "../../../test/repo-file-command.ts";
import { renderApp } from "../../../test/render-app.tsx";
import { fileTabId } from "../shell/task-tabs.ts";
import { formatBytes } from "./file-viewer.tsx";

const { newClient } = realServerClients();
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

interface Seeded {
  client: CorralClient;
  repo: string;
  projectId: string;
  task: Task;
}

async function seedTask(files: Record<string, string> = {}, title = "Files"): Promise<Seeded> {
  const client = newClient();
  await expect.poll(() => client.connection.state.getSnapshot().status).toBe("connected");
  const repo = await createGitRepo("repo", [], files);
  const project = await client.connection.api.projects.add({ path: repo });
  const task = await client.connection.api.tasks.create({
    projectId: project.id,
    title,
    workspace: { type: "main-worktree" },
  });
  return { client, repo, projectId: project.id, task };
}

function seedFileTabs(
  taskId: string,
  tabs: readonly { path: string; sessionId?: string; group?: "main" | "companion" }[],
  options: { focused?: "main" | "companion"; expanded?: "main" | "companion" | null } = {},
) {
  let mainOrder = 0;
  let companionOrder = 0;
  const main: object[] = [];
  const companion: object[] = [];
  let mainFirst: string | undefined;
  let companionFirst: string | undefined;
  for (const tab of tabs) {
    const group = tab.group ?? "main";
    const id = fileTabId(tab.path, tab.sessionId);
    if (group === "main") {
      mainFirst ??= id;
      main.push({
        kind: "file",
        path: tab.path,
        ...(tab.sessionId === undefined ? {} : { sessionId: tab.sessionId }),
        group,
        order: mainOrder++,
      });
    } else {
      companionFirst ??= id;
      companion.push({
        kind: "file",
        path: tab.path,
        ...(tab.sessionId === undefined ? {} : { sessionId: tab.sessionId }),
        group,
        order: companionOrder++,
      });
    }
  }
  window.localStorage.setItem(
    `corral.task-tabs.${taskId}`,
    JSON.stringify({
      version: 2,
      tabs: [...main, ...companion],
      active: {
        ...(mainFirst === undefined ? {} : { main: mainFirst }),
        ...(companionFirst === undefined ? {} : { companion: companionFirst }),
      },
      focused: options.focused ?? "main",
      expanded: options.expanded ?? null,
      companionWidth: 600,
    }),
  );
}

async function openTabs(
  seeded: Seeded,
  tabs: readonly { path: string; sessionId?: string; group?: "main" | "companion" }[],
  options: { focused?: "main" | "companion"; expanded?: "main" | "companion" | null } = {},
) {
  seedFileTabs(seeded.task.id, tabs, options);
  return renderApp(seeded.client, [`/?project=${seeded.projectId}&task=${seeded.task.id}`]);
}

function viewer(path: string) {
  return page.getByRole("tabpanel").filter({ hasText: path });
}

function rowsForLine(line: number): HTMLElement[] {
  return [...document.querySelectorAll("diffs-container")].flatMap((host) => {
    const row = host.shadowRoot?.querySelector<HTMLElement>(`[data-line="${line}"]`);
    return row === null || row === undefined ? [] : [row];
  });
}

function fileOverflows(): (string | null)[] {
  return [...document.querySelectorAll("diffs-container")].map(
    (host) => host.shadowRoot?.querySelector("pre")?.getAttribute("data-overflow") ?? null,
  );
}

function holdFirstResolve(client: CorralClient) {
  const real = client.connection.api;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;
  const files = new Proxy(real.files, {
    get(target, property, receiver) {
      if (property !== "resolve") return Reflect.get(target, property, receiver);
      const resolve = target.resolve.bind(target);
      return async (input: Parameters<typeof resolve>[0]) => {
        if (!held) {
          held = true;
          await gate;
        }
        return resolve(input);
      };
    },
  });
  Object.defineProperty(client.connection, "api", {
    configurable: true,
    value: new Proxy(real, {
      get(target, property, receiver) {
        return property === "files" ? files : Reflect.get(target, property, receiver);
      },
    }),
  });
  return { release };
}

test("source shows the header path, copied state, wrap toggle, refresh and the editor", async () => {
  const lines = Array.from({ length: 30 }, (_, index) => `line-${index + 1}`).join("\n") + "\n";
  const seeded = await seedTask({ "src/app.ts": lines });
  await writeConfig({ editor: { command: "/bin/sh -c 'sleep 60' _ {file}" } });
  await openTabs(seeded, [{ path: "src/app.ts" }]);

  const source = viewer("src/app.ts");
  await expect.element(source.getByText("src/app.ts", { exact: true })).toBeVisible();
  await expect
    .poll(() => rowsForLine(1).some((row) => row.textContent?.includes("line-1")))
    .toBe(true);
  expect(fileOverflows()).toEqual(["scroll"]);

  const clipboard = stubClipboard(async () => undefined);
  try {
    await source.getByRole("button", { name: "Copy path" }).click();
    await vi.waitFor(() => expect(clipboard.writeText).toHaveBeenCalledWith("src/app.ts"));
    await expect.element(source.getByRole("button", { name: "Copied" })).toBeVisible();
    expect(document.querySelector('[data-slot="toast"]')).toBeNull();
    await vi.waitFor(
      () => expect(source.getByRole("button", { name: "Copy path" }).elements()).toHaveLength(1),
      { timeout: 2500 },
    );
  } finally {
    clipboard.restore();
  }

  const wrap = source.getByRole("button", { name: "Enable word wrap" });
  await expect.element(wrap).toHaveAttribute("aria-pressed", "false");
  await wrap.click();
  await expect
    .element(source.getByRole("button", { name: "Disable word wrap" }))
    .toHaveAttribute("aria-pressed", "true");
  expect(fileOverflows()).toEqual(["wrap"]);

  await source.getByRole("button", { name: "Refresh file" }).click();
  await expect
    .poll(() => rowsForLine(1).some((row) => row.textContent?.includes("line-1")))
    .toBe(true);

  await source.getByRole("button", { name: "Open in editor" }).click();
  const terminal = await vi.waitFor(async () => {
    const listed = await seeded.client.connection.api.terminals.list();
    const found = listed.find((each) => each.command === "/bin/sh");
    if (found === undefined) throw new Error("the editor terminal has not opened");
    return found;
  });
  expect(terminal.args).toEqual(["-c", "sleep 60", "_", `${seeded.repo}/src/app.ts`]);
  expect(terminal.cwd).toBe(seeded.task.workspacePath);
  await expect.element(page.getByRole("tab", { name: /^sh · / })).toBeVisible();
});

test("Markdown opens in Preview, relative links open file tabs, and Source toggles", async () => {
  const seeded = await seedTask({
    "docs/guide.md":
      "# Guide\n\nSee [app](../src/app.ts) and [other](other.md) and [site](https://example.com).\n",
    "docs/other.md": "# Other\n",
    "src/app.ts": "export const answer = 42;\n",
  });
  await openTabs(seeded, [{ path: "docs/guide.md" }]);

  const guide = viewer("docs/guide.md");
  await expect.element(guide.getByRole("heading", { level: 1, name: "Guide" })).toBeVisible();
  await expect.element(guide.getByRole("button", { name: "Show markdown source" })).toBeVisible();
  await expect
    .element(guide.getByRole("button", { name: "Enable word wrap" }))
    .not.toBeInTheDocument();
  await expect
    .element(guide.getByRole("link", { name: "site" }))
    .toHaveAttribute("href", "https://example.com/");
  await guide.getByRole("button", { name: "app" }).click();
  await expect
    .element(
      page.getByRole("tablist", { name: "Companion tabs" }).getByRole("tab", { name: "app.ts" }),
    )
    .toHaveAttribute("aria-selected", "true");
  await expect
    .poll(() => rowsForLine(1).some((row) => row.textContent?.includes("export const answer")))
    .toBe(true);

  await page
    .getByRole("tablist", { name: "Sessions" })
    .getByRole("tab", { name: "guide.md" })
    .click();
  await guide.getByRole("button", { name: "Show markdown source" }).click();
  await expect.element(guide.getByRole("button", { name: "Show rendered markdown" })).toBeVisible();
  await expect.element(guide.getByRole("button", { name: "Enable word wrap" })).toBeVisible();
  await expect
    .poll(() => rowsForLine(1).some((row) => row.textContent?.includes("# Guide")))
    .toBe(true);

  await guide.getByRole("button", { name: "Show rendered markdown" }).click();
  await expect.element(guide.getByRole("heading", { level: 1, name: "Guide" })).toBeVisible();

  await guide.getByRole("button", { name: "other" }).click();
  await expect
    .element(page.getByRole("tab", { name: "other.md" }))
    .toHaveAttribute("aria-selected", "true");
});

test("the current open location opens a Markdown link in the focused group", async () => {
  window.localStorage.setItem(
    "corral.appearance",
    JSON.stringify({ scale: 100, tabPosition: "top", openLocation: "current" }),
  );
  const seeded = await seedTask({
    "docs/guide.md": "# Guide\n\n[app](../src/app.ts)\n",
    "src/app.ts": "export const answer = 42;\n",
  });
  await openTabs(seeded, [{ path: "docs/guide.md" }]);

  await viewer("docs/guide.md").getByRole("button", { name: "app" }).click();
  await expect
    .element(page.getByRole("tablist", { name: "Sessions" }).getByRole("tab", { name: "app.ts" }))
    .toHaveAttribute("aria-selected", "true");
  await expect
    .element(page.getByRole("tablist", { name: "Companion tabs" }))
    .not.toBeInTheDocument();
});

test("a line target opens Markdown in Source and temporarily highlights the line", async () => {
  const longMarkdown = Array.from({ length: 120 }, (_, index) => `line-${index + 1}`).join("\n");
  const seeded = await seedTask({
    "docs/guide.md": "# Guide\n\n[Source line](../src/app.ts#L3)\n\n[Other line](other.md#L80)\n",
    "docs/other.md": longMarkdown,
    "src/app.ts": "line-1\nline-2\nline-3\n",
  });
  await openTabs(seeded, [{ path: "docs/guide.md" }]);

  await viewer("docs/guide.md").getByRole("button", { name: "Source line" }).click();
  await expect
    .element(page.getByRole("tab", { name: "app.ts" }))
    .toHaveAttribute("aria-selected", "true");
  await vi.waitFor(() =>
    expect(rowsForLine(3).some((row) => row.hasAttribute("data-selected-line"))).toBe(true),
  );

  await page
    .getByRole("tablist", { name: "Sessions" })
    .getByRole("tab", { name: "guide.md" })
    .click();
  await viewer("docs/guide.md").getByRole("button", { name: "Other line" }).click();
  const other = viewer("docs/other.md");
  await expect.element(other.getByRole("button", { name: "Show rendered markdown" })).toBeVisible();
  await vi.waitFor(
    () => expect(rowsForLine(80).some((row) => row.hasAttribute("data-selected-line"))).toBe(true),
    { timeout: 3000 },
  );
  await vi.waitFor(() => {
    const surfaces = [...document.querySelectorAll<HTMLElement>(".file-viewer-surface")];
    expect(surfaces.some((surface) => surface.scrollTop > 0)).toBe(true);
  });
});

test("loading shows a status spinner until the file arrives", async () => {
  const seeded = await seedTask({ "src/app.ts": "export const answer = 42;\n" });
  const gate = holdFirstResolve(seeded.client);
  seedFileTabs(seeded.task.id, [{ path: "src/app.ts" }]);
  await renderApp(seeded.client, [`/?project=${seeded.projectId}&task=${seeded.task.id}`]);

  await expect.element(page.getByRole("status", { name: "Loading file" })).toBeVisible();
  gate.release();
  await expect
    .poll(() => rowsForLine(1).some((row) => row.textContent?.includes("export const answer")))
    .toBe(true);
  await expect.element(page.getByRole("status", { name: "Loading file" })).not.toBeInTheDocument();
});

test("a missing file shows Retry and Close, and Retry recovers once it exists", async () => {
  const seeded = await seedTask({ "src/app.ts": "export const answer = 42;\n" });
  await openTabs(seeded, [{ path: "src/later.ts" }]);

  const alert = page.getByRole("alert");
  await expect.element(alert).toBeVisible();
  await expect.element(alert.getByText("File not found", { exact: true })).toBeVisible();
  await expect.element(alert.getByText("src/later.ts", { exact: true })).toBeVisible();
  await expect.element(alert.getByRole("button", { name: "Retry" })).toBeVisible();
  await expect.element(alert.getByRole("button", { name: "Close" })).toBeVisible();

  await writeFilesIn(seeded.repo, { "src/later.ts": "const later = true;\n" });
  await alert.getByRole("button", { name: "Retry" }).click();
  await expect
    .poll(() => rowsForLine(1).some((row) => row.textContent?.includes("const later")))
    .toBe(true);
});

test("the missing state's Close closes the file tab", async () => {
  const seeded = await seedTask({ "src/app.ts": "export const answer = 42;\n" });
  await openTabs(seeded, [{ path: "src/missing.ts" }]);
  await page.getByRole("alert").getByRole("button", { name: "Close" }).click();
  await expect.element(page.getByRole("tab", { name: "missing.ts" })).not.toBeInTheDocument();
});

test("binary, truncated and media files each get their own viewer edge state", async () => {
  const line = `${"x".repeat(95)}\n`;
  const big = line.repeat(12000);
  const seeded = await seedTask();
  await writeRepoFile(seeded.repo, "blob.bin", { base64: "AAEC/w==" });
  await writeRepoFile(seeded.repo, "shot.png", { base64: PNG_BASE64 });
  await writeFilesIn(seeded.repo, { "big.txt": big });
  await openTabs(seeded, [{ path: "blob.bin" }, { path: "big.txt" }, { path: "shot.png" }]);

  const binary = viewer("blob.bin");
  await expect.element(binary.getByText("Binary file", { exact: true })).toBeVisible();
  await expect.element(binary.getByText("4 B", { exact: true })).toBeVisible();
  expect(binary.getByRole("button", { name: "Open in editor" }).elements()).toHaveLength(2);

  await page.getByRole("tab", { name: "big.txt" }).click();
  const truncated = viewer("big.txt");
  const banner = truncated.getByRole("status").filter({ hasText: "Preview limited" });
  await expect.element(banner).toBeVisible();
  expect(banner.element().textContent).toContain(
    `Preview limited to the first 1 MB (${formatBytes(big.length)}).`,
  );
  await expect
    .poll(() => rowsForLine(1).some((row) => row.textContent?.includes("x".repeat(20))))
    .toBe(true);

  await page.getByRole("tab", { name: "shot.png" }).click();
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
  await page.getByRole("button", { name: "Preview shot.png" }).click();
  const lightbox = page.getByRole("dialog", { name: "shot.png" });
  await expect.element(lightbox).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(lightbox).not.toBeInTheDocument();
});

test("relative Markdown preview links resolve against each file's own directory across tabs", async () => {
  const seeded = await seedTask({
    "docs/guide.md": "# Guide\n\nSee [local](./nested.ts).\n",
    "docs/nested.ts": "export const nested = 1;\n",
    "README.md": "# Root\n\nSee [root target](./root.ts) and [escaped](../escape.ts).\n",
    "root.ts": "export const root = 2;\n",
  });
  await openTabs(seeded, [{ path: "docs/guide.md" }, { path: "README.md" }]);

  await expect.element(page.getByRole("button", { name: "local" })).toBeVisible();
  await page.getByRole("tab", { name: "README.md" }).click();
  await expect.element(page.getByRole("button", { name: "root target" })).toBeVisible();
  // Escaping above workspace root from README.md must stay plain text (not resolved against docs/).
  await expect.element(page.getByRole("button", { name: "escaped" })).not.toBeInTheDocument();

  await page.getByRole("button", { name: "root target" }).click();
  await expect.element(page.getByRole("tab", { name: "root.ts" })).toBeVisible();
  await expect
    .poll(() => rowsForLine(1).some((row) => row.textContent?.includes("export const root")))
    .toBe(true);
});

test("an older server without files.readText.v1 shows an unsupported state instead of calling readText", async () => {
  const seeded = await seedTask({ "src/app.ts": "export const answer = 42;\n" });
  const real = seeded.client.connection.api;
  const readTextSpy = vi.fn<typeof real.files.readText>(real.files.readText);
  const server = new Proxy(real.server, {
    get(target, property, receiver) {
      if (property !== "info") return Reflect.get(target, property, receiver);
      const info = target.info.bind(target);
      return async () => {
        const result = await info();
        return {
          ...result,
          features: result.features.filter((feature) => feature !== "files.readText.v1"),
        };
      };
    },
  });
  const files = new Proxy(real.files, {
    get(target, property, receiver) {
      return property === "readText" ? readTextSpy : Reflect.get(target, property, receiver);
    },
  });
  Object.defineProperty(seeded.client.connection, "api", {
    configurable: true,
    value: new Proxy(real, {
      get(target, property, receiver) {
        if (property === "server") return server;
        if (property === "files") return files;
        return Reflect.get(target, property, receiver);
      },
    }),
  });
  await openTabs(seeded, [{ path: "src/app.ts" }]);

  const pane = viewer("src/app.ts");
  await expect.element(pane.getByText("Text preview unavailable", { exact: true })).toBeVisible();
  await expect.element(pane.getByRole("button", { name: "Open in editor" }).first()).toBeVisible();
  expect(readTextSpy).not.toHaveBeenCalled();
});
