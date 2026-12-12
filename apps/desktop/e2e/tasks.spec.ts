import { expect } from "@playwright/test";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import {
  addProject,
  chooseTaskProject,
  createRepo,
  createTerminalTask,
  git,
  newTaskView,
  openedWindow,
  promptField,
  screenText,
  sessionTab,
  startShell,
  taskCard,
  writeConfig,
} from "./app-helpers.ts";
import { readLaunches, test } from "./fixtures.ts";

const branchesOf = (repo: string) =>
  git(repo, "branch", "--format=%(refname:short)").split("\n").filter(Boolean);

test("adding a project and opening its draft starts no agent", async ({ launchApp, stateDir }) => {
  const repo = createRepo(stateDir);
  const window = await openedWindow(await launchApp());
  await addProject(window, repo);

  await window.getByRole("button", { name: "New task", exact: true }).click();
  await chooseTaskProject(window);
  await expect(promptField(window)).toBeFocused();
  await expect(newTaskView(window).getByRole("button", { name: /^Project / })).toContainText(
    "repo",
  );
  expect(readLaunches(stateDir)).toEqual([]);
});

// MVP step 2: a task is a branch in a worktree of its own, which the app creates and removes.
test("a task gets a worktree and a terminal in it, and removing it leaves the branch", async ({
  launchApp,
  stateDir,
}) => {
  writeConfig(stateDir, { tasks: { view: "terminal" } });
  const repo = createRepo(stateDir);
  const window = await openedWindow(await launchApp());
  await addProject(window, repo);
  await createTerminalTask(window, "Fix login", { workspace: "new-worktree" });
  const task = taskCard(window, "Fix login");
  await expect(task).toHaveAttribute("aria-current", "true");

  // The task got a worktree of its own in the data dir; a shell started there works in it.
  const worktreesRoot = path.join(stateDir, "data", "worktrees");
  const [projectDir] = readdirSync(worktreesRoot);
  const [taskDir] = readdirSync(path.join(worktreesRoot, projectDir ?? ""));
  const worktree = path.join(worktreesRoot, projectDir ?? "", taskDir ?? "");
  await startShell(window);
  await window.keyboard.type("pwd");
  await window.keyboard.press("Enter");
  // The path can be longer than the terminal is wide, so the screen wraps it.
  await expect
    .poll(async () => (await screenText(window)).replaceAll("\n", ""))
    .toContain(worktree);
  const taskBranch = branchesOf(repo).find((branch) => branch !== "main");
  expect(taskBranch).toBeDefined();

  await window.keyboard.press("Alt+KeyA");
  await window.keyboard.press("Shift+KeyT");
  const confirm = window.getByRole("alertdialog");
  await expect(confirm.getByRole("button", { name: "Cancel" })).toBeFocused();
  await window.keyboard.press("Tab");
  await window.keyboard.press("Enter");

  await expect(confirm).toBeHidden();
  await expect(task).toBeHidden();
  await expect.poll(() => existsSync(worktree)).toBe(false);
  expect(branchesOf(repo)).toContain(taskBranch);
});

// A terminal task has no first prompt: the native TUI owns the conversation, so the task starts its
// primary agent alone. The title stays out of the agent's command line; the browser suite checks
// that launch argument, while this checks the packaged app opens no shell beside it.
test("a terminal task starts its primary agent with no shell beside it", async ({
  launchApp,
  stateDir,
}) => {
  writeConfig(stateDir, { tasks: { view: "terminal" } });
  const repo = createRepo(stateDir);
  const window = await openedWindow(await launchApp());
  await addProject(window, repo);

  await createTerminalTask(window, "Explain the build");

  await expect(taskCard(window, "Explain the build")).toHaveAttribute("aria-current", "true");
  await expect(sessionTab(window, "claude")).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => screenText(window)).toContain("fake claude ready");
  await expect(sessionTab(window, "shell")).toHaveCount(0);
});
