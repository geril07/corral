import type { CorralClient } from "@corral/client/corral-client";
import type { FileSearchEntry } from "@corral/protocol/rpc";
import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { createGitRepo } from "../../../test/git-repo.ts";
import { prefixShifted, prefixThen, realServerClients } from "../../../test/real-client.ts";
import { renderApp } from "../../../test/render-app.tsx";
import { QuickOpenDialog } from "./quick-open.tsx";

const { newClient } = realServerClients();

const dialog = () => page.getByRole("dialog", { name: "Go to file" });
const searchInput = () => dialog().getByRole("combobox", { name: "Search files" });
const companionTabs = () => page.getByRole("tablist", { name: "Companion tabs" });
const sessionTabs = () => page.getByRole("tablist", { name: "Sessions" });

async function seedQuick(files: Record<string, string>) {
  const client = newClient();
  await expect.poll(() => client.connection.state.getSnapshot().status).toBe("connected");
  const repo = await createGitRepo("quick", [], files);
  const { api } = client.connection;
  const project = await api.projects.add({ path: repo });
  const task = await api.tasks.create({
    projectId: project.id,
    title: "Quick files",
    prompt: "Explain the build",
    agent: { kind: "pi" },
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

function replaceSearch(client: CorralClient, search: typeof client.connection.api.files.search) {
  const real = client.connection.api;
  const files = new Proxy(real.files, {
    get(target, property, receiver) {
      return property === "search" ? search : Reflect.get(target, property, receiver);
    },
  });
  const api = new Proxy(real, {
    get(target, property, receiver) {
      return property === "files" ? files : Reflect.get(target, property, receiver);
    },
  });
  Object.defineProperty(client.connection, "api", { configurable: true, value: api });
}

/** Holds `files.search` for the chosen queries so a test can exercise in-flight Enter. */
function holdSearch(client: CorralClient, holdFor: (query: string) => boolean) {
  const real = client.connection.api;
  const waiting: Array<{ query: string; release: () => void }> = [];
  const search = vi.fn<typeof real.files.search>(async (input, options) => {
    if (holdFor(input.query)) {
      await new Promise<void>((resolve) => {
        waiting.push({ query: input.query, release: resolve });
      });
    }
    return real.files.search(input, options);
  });
  replaceSearch(client, search);
  return {
    search,
    waiting,
    releaseAll: () => {
      for (const entry of waiting.splice(0)) entry.release();
    },
  };
}

function fileEntry(path: string): FileSearchEntry {
  const slash = path.lastIndexOf("/");
  return { path, name: slash < 0 ? path : path.slice(slash + 1), kind: "file" };
}

async function connectedClient(): Promise<CorralClient> {
  const client = newClient();
  await expect.poll(() => client.connection.state.getSnapshot().status).toBe("connected");
  return client;
}

test("prefix shift+f searches files, highlights matches, and Enter / Mod+Enter open both groups", async () => {
  window.localStorage.setItem(
    "corral.appearance",
    JSON.stringify({ scale: 100, tabPosition: "top", openLocation: "current" }),
  );
  const seeded = await seedQuick({
    "src/app.ts": "const app = 1;\n",
    "src/util.ts": "const util = 2;\n",
    "docs/guide.md": "# Guide\n",
  });
  await renderApp(seeded.client, [seeded.href]);
  const composer = page.getByRole("textbox", { name: "Message" });
  await expect.element(composer).toBeVisible();
  composer.element().focus();

  await prefixShifted("f");
  await expect.element(dialog()).toBeVisible();
  await expect.element(searchInput()).toHaveFocus();
  await expect.element(searchInput()).toHaveAttribute("placeholder", "Search files…");
  await expect
    .element(
      dialog().getByText(/↑↓ Navigate · Enter Open · (?:Ctrl|⌘)\+Enter Open to side · Esc Close/),
    )
    .toBeVisible();
  const appOption = dialog().getByRole("option", { name: "src/app.ts" });
  await expect.element(appOption).toBeVisible();
  const selectedOption = () =>
    [...dialog().element().querySelectorAll<HTMLElement>('[role="option"]')]
      .find((option) => option.getAttribute("aria-selected") === "true")
      ?.getAttribute("aria-label");
  const initial = selectedOption();
  expect(initial).not.toBeUndefined();
  await userEvent.keyboard("{ArrowDown}");
  await expect.poll(selectedOption).not.toBe(initial);

  await userEvent.keyboard("app");
  await expect.element(appOption).toBeVisible();
  await expect
    .poll(() => dialog().getByRole("option", { name: "src/util.ts" }).elements().length)
    .toBe(0);
  const marks = [...appOption.element().querySelectorAll("[data-palette-match]")].map(
    (element) => element.textContent,
  );
  expect(marks.join("").toLowerCase()).toBe("app");

  await userEvent.keyboard("{Enter}");
  await expect.element(dialog()).not.toBeInTheDocument();
  // openLocation is current: Enter opens in the focused main group, not a companion split.
  await expect
    .element(sessionTabs().getByRole("tab", { name: "app.ts" }))
    .toHaveAttribute("aria-selected", "true");
  await expect.element(companionTabs()).not.toBeInTheDocument();

  await prefixShifted("f");
  await expect.element(searchInput()).toHaveFocus();
  await userEvent.keyboard("util");
  await expect.element(dialog().getByRole("option", { name: "src/util.ts" })).toBeVisible();
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await expect.element(dialog()).not.toBeInTheDocument();
  // Mod+Enter opens the alternate group: beside, so a companion split appears.
  await expect
    .element(companionTabs().getByRole("tab", { name: "util.ts" }))
    .toHaveAttribute("aria-selected", "true");
});

test("Escape closes Quick Open and returns focus to the prior pane", async () => {
  const seeded = await seedQuick({ "src/app.ts": "const app = 1;\n" });
  await renderApp(seeded.client, [seeded.href]);
  // Let the seeded turn's request settle first so its own focus does not land mid-test.
  await expect.element(page.getByRole("radio", { name: "Yes" })).toBeVisible();
  const composer = page.getByRole("textbox", { name: "Message" });
  await expect.element(composer).toBeVisible();
  composer.element().focus();
  await expect.element(composer).toHaveFocus();

  await prefixShifted("f");
  await expect.element(searchInput()).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog()).not.toBeInTheDocument();
  await expect.element(composer).toHaveFocus();
});

test("the command palette opens Go to file and an unmatched query shows the empty state", async () => {
  const seeded = await seedQuick({ "src/app.ts": "const app = 1;\n" });
  await renderApp(seeded.client, [seeded.href]);
  await expect.element(sessionTabs().getByRole("tab", { name: /^Chat/ })).toBeVisible();

  await prefixThen(" ");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await userEvent.keyboard("go to file");
  const action = palette.getByRole("option", { name: /^Go to file/ });
  await expect.element(action).toBeVisible();
  await expect.element(action).not.toHaveAttribute("aria-disabled", "true");
  await action.click();

  await expect.element(dialog()).toBeVisible();
  await expect.element(searchInput()).toHaveFocus();
  await userEvent.keyboard("zzz");
  await expect.element(dialog().getByText("No matching files.")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog()).not.toBeInTheDocument();
});

test("Enter during an in-flight search queues the open; typing further cancels it", async () => {
  const seeded = await seedQuick({
    "src/app.ts": "const app = 1;\n",
    "src/util.ts": "const util = 2;\n",
  });
  const held = holdSearch(seeded.client, (query) => query === "app" || query === "util");
  await renderApp(seeded.client, [seeded.href]);
  await expect.element(sessionTabs().getByRole("tab", { name: /^Chat/ })).toBeVisible();

  await prefixShifted("f");
  await expect.element(searchInput()).toHaveFocus();
  await expect.element(dialog().getByRole("option", { name: "src/app.ts" })).toBeVisible();

  await userEvent.keyboard("app");
  await vi.waitFor(() => expect(held.waiting.map((entry) => entry.query)).toContain("app"));
  await expect.poll(() => document.querySelector('[data-slot="spinner"]')).not.toBeNull();

  await userEvent.keyboard("{Enter}");
  // Still waiting: the dialog stays open and no file tab opens yet.
  await expect.element(dialog()).toBeVisible();
  expect(sessionTabs().getByRole("tab", { name: "app.ts" }).elements()).toHaveLength(0);
  held.releaseAll();
  await expect.element(dialog()).not.toBeInTheDocument();
  await expect
    .element(companionTabs().getByRole("tab", { name: "app.ts" }))
    .toHaveAttribute("aria-selected", "true");

  // A queued open is cancelled when the user keeps typing before that query settles.
  await prefixShifted("f");
  await expect.element(searchInput()).toHaveFocus();
  await userEvent.keyboard("util");
  await vi.waitFor(() => expect(held.waiting.map((entry) => entry.query)).toContain("util"));
  await userEvent.keyboard("{Enter}");
  await userEvent.keyboard("x");
  await expect.element(dialog()).toBeVisible();
  held.releaseAll();
  await expect.element(dialog().getByText("No matching files.")).toBeVisible();
  expect(
    [...document.querySelectorAll<HTMLElement>('[role="tab"]')].filter((tab) =>
      tab.textContent?.includes("util.ts"),
    ),
  ).toEqual([]);
});

test("Mod+Enter during an in-flight search queues the alternate open", async () => {
  const seeded = await seedQuick({
    "src/app.ts": "const app = 1;\n",
    "src/util.ts": "const util = 2;\n",
  });
  const held = holdSearch(seeded.client, (query) => query === "app");
  await renderApp(seeded.client, [seeded.href]);
  await expect.element(sessionTabs().getByRole("tab", { name: /^Chat/ })).toBeVisible();

  await prefixShifted("f");
  await expect.element(searchInput()).toHaveFocus();
  await expect.element(dialog().getByRole("option", { name: "src/app.ts" })).toBeVisible();

  await userEvent.keyboard("app");
  await vi.waitFor(() => expect(held.waiting.map((entry) => entry.query)).toContain("app"));
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await expect.element(dialog()).toBeVisible();
  expect(companionTabs().getByRole("tab", { name: "app.ts" }).elements()).toHaveLength(0);
  held.releaseAll();
  await expect.element(dialog()).not.toBeInTheDocument();
  // The default open location is beside, so the alternate target is the focused main group.
  await expect
    .element(sessionTabs().getByRole("tab", { name: "app.ts" }))
    .toHaveAttribute("aria-selected", "true");
  await expect.element(companionTabs()).not.toBeInTheDocument();
});

test("Esc cancels an in-flight queued Enter", async () => {
  const seeded = await seedQuick({ "src/app.ts": "const app = 1;\n" });
  const held = holdSearch(seeded.client, (query) => query === "app");
  await renderApp(seeded.client, [seeded.href]);
  await expect.element(sessionTabs().getByRole("tab", { name: /^Chat/ })).toBeVisible();

  await prefixShifted("f");
  await expect.element(searchInput()).toHaveFocus();
  await expect.element(dialog().getByRole("option", { name: "src/app.ts" })).toBeVisible();

  await userEvent.keyboard("app");
  await vi.waitFor(() => expect(held.waiting.map((entry) => entry.query)).toContain("app"));
  await userEvent.keyboard("{Enter}");
  await expect.element(dialog()).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog()).not.toBeInTheDocument();

  held.releaseAll();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(sessionTabs().getByRole("tab", { name: "app.ts" }).elements()).toHaveLength(0);
  expect(companionTabs().getByRole("tab", { name: "app.ts" }).elements()).toHaveLength(0);
});

test("a scope refresh keeps the selected file when it is still listed", async () => {
  const client = await connectedClient();
  const real = client.connection.api;
  const results = new Map<number, FileSearchEntry[]>([
    [0, [fileEntry("src/a.ts"), fileEntry("src/b.ts")]],
    [1, [fileEntry("src/c.ts"), fileEntry("src/a.ts"), fileEntry("src/b.ts")]],
    [2, [fileEntry("src/c.ts"), fileEntry("src/a.ts")]],
  ]);
  replaceSearch(
    client,
    vi.fn<typeof real.files.search>(async (input) => {
      const revision = "workspaceRevision" in input.scope ? input.scope.workspaceRevision : -1;
      return { entries: results.get(revision) ?? [], truncated: false };
    }),
  );

  const opened = vi.fn<(path: string, options?: object) => void>();
  const dialogFor = (workspaceRevision: number) => (
    <QuickOpenDialog
      client={client}
      taskId="task-quick"
      workspaceRevision={workspaceRevision}
      onOpenFile={opened}
      onClose={() => {}}
    />
  );
  const screen = await render(dialogFor(0));
  await expect.element(dialog().getByRole("option", { name: "src/a.ts" })).toBeVisible();

  const selectedOption = () =>
    [...dialog().element().querySelectorAll<HTMLElement>('[role="option"]')]
      .find((option) => option.getAttribute("aria-selected") === "true")
      ?.getAttribute("aria-label");
  await userEvent.keyboard("{ArrowDown}");
  await expect.poll(selectedOption).toBe("src/b.ts");

  await screen.rerender(dialogFor(1));
  await expect.element(dialog().getByRole("option", { name: "src/c.ts" })).toBeVisible();
  await expect.poll(selectedOption).toBe("src/b.ts");

  // Once the chosen file disappears, the first result is selected instead.
  await screen.rerender(dialogFor(2));
  await expect
    .poll(() => dialog().getByRole("option", { name: "src/b.ts" }).elements().length)
    .toBe(0);
  await expect.poll(selectedOption).toBe("src/c.ts");
  expect(opened).not.toHaveBeenCalled();
});

test("a failed search shows its error instead of the empty state", async () => {
  const client = await connectedClient();
  const real = client.connection.api;
  replaceSearch(
    client,
    vi.fn<typeof real.files.search>(async () => {
      throw new Error("Search is temporarily unavailable.");
    }),
  );
  await render(
    <QuickOpenDialog
      client={client}
      taskId="task-quick"
      workspaceRevision={0}
      onOpenFile={() => {}}
      onClose={() => {}}
    />,
  );
  await expect
    .element(dialog().getByRole("alert"))
    .toHaveTextContent("Search is temporarily unavailable.");
  expect(dialog().getByText("No matching files.").elements()).toHaveLength(0);
});

test("fuzzy highlight keeps non-BMP characters and expanded folds whole", async () => {
  const client = await connectedClient();
  const real = client.connection.api;
  const entry = fileEntry("src/İcon😀.ts");
  replaceSearch(
    client,
    vi.fn<typeof real.files.search>(async () => ({ entries: [entry], truncated: false })),
  );
  await render(
    <QuickOpenDialog
      client={client}
      taskId="task-quick"
      workspaceRevision={0}
      onOpenFile={() => {}}
      onClose={() => {}}
    />,
  );
  const option = () => dialog().getByRole("option", { name: "src/İcon😀.ts" });
  await expect.element(option()).toBeVisible();
  const markTexts = () =>
    [...option().element().querySelectorAll("[data-palette-match]")].map(
      (element) => element.textContent,
    );

  await userEvent.fill(searchInput(), "icon");
  await expect.poll(() => markTexts().join("")).toBe("İcon");

  await userEvent.fill(searchInput(), "😀");
  await expect.poll(() => markTexts().join("")).toBe("😀");
  expect(markTexts()).toEqual(["😀"]);
});

test("a server without files.search.v1 keeps Quick Open empty without calling search", async () => {
  const seeded = await seedQuick({ "src/app.ts": "const app = 1;\n" });
  const real = seeded.client.connection.api;
  const search = vi.fn<typeof real.files.search>(real.files.search.bind(real.files));
  const server = new Proxy(real.server, {
    get(target, property, receiver) {
      if (property !== "info") return Reflect.get(target, property, receiver);
      const info = target.info.bind(target);
      return async () => {
        const result = await info();
        return {
          ...result,
          features: result.features.filter((feature) => feature !== "files.search.v1"),
        };
      };
    },
  });
  const files = new Proxy(real.files, {
    get(target, property, receiver) {
      return property === "search" ? search : Reflect.get(target, property, receiver);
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
  await expect.element(sessionTabs().getByRole("tab", { name: /^Chat/ })).toBeVisible();

  await prefixShifted("f");
  await expect.element(dialog()).toBeVisible();
  await expect.element(dialog().getByText("No matching files.")).toBeVisible();
  expect(search).not.toHaveBeenCalled();
});
