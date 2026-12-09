import { expect } from "@playwright/test";
import {
  addProject,
  chooseTaskProject,
  createRepo,
  createTerminalTask,
  newTaskView,
  openedWindow,
  screenText,
  sessionTab,
  sessionTabs,
  startShell,
  taskCard,
  titleField,
  unwrappedScreenText,
  writeConfig,
} from "./app-helpers.ts";
import { isAlive, readEndpoint, readLaunches, test } from "./fixtures.ts";

// MVP step 3: shells and agents in a task are sessions; the server brings back those that were running.
test("an agent session is started, stopped and restarted, and a running one comes back after the server was killed", async ({
  launchApp,
  stateDir,
}) => {
  writeConfig(stateDir, { tasks: { view: "terminal" } });
  const repo = createRepo(stateDir);
  const first = await launchApp();
  const window = await openedWindow(first);
  await addProject(window, repo);
  await createTerminalTask(window, "Agents");
  await startShell(window);
  const session = (name: string) => sessionTab(window, name);

  // The primary Claude session is a terminal because the config asks for it; the shell opened
  // last, so the test selects the agent again.
  await session("claude").click();
  await expect(session("claude")).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => screenText(window)).toContain("fake claude ready");
  await window.keyboard.type("first-prompt");
  await window.keyboard.press("Enter");
  await expect.poll(() => unwrappedScreenText(window)).toContain("fake claude got: first-prompt");

  const started = readLaunches(stateDir).find((launch) => launch.agent === "claude");
  const claudeId = started?.argv[1];
  expect(started?.argv[0]).toBe("--session-id");

  // An agent exits where it runs: typing its own exit command stops it in the list, and Restart
  // resumes the conversation.
  await window.keyboard.type("exit");
  await window.keyboard.press("Enter");
  await expect(session("claude stopped")).toBeVisible();
  // The exited terminal stays as the conversation's view, with the chord that resumes it.
  await expect(window.getByRole("status", { name: "terminal exited" })).toContainText(
    "Press alt+a r.",
  );
  await window.keyboard.press("Alt+KeyA");
  await window.keyboard.press("KeyR");
  await expect(session("claude")).toHaveAttribute("aria-selected", "true");
  await expect
    .poll(() =>
      readLaunches(stateDir)
        .filter((launch) => launch.agent === "claude")
        .map((launch) => launch.argv.slice(0, 2)),
    )
    .toEqual([
      ["--session-id", claudeId],
      ["--resume", claudeId],
    ]);
  await expect.poll(() => screenText(window)).toContain("fake claude ready");

  // A pi agent that exited must stay stopped across the restart.
  await window.keyboard.press("Alt+KeyA");
  await window.keyboard.press("KeyT");
  await chooseTaskProject(window);
  await expect(titleField(window)).toBeFocused();
  await window.getByRole("combobox", { name: /^Agent / }).click();
  await window.getByRole("listbox").getByRole("option", { name: "pi", exact: true }).click();
  await titleField(window).fill("Pi task");
  await newTaskView(window).getByRole("button", { name: "Create task" }).click();
  await expect(taskCard(window, "Pi task")).toHaveAttribute("aria-current", "true");
  await expect(session("pi")).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => screenText(window)).toContain("fake pi ready");
  await window.keyboard.type("exit");
  await window.keyboard.press("Enter");
  await expect(session("pi stopped")).toBeVisible();

  // Quit the app and kill the server and everything under it.
  const serverPid = readEndpoint(stateDir)?.pid ?? 0;
  const agentPid = readLaunches(stateDir).findLast((launch) => launch.agent === "claude")?.pid ?? 0;
  await first.close();
  process.kill(serverPid, "SIGKILL");
  await expect.poll(() => isAlive(serverPid)).toBe(false);
  await expect.poll(() => isAlive(agentPid)).toBe(false);

  const secondWindow = await openedWindow(await launchApp());
  const restored = (name: string) => sessionTab(secondWindow, name);
  await taskCard(secondWindow, "Agents").click();
  await expect(restored("claude")).toBeVisible();
  expect(readEndpoint(stateDir)?.pid).not.toBe(serverPid);
  await expect(restored("shell")).toBeVisible();
  await taskCard(secondWindow, "Pi task").click();
  await expect(restored("pi stopped")).toBeVisible();
  await taskCard(secondWindow, "Agents").click();
  await restored("claude").click();
  await expect.poll(() => screenText(secondWindow)).toContain("fake claude ready");
  await expect
    .poll(() =>
      readLaunches(stateDir)
        .filter((launch) => launch.agent === "claude")
        .map((launch) => launch.argv.slice(0, 2)),
    )
    .toEqual([
      ["--session-id", claudeId],
      ["--resume", claudeId],
      ["--resume", claudeId],
    ]);
  expect(
    readLaunches(stateDir).filter(
      (launch) => launch.agent === "pi" && !launch.argv.includes("--no-session"),
    ),
  ).toHaveLength(1);

  // The restored agent is live: it answers. The click puts the keyboard in the terminal.
  await secondWindow.getByRole("region", { name: "active terminal" }).click();
  await secondWindow.keyboard.type("after-restart");
  await secondWindow.keyboard.press("Enter");
  await expect
    .poll(() => unwrappedScreenText(secondWindow))
    .toContain("fake claude got: after-restart");
});

// A8: the task's sessions are tabs in the main area, not rows in the sidebar.
test("two sessions of one task are tabs that switch by click and by key", async ({
  launchApp,
  stateDir,
}) => {
  writeConfig(stateDir, { tasks: { view: "terminal" } });
  const repo = createRepo(stateDir);
  const window = await openedWindow(await launchApp());
  // The window takes keys only once the workspace has loaded.
  await addProject(window, repo);
  await createTerminalTask(window, "Tabbed", { workspace: "new-worktree" });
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

  // The session count chord moves back to the agent, which keeps the keyboard.
  await window.keyboard.press("Alt+KeyA");
  await window.keyboard.press("KeyN");
  await expect(sessionTab(window, "claude")).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => screenText(window)).toContain("fake claude ready");
  await window.keyboard.type("back-to-claude");
  await window.keyboard.press("Enter");
  await expect.poll(() => unwrappedScreenText(window)).toContain("fake claude got: back-to-claude");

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
  writeConfig(stateDir, { tasks: { view: "terminal" } });
  const window = await openedWindow(await launchApp());
  await addProject(window, createRepo(stateDir));
  await createTerminalTask(window, "Movable tabs");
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
