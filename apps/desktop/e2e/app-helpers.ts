import { expect, type ElectronApplication, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const TEST_PROJECT_NAME = "repo";

export async function openedWindow(app: ElectronApplication) {
  const window = await app.firstWindow();
  await window.waitForURL(/[?&]server=/);
  return window;
}

// The test hook of apps/web/src/screen-text-hook.ts: the WebGL renderer leaves no text in the DOM.
export const screenText = (page: Page) =>
  page.evaluate<string>("window.corralScreenText?.() ?? ''");

/**
 * The visible text without the line breaks a terminal inserts when a line wraps. The first fit can
 * be narrow before the pane is laid out, so an echo of a known line may arrive wrapped; the text
 * itself is what a test asserts.
 */
export const unwrappedScreenText = (page: Page) =>
  screenText(page).then((text) => text.replaceAll("\n", ""));
/** A task card in the routed sidebar. */
export const taskCard = (page: Page, title: string) =>
  page.getByRole("button", { name: new RegExp(title) });
/** The current task's session tabs. */
export const sessionTabs = (page: Page) => page.getByRole("tablist", { name: "Sessions" });
export const sessionTab = (page: Page, name: string | RegExp) =>
  sessionTabs(page).getByRole("tab", { name, exact: true });

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

/** A repository on `main` with one commit under the test's state directory. */
export function createRepo(stateDir: string): string {
  const repo = path.join(stateDir, TEST_PROJECT_NAME);
  mkdirSync(repo);
  git(repo, "init", "-b", "main");
  writeFileSync(path.join(repo, "README.md"), "hello\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "-m", "initial commit");
  return repo;
}

/** Adds `repo` through the path-first picker; registration does not open a draft. */
export async function addProject(window: Page, repo: string) {
  await expect(window.getByRole("button", { name: "Add project", exact: true })).toBeVisible();
  await window.keyboard.press("Alt+KeyA");
  await window.keyboard.press("Shift+KeyP");
  const dialog = window.getByRole("dialog", { name: "Add project" });
  const field = dialog.getByRole("combobox", { name: "Repository path" });
  await expect(field).toBeFocused();
  await field.fill(repo);
  await field.press("Enter");
  await expect(dialog).toBeHidden();
}

export async function chooseTaskProject(window: Page) {
  await window
    .getByRole("dialog", { name: "New task" })
    .getByRole("option", { name: TEST_PROJECT_NAME, exact: true })
    .click();
}

/** The new-task composer in the main area: a view, not a dialog. */
export const newTaskView = (window: Page) => window.getByRole("form", { name: "New task" });
export const promptField = (window: Page) =>
  newTaskView(window).getByRole("textbox", { name: "Prompt" });
/** The terminal creation surface has no prompt; its title is the only free-text field. */
export const titleField = (window: Page) =>
  newTaskView(window).getByRole("textbox", { name: "Title (optional)" });

/** TUI scenarios opt out of the chat default through the same visible control as a user. */
export async function openAgentSessionPicker(window: Page, view: "chat" | "terminal") {
  await window.keyboard.press("Alt+KeyA");
  await window.keyboard.press("KeyS");
  const picker = window.getByRole("dialog", { name: "New agent session" });
  await expect(picker).toBeVisible();
  await picker.getByRole("button", { name: `Open in ${view}` }).click();
  await picker.getByRole("radio", { checked: true }).click();
  return picker;
}

export async function chooseTaskAgent(window: Page, name: string) {
  await newTaskView(window)
    .getByRole("button", { name: /^Agent / })
    .click();
  const picker = window.getByRole("dialog", { name: "Agent and model" });
  await picker.getByRole("radio", { name, exact: true }).click();
  await window.keyboard.press("Escape");
  await expect(picker).toBeHidden();
}

export interface CreateTaskOptions {
  /** Where the task works; absent keeps the configured default (the project's main tree). */
  workspace?: "new-worktree" | "main-worktree";
}

/** Writes the server config before the app starts; the watcher picks up later edits too. */
export function writeConfig(stateDir: string, text: string) {
  const dir = path.join(stateDir, "config");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "config.toml"), text);
}

/**
 * Creates a task from the routed composer's prompt. The composer always starts the primary
 * agent, so a test that needs a shell-only task starts the shell after this.
 */
export async function createTask(window: Page, prompt: string, options: CreateTaskOptions = {}) {
  await window.keyboard.press("Alt+KeyA");
  await window.keyboard.press("KeyT");
  await chooseTaskProject(window);
  await expect(promptField(window)).toBeFocused();
  if (options.workspace === "new-worktree") {
    await newTaskView(window).getByText("Current checkout", { exact: true }).click();
    await window.getByRole("option", { name: "New worktree", exact: true }).click();
  }
  await promptField(window).fill(prompt);
  await promptField(window).press("Enter");
  await expect(taskCard(window, prompt)).toHaveAttribute("aria-current", "true");
}

/**
 * Creates a prompt-free terminal task from the routed creation form. The native TUI owns the
 * conversation, so a test that needs text types it into the terminal after this.
 */
export async function createTerminalTask(
  window: Page,
  title: string,
  options: CreateTaskOptions = {},
) {
  await window.keyboard.press("Alt+KeyA");
  await window.keyboard.press("KeyT");
  await chooseTaskProject(window);
  await expect(titleField(window)).toBeFocused();
  if (options.workspace === "new-worktree") {
    await newTaskView(window).getByText("Current checkout", { exact: true }).click();
    await window.getByRole("option", { name: "New worktree", exact: true }).click();
  }
  await titleField(window).fill(title);
  await newTaskView(window).getByRole("button", { name: "Create task" }).click();
  await expect(taskCard(window, title)).toHaveAttribute("aria-current", "true");
}

/** Adds a shell session to the current task with the new-terminal binding. */
export async function startShell(window: Page, shellCount = 1) {
  await window.keyboard.press("Alt+KeyA");
  await window.keyboard.press("KeyC");
  await expect(sessionTab(window, "shell")).toHaveCount(shellCount);
}
