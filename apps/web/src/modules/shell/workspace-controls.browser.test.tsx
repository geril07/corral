import { afterEach, expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { createGitRepo } from "../../../test/git-repo.ts";
import { prefixShifted, prefixThen, realServerClients } from "../../../test/real-client.ts";
import { renderApp } from "../../../test/render-app.tsx";
import { chooseTaskProject, focusedIsTerminal } from "../../../test/task-flows.tsx";

const { newClient } = realServerClients();
const SIZE = { cols: 80, rows: 24 };

const sessionTabs = () => page.getByRole("tablist", { name: "Sessions" });
const companionTabs = () => page.getByRole("tablist", { name: "Companion tabs" });
const openFilesButton = () => page.getByRole("button", { name: "Open files" });
const openDiffButton = () => page.getByRole("button", { name: "Open diff" });
const openMenu = () => page.getByRole("menu", { name: "Open tab" });

function setAppearance(
  value: { tabPosition?: "top" | "bottom"; openLocation?: "beside" | "current" } = {},
) {
  if (Object.keys(value).length === 0) {
    window.localStorage.removeItem("corral.appearance");
    return;
  }
  window.localStorage.setItem(
    "corral.appearance",
    JSON.stringify({ scale: 100, tabPosition: "top", openLocation: "current", ...value }),
  );
}

afterEach(() => {
  window.localStorage.removeItem("corral.appearance");
});

function addControl(group: "main" | "companion") {
  const tabs = group === "main" ? sessionTabs() : companionTabs();
  const root = tabs.element().closest<HTMLElement>(".visual-workspace-group");
  if (root === null) throw new Error(`the ${group} group is not mounted`);
  const button = root.querySelector<HTMLButtonElement>('[aria-label="New terminal"]');
  if (button === null) throw new Error(`the ${group} add control is not mounted`);
  return button;
}

function rightClick(element: Element, clientX = 4, clientY = 4) {
  const event = new MouseEvent("contextmenu", {
    bubbles: true,
    cancelable: true,
    button: 2,
    clientX,
    clientY,
  });
  element.dispatchEvent(event);
  return event;
}

function modClick(element: Element) {
  element.dispatchEvent(
    new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true, metaKey: true }),
  );
}

async function seedTask(files: Record<string, string> = {}, options: { shell?: boolean } = {}) {
  const client = newClient();
  await expect.poll(() => client.connection.state.getSnapshot().status).toBe("connected");
  const repo = await createGitRepo("controls", [], files);
  const { api } = client.connection;
  const project = await api.projects.add({ path: repo });
  const task = await api.tasks.create({
    projectId: project.id,
    title: "Controls",
    prompt: "Explain the build",
    agent: { kind: "pi" },
    workspace: { type: "main-worktree" },
  });
  if (options.shell === true) {
    await api.terminals.create({ taskId: task.id, size: SIZE });
  }
  return { client, repo, project, task, href: `/?project=${project.id}&task=${task.id}` };
}

test("the task header shows Files and Diff controls only while a task is open", async () => {
  const emptyClient = newClient();
  await expect.poll(() => emptyClient.connection.state.getSnapshot().status).toBe("connected");
  const emptyRepo = await createGitRepo("controls-empty");
  const emptyProject = await emptyClient.connection.api.projects.add({ path: emptyRepo });
  const emptyScreen = await renderApp(newClient(), [`/?project=${emptyProject.id}`]);
  await expect.element(page.getByText("No active tasks.")).toBeVisible();
  expect(openFilesButton().elements()).toHaveLength(0);
  expect(openDiffButton().elements()).toHaveLength(0);
  await emptyScreen.unmount();

  const seeded = await seedTask();
  const taskScreen = await renderApp(newClient(), [seeded.href]);
  await expect.element(page.getByRole("heading", { name: "Controls" })).toBeVisible();
  await expect.element(openFilesButton()).toBeVisible();
  await expect.element(openDiffButton()).toBeVisible();
  const actions = taskScreen.container.querySelector<HTMLElement>(".visual-task-header-actions");
  if (actions === null) throw new Error("the task header action slot is missing");
  expect(actions.contains(openFilesButton().element())).toBe(true);
  expect(actions.contains(openDiffButton().element())).toBe(true);
  expect(actions.nextElementSibling).toBeNull();
  await taskScreen.unmount();

  // A draft replaces the task header with the composer, so its actions are gone while composing.
  const draftScreen = await renderApp(newClient(), [seeded.href]);
  await expect.element(openFilesButton()).toBeVisible();
  await prefixThen("t");
  await chooseTaskProject(seeded.project.name);
  await expect.element(page.getByRole("form", { name: "New task" })).toBeVisible();
  expect(openFilesButton().elements()).toHaveLength(0);
  expect(openDiffButton().elements()).toHaveLength(0);
  await draftScreen.unmount();
});

test("header controls open and focus singleton tabs and Mod+Click moves them to the alternate group", async () => {
  setAppearance({ openLocation: "current" });
  const seeded = await seedTask();
  await renderApp(newClient(), [seeded.href]);
  const filesTab = page.getByRole("tab", { name: "Files", exact: true });
  const diffTab = page.getByRole("tab", { name: "Diff", exact: true });
  await expect.element(sessionTabs().getByRole("tab", { name: /^Chat/ })).toBeVisible();

  await userEvent.click(openFilesButton());
  await expect.element(filesTab).toHaveAttribute("aria-selected", "true");
  await expect.element(filesTab).toHaveFocus();
  expect(page.getByRole("tab", { name: "Files", exact: true }).elements()).toHaveLength(1);

  // A repeat click focuses the same tab and never closes or duplicates it.
  await userEvent.click(openFilesButton());
  await expect.element(filesTab).toHaveAttribute("aria-selected", "true");
  await expect.element(filesTab).toHaveFocus();
  expect(page.getByRole("tab", { name: "Files", exact: true }).elements()).toHaveLength(1);

  await userEvent.click(openDiffButton());
  await expect.element(diffTab).toHaveAttribute("aria-selected", "true");
  await expect.element(diffTab).toHaveFocus();
  await expect.element(filesTab).toBeVisible();

  // Mod+Click moves the already-open Diff tab into the alternate group.
  modClick(openDiffButton().element());
  const companion = companionTabs();
  await expect.element(companion).toBeVisible();
  await expect
    .element(companion.getByRole("tab", { name: "Diff", exact: true }))
    .toHaveAttribute("aria-selected", "true");
  await expect.element(companion.getByRole("tab", { name: "Diff", exact: true })).toHaveFocus();
  await expect
    .element(sessionTabs().getByRole("tab", { name: "Diff", exact: true }))
    .not.toBeInTheDocument();

  // A plain click focuses the existing Files tab where it already lives.
  await userEvent.click(openFilesButton());
  await expect
    .element(sessionTabs().getByRole("tab", { name: "Files", exact: true }))
    .toHaveAttribute("aria-selected", "true");
  await expect
    .element(sessionTabs().getByRole("tab", { name: "Files", exact: true }))
    .toHaveFocus();

  // Mod+Click moves Files to the alternate group as well.
  modClick(openFilesButton().element());
  await expect
    .element(companionTabs().getByRole("tab", { name: "Files", exact: true }))
    .toHaveAttribute("aria-selected", "true");
  await expect
    .element(companionTabs().getByRole("tab", { name: "Files", exact: true }))
    .toHaveFocus();
  await expect
    .element(sessionTabs().getByRole("tab", { name: "Files", exact: true }))
    .not.toBeInTheDocument();
});

test("left-clicking + starts a terminal immediately without opening a menu", async () => {
  const seeded = await seedTask();
  await renderApp(newClient(), [seeded.href]);
  await expect.element(sessionTabs().getByRole("tab", { name: /^Chat/ })).toBeVisible();

  const add = addControl("main");
  await userEvent.click(add);
  await expect.element(openMenu()).not.toBeInTheDocument();
  await expect
    .element(sessionTabs().getByRole("tab", { name: /^shell/ }))
    .toHaveAttribute("aria-selected", "true");
  await vi.waitFor(() => expect(focusedIsTerminal()).toBe(true));
  await expect
    .poll(
      () =>
        seeded.client.terminals
          .getSnapshot()
          .terminals.filter((terminal) => terminal.taskId === seeded.task.id).length,
    )
    .toBe(1);
});

test("right-clicking + opens an anchored menu that follows the strip side and suppresses the tooltip", async () => {
  const seeded = await seedTask();
  setAppearance({ tabPosition: "top", openLocation: "current" });
  const topScreen = await renderApp(newClient(), [seeded.href]);
  await expect.element(sessionTabs().getByRole("tab", { name: /^Chat/ })).toBeVisible();
  const topAdd = addControl("main");

  await userEvent.hover(topAdd);
  await expect.element(page.getByRole("tooltip")).toBeVisible();

  // The pointer is at the far corner, not on or near the button: the menu still anchors to `+`.
  const event = rightClick(topAdd, 4, 4);
  expect(event.defaultPrevented).toBe(true);
  const menu = openMenu();
  await expect.element(menu).toBeVisible();
  await expect.poll(() => document.querySelector('[role="tooltip"]')).toBeNull();

  const items = menu.getByRole("menuitem").elements();
  expect(items.map((item) => item.textContent?.replace(/\s+/g, " ").trim())).toEqual([
    expect.stringContaining("New terminal"),
    expect.stringContaining("Files"),
    expect.stringContaining("Diff"),
    expect.stringContaining("Go to file…"),
  ]);
  for (const name of ["New terminal", "Files", "Diff", "Go to file…"]) {
    expect(menu.getByRole("menuitem", { name }).elements()).toHaveLength(1);
  }
  expect(
    [...menu.element().querySelectorAll('[data-slot="dropdown-menu-shortcut"]')].map(
      (shortcut) => shortcut.textContent,
    ),
  ).toEqual(["alt+a c", "alt+a shift+e", "alt+a g", "alt+a shift+f"]);

  await expect
    .poll(() => {
      const buttonRect = topAdd.getBoundingClientRect();
      const menuRect = menu.element().getBoundingClientRect();
      return {
        side: menu.element().getAttribute("data-side"),
        below: menuRect.top >= buttonRect.bottom + 3,
        leftAligned: Math.abs(menuRect.left - buttonRect.left) < 2,
        notAtCursor: menuRect.left > 100,
      };
    })
    .toEqual({ side: "bottom", below: true, leftAligned: true, notAtCursor: true });

  // Escape dismisses the menu and returns focus to the control that opened it.
  await userEvent.keyboard("{Escape}");
  await expect.element(menu).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "New terminal" })).toHaveFocus();

  // The menu key opens the same anchored menu for keyboard users.
  await userEvent.keyboard("{ContextMenu}");
  await expect.element(openMenu()).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(openMenu()).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "New terminal" })).toHaveFocus();
  await userEvent.keyboard("{Shift>}{F10}{/Shift}");
  await expect.element(openMenu()).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(openMenu()).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "New terminal" })).toHaveFocus();
  await topScreen.unmount();

  setAppearance({ tabPosition: "bottom", openLocation: "current" });
  const bottomScreen = await renderApp(newClient(), [seeded.href]);
  await expect.element(sessionTabs().getByRole("tab", { name: /^Chat/ })).toBeVisible();
  const bottomAdd = addControl("main");
  const bottomEvent = rightClick(bottomAdd, 4, 4);
  expect(bottomEvent.defaultPrevented).toBe(true);
  const bottomMenu = openMenu();
  await expect.element(bottomMenu).toBeVisible();
  await expect
    .poll(() => {
      const buttonRect = bottomAdd.getBoundingClientRect();
      const menuRect = bottomMenu.element().getBoundingClientRect();
      return {
        side: bottomMenu.element().getAttribute("data-side"),
        above: menuRect.bottom <= buttonRect.top - 3,
        leftAligned: Math.abs(menuRect.left - buttonRect.left) < 2,
        notAtCursor: menuRect.left > 100,
      };
    })
    .toEqual({ side: "top", above: true, leftAligned: true, notAtCursor: true });
  await bottomScreen.unmount();
});

test("+ menu items open Files and Diff in that group and leave focus off +", async () => {
  setAppearance({ openLocation: "current" });
  const seeded = await seedTask({}, { shell: true });
  await renderApp(newClient(), [seeded.href]);
  await expect.element(sessionTabs().getByRole("tab", { name: /^shell/ })).toBeVisible();

  // Move the shell into the companion so both groups have their own add control.
  await userEvent.click(sessionTabs().getByRole("tab", { name: /^shell/ }));
  await prefixShifted("o");
  await expect.element(companionTabs()).toBeVisible();
  await userEvent.click(sessionTabs().getByRole("tab", { name: /^Chat/ }));
  await expect
    .element(sessionTabs().getByRole("tab", { name: /^Chat/ }))
    .toHaveAttribute("aria-selected", "true");

  // Open Files in main first, so the companion menu has to move the existing tab into its group.
  await userEvent.click(openFilesButton());
  await expect
    .element(sessionTabs().getByRole("tab", { name: "Files", exact: true }))
    .toHaveAttribute("aria-selected", "true");

  const companionAdd = addControl("companion");
  rightClick(companionAdd, 4, 4);
  await expect.element(openMenu()).toBeVisible();
  await page.getByRole("menuitem", { name: "Files" }).click();
  await expect.element(openMenu()).not.toBeInTheDocument();
  const companionFiles = companionTabs().getByRole("tab", { name: "Files", exact: true });
  await expect.element(companionFiles).toHaveAttribute("aria-selected", "true");
  await expect.element(companionFiles).toHaveFocus();
  await expect
    .element(sessionTabs().getByRole("tab", { name: "Files", exact: true }))
    .not.toBeInTheDocument();
  expect(document.activeElement).not.toBe(addControl("main"));

  // Diff from the same companion menu opens in the companion rather than the default location.
  rightClick(addControl("companion"), 4, 4);
  await expect.element(openMenu()).toBeVisible();
  await page.getByRole("menuitem", { name: "Diff" }).click();
  await expect.element(openMenu()).not.toBeInTheDocument();
  const companionDiff = companionTabs().getByRole("tab", { name: "Diff", exact: true });
  await expect.element(companionDiff).toHaveAttribute("aria-selected", "true");
  await expect.element(companionDiff).toHaveFocus();
  await expect
    .element(sessionTabs().getByRole("tab", { name: "Diff", exact: true }))
    .not.toBeInTheDocument();
});

test("Go to file from the + menu opens Quick Open and targets that group", async () => {
  setAppearance({ openLocation: "current" });
  const seeded = await seedTask(
    { "src/app.ts": "export const app = 1;\n", "src/util.ts": "export const util = 2;\n" },
    { shell: true },
  );
  await renderApp(newClient(), [seeded.href]);
  await expect.element(sessionTabs().getByRole("tab", { name: /^shell/ })).toBeVisible();

  await userEvent.click(sessionTabs().getByRole("tab", { name: /^shell/ }));
  await prefixShifted("o");
  await expect.element(companionTabs()).toBeVisible();

  rightClick(addControl("companion"), 4, 4);
  await expect.element(openMenu()).toBeVisible();
  await page.getByRole("menuitem", { name: "Go to file…" }).click();
  const dialog = page.getByRole("dialog", { name: "Go to file" });
  await expect.element(dialog).toBeVisible();
  const search = dialog.getByRole("combobox", { name: "Search files" });
  await expect.element(search).toHaveFocus();
  await userEvent.keyboard("app");
  await expect.element(dialog.getByRole("option", { name: "src/app.ts" })).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await expect.element(dialog).not.toBeInTheDocument();

  const companionApp = companionTabs().getByRole("tab", { name: "app.ts" });
  await expect.element(companionApp).toHaveAttribute("aria-selected", "true");
  await expect.element(companionApp).toHaveFocus();
  await expect.element(sessionTabs().getByRole("tab", { name: "app.ts" })).not.toBeInTheDocument();

  // Mod+Enter in the same companion menu opens the alternate (main) group.
  rightClick(addControl("companion"), 4, 4);
  await expect.element(openMenu()).toBeVisible();
  await page.getByRole("menuitem", { name: "Go to file…" }).click();
  await expect.element(dialog).toBeVisible();
  await expect.element(search).toHaveFocus();
  await userEvent.keyboard("util");
  await expect.element(dialog.getByRole("option", { name: "src/util.ts" })).toBeVisible();
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await expect.element(dialog).not.toBeInTheDocument();
  await expect
    .element(sessionTabs().getByRole("tab", { name: "util.ts" }))
    .toHaveAttribute("aria-selected", "true");
  await expect
    .element(companionTabs().getByRole("tab", { name: "util.ts" }))
    .not.toBeInTheDocument();
});

test("the empty workspace's + opens the same anchored tab menu", async () => {
  const client = newClient();
  await expect.poll(() => client.connection.state.getSnapshot().status).toBe("connected");
  const repo = await createGitRepo("controls-empty-tabs");
  const { api } = client.connection;
  const project = await api.projects.add({ path: repo });
  const task = await api.tasks.create({
    projectId: project.id,
    title: "No tabs",
    workspace: { type: "main-worktree" },
  });
  setAppearance({ tabPosition: "bottom", openLocation: "current" });
  await renderApp(newClient(), [`/?project=${project.id}&task=${task.id}`]);

  const add = page.getByRole("button", { name: "New terminal" });
  await expect.element(add).toBeVisible();
  expect(add.element().closest(".visual-workspace-empty")).not.toBeNull();
  const event = rightClick(add.element(), 900, 600);
  expect(event.defaultPrevented).toBe(true);
  const menu = openMenu();
  await expect.element(menu).toBeVisible();
  await expect.poll(() => menu.element().getAttribute("data-side")).toBe("top");
  await page.getByRole("menuitem", { name: "Files" }).click();
  await expect.element(openMenu()).not.toBeInTheDocument();
  await expect
    .element(sessionTabs().getByRole("tab", { name: "Files", exact: true }))
    .toHaveAttribute("aria-selected", "true");
});

test("New terminal from the + menu opens a focused terminal without stealing focus back to +", async () => {
  const seeded = await seedTask();
  await renderApp(newClient(), [seeded.href]);
  await expect.element(sessionTabs().getByRole("tab", { name: /^Chat/ })).toBeVisible();
  const add = addControl("main");
  rightClick(add, 4, 4);
  await expect.element(openMenu()).toBeVisible();
  await page.getByRole("menuitem", { name: "New terminal" }).click();
  await expect.element(openMenu()).not.toBeInTheDocument();
  expect(document.activeElement).not.toBe(add);

  await expect
    .element(sessionTabs().getByRole("tab", { name: /^shell/ }))
    .toHaveAttribute("aria-selected", "true");
  await vi.waitFor(() => expect(focusedIsTerminal()).toBe(true));
  await expect
    .poll(
      () =>
        seeded.client.terminals
          .getSnapshot()
          .terminals.filter((terminal) => terminal.taskId === seeded.task.id).length,
    )
    .toBe(1);
});
