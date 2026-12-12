import { expect } from "@playwright/test";
import {
  addProject,
  createRepo,
  createTask,
  openedWindow,
  screenText,
  sessionTab,
  sessionTabs,
  startShell,
  taskCard,
  unwrappedScreenText,
  writeConfig,
} from "./app-helpers.ts";
import { isAlive, readEndpoint, readLaunches, test } from "./fixtures.ts";

/** The launches of sessions, not the catalog probes that carry no Corral session id. */
const sessionLaunches = (stateDir: string) =>
  readLaunches(stateDir).filter(
    (launch) => launch.agent === "pi" && launch.env["CORRAL_SESSION_ID"] !== undefined,
  );

// MVP step 3: shells and agents in a task are sessions; the server brings back those that were running.
test("a chat agent session runs beside a shell, and a running one comes back after the server was killed", async ({
  launchApp,
  stateDir,
}) => {
  writeConfig(stateDir, { tasks: { agent: "pi" } });
  const repo = createRepo(stateDir);
  const first = await launchApp();
  const window = await openedWindow(first);
  await addProject(window, repo);
  await createTask(window, "Agents");
  await startShell(window);
  const session = (name: string | RegExp) => sessionTab(window, name);

  // The primary agent is chat; the shell opened last, so the test selects the agent again.
  await session(/^pi/).click();
  await expect(session(/^pi/)).toHaveAttribute("aria-selected", "true");
  await expect(window.getByRole("log", { name: "Chat transcript" })).toBeVisible();
  const [started] = sessionLaunches(stateDir);
  expect(started).toBeDefined();

  // Quit the app and kill the server and everything under it.
  const serverPid = readEndpoint(stateDir)?.pid ?? 0;
  await first.close();
  process.kill(serverPid, "SIGKILL");
  await expect.poll(() => isAlive(serverPid)).toBe(false);
  await expect.poll(() => isAlive(started!.pid)).toBe(false);

  const secondWindow = await openedWindow(await launchApp());
  await taskCard(secondWindow, "Agents").click();
  await expect(sessionTab(secondWindow, /^pi/)).toBeVisible();
  await expect(sessionTab(secondWindow, "shell")).toBeVisible();
  expect(readEndpoint(stateDir)?.pid).not.toBe(serverPid);

  // The agent resumes the recorded conversation as chat; a restored agent session has no terminal.
  await sessionTab(secondWindow, /^pi/).click();
  await expect(secondWindow.getByRole("log", { name: "Chat transcript" })).toBeVisible();
  await expect.poll(() => sessionLaunches(stateDir).length).toBe(2);
  // The driver resumes the native conversation id it started with, not Corral's session id.
  const conversation = started!.argv[started!.argv.indexOf("--session-id") + 1];
  expect(conversation).toBeDefined();
  expect(sessionLaunches(stateDir)[1]!.argv).toContain(conversation);
});

// A8: the task's sessions are tabs in the main area, not rows in the sidebar.
test("two sessions of one task are tabs that switch by click and by key", async ({
  launchApp,
  stateDir,
}) => {
  writeConfig(stateDir, { tasks: { agent: "claude" } });
  const repo = createRepo(stateDir);
  const window = await openedWindow(await launchApp());
  // The window takes keys only once the workspace has loaded.
  await addProject(window, repo);
  await createTask(window, "Tabbed", { workspace: "new-worktree" });
  await startShell(window);

  // The main strip holds the primary agent and the shell; the companion stays hidden until a tab
  // is moved into it.
  const tabs = sessionTabs(window);
  await expect(tabs.getByRole("tab")).toHaveCount(2);
  const companion = window.getByRole("tablist", { name: "Companion tabs" });
  await expect(taskCard(window, "Tabbed")).toHaveAttribute("aria-current", "true");

  // Clicking the shell's tab shows that terminal and leaves the keyboard with it.
  await sessionTab(window, "shell").click();
  await expect(sessionTab(window, "shell")).toHaveAttribute("aria-selected", "true");
  await window.keyboard.type("echo shell-tab-$((5*5))");
  await window.keyboard.press("Enter");
  await expect.poll(() => screenText(window)).toContain("shell-tab-25");

  // The session count chord moves back to the chat agent.
  await window.keyboard.press("Alt+KeyA");
  await window.keyboard.press("KeyN");
  await expect(sessionTab(window, "claude")).toHaveAttribute("aria-selected", "true");
  await expect(window.getByRole("log", { name: "Chat transcript" })).toBeVisible();

  // The removed Changes chord opens nothing: no companion tab, no panel, and the main session
  // keeps the keyboard.
  await window.keyboard.press("Alt+KeyA");
  await window.keyboard.press("Shift+KeyC");
  await expect(companion).toHaveCount(0);
  await expect(window.getByRole("tab", { name: "Changes" })).toHaveCount(0);
  await expect(sessionTab(window, "claude")).toHaveAttribute("aria-selected", "true");
});

test("dragging and expanding groups keeps the agent and shell alive", async ({
  launchApp,
  stateDir,
}) => {
  writeConfig(stateDir, { tasks: { agent: "claude" } });
  const window = await openedWindow(await launchApp());
  await addProject(window, createRepo(stateDir));
  await createTask(window, "Movable tabs");
  await startShell(window);
  await window.keyboard.type("CORRAL_KEEP=alive");
  await window.keyboard.press("Enter");

  const main = sessionTabs(window);
  const agent = main.getByRole("tab", { name: "claude", exact: true });
  const shell = main.getByRole("tab", { name: "shell", exact: true });
  const from = await agent.boundingBox();
  const over = await shell.boundingBox();
  if (from === null || over === null) throw new Error("tab boxes are missing");
  await window.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await window.mouse.down();
  await window.mouse.move(over.x + over.width - 3, over.y + over.height / 2, { steps: 16 });
  await window.mouse.up();
  await expect(main.getByRole("tab")).toHaveText([/shell/, /claude/]);

  const moved = await agent.boundingBox();
  const area = await window.locator(".visual-workspace-groups").boundingBox();
  if (moved === null || area === null) throw new Error("workspace boxes are missing");
  await window.mouse.move(moved.x + moved.width / 2, moved.y + moved.height / 2);
  await window.mouse.down();
  await window.mouse.move(area.x + area.width - 10, area.y + area.height / 2, { steps: 20 });
  await expect(window.locator(".visual-tab-drop-edge")).toHaveAttribute("data-visible", "true");
  await window.mouse.up();
  const companion = window.getByRole("tablist", { name: "Companion tabs" });
  const rightAgent = companion.getByRole("tab", { name: "claude", exact: true });
  await expect(rightAgent).toBeVisible();
  await expect(main.getByRole("tab", { name: "shell", exact: true })).toBeVisible();

  // Cancelling a drag is not a tab close and does not change either group.
  const rightBox = await rightAgent.boundingBox();
  const leftBox = await shell.boundingBox();
  if (rightBox === null || leftBox === null) throw new Error("split tab boxes are missing");
  await window.mouse.move(rightBox.x + rightBox.width / 2, rightBox.y + rightBox.height / 2);
  await window.mouse.down();
  await window.mouse.move(leftBox.x + leftBox.width / 2, leftBox.y + leftBox.height / 2, {
    steps: 16,
  });
  await window.keyboard.press("Escape");
  await window.mouse.up();
  await expect(rightAgent).toBeVisible();
  await expect(shell).toBeVisible();

  // dnd-kit stops the next document click for 50 ms after any drag, including a cancelled one.
  await window.waitForTimeout(60);
  await window
    .locator(".visual-workspace-group-companion")
    .getByRole("button", { name: "Maximize panel" })
    .click();
  await expect(main).toBeHidden();
  await window.keyboard.press("Alt+KeyA");
  await window.keyboard.press("Shift+KeyW");
  await expect(main).toBeVisible();
  await expect(companion).toBeHidden();
  await window.keyboard.press("Alt+KeyA");
  await window.keyboard.press("Shift+KeyB");
  await expect(companion).toBeVisible();
  await shell.click();
  await window.keyboard.type("printf 'after_%s\\n' \"$CORRAL_KEEP\"");
  await window.keyboard.press("Enter");
  await expect.poll(() => unwrappedScreenText(window)).toContain("after_alive");
  expect(readLaunches(stateDir).filter((launch) => launch.agent === "claude")).toHaveLength(1);
});
