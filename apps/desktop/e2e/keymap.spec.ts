import { expect } from "@playwright/test";
import {
  addProject,
  chooseTaskProject,
  createRepo,
  newTaskView,
  openedWindow,
  sessionTabs,
  titleField,
  writeConfig,
} from "./app-helpers.ts";
import { test } from "./fixtures.ts";

const shellTabs = (window: Awaited<ReturnType<typeof openedWindow>>) =>
  sessionTabs(window).getByRole("tab", { name: /^shell/ });

test("a config file rebinds an action before launch, and the old key does nothing", async ({
  launchApp,
  stateDir,
}) => {
  writeConfig(stateDir, {
    tasks: { agent: "pi", view: "terminal" },
    keys: { bindings: { "new-terminal": "z" } },
  });
  const repo = createRepo(stateDir);
  const window = await openedWindow(await launchApp());
  await addProject(window, repo);
  await window.getByRole("button", { name: "New task", exact: true }).click();
  await chooseTaskProject(window);
  await titleField(window).fill("Keymap task");
  await newTaskView(window).getByRole("button", { name: "Create task" }).click();
  await expect(sessionTabs(window).getByRole("tab", { name: /^pi/ })).toBeVisible();

  await window.keyboard.press("Alt+KeyA");
  await window.keyboard.press("KeyZ");
  await expect(shellTabs(window)).toHaveCount(1);

  await window.keyboard.press("Alt+KeyA");
  await window.keyboard.press("KeyC");
  await expect(shellTabs(window)).toHaveCount(1);
});

// Electron disables its native menu, so a desktop-browser chord is delivered to the page here.
// The key stays bound and Settings reports no browser-owned problem.
test("Electron keeps a browser-reserved chord without a browser warning", async ({
  launchApp,
  stateDir,
}) => {
  writeConfig(stateDir, { keys: { bindings: { "close-tab": "ctrl+w" } } });
  const window = await openedWindow(await launchApp());
  await window.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(window.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
  await window
    .getByRole("navigation", { name: "Settings categories" })
    .getByRole("button", { name: "Keyboard", exact: true })
    .click();

  const row = window.locator("#settings-keyboard-binding-close-tab");
  await expect(row).toContainText("ctrl+w");
  await expect(row).not.toContainText("browser keeps");
  await expect(window.getByRole("button", { name: /^config:/ })).toHaveCount(0);
});
