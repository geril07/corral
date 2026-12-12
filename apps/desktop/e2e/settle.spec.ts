import { expect } from "@playwright/test";
import { addProject, createRepo, createTask, openedWindow, writeConfig } from "./app-helpers.ts";
import { isAlive, readLaunches, test } from "./fixtures.ts";

/** The launches of sessions, not the catalog probes that carry no Corral session id. */
const sessionLaunches = (stateDir: string) =>
  readLaunches(stateDir).filter(
    (launch) => launch.agent === "pi" && launch.env["CORRAL_SESSION_ID"] !== undefined,
  );

// Settling only shelves a task: what runs in it keeps running, and un-settling starts nothing.
test("settling a task shelves it while its agent keeps working, and unsettling starts nothing", async ({
  launchApp,
  stateDir,
}) => {
  const repo = createRepo(stateDir);
  writeConfig(stateDir, { tasks: { agent: "pi" } });
  const window = await openedWindow(await launchApp());
  await addProject(window, repo);
  await createTask(window, "Finished");
  const tabs = window.getByRole("tablist", { name: "Sessions" });
  const agentTab = () => tabs.getByRole("tab", { name: /^pi/ });
  const shellTab = () => tabs.getByRole("tab", { name: /^shell/ });
  await expect(agentTab()).toHaveAttribute("aria-selected", "true");
  await expect(window.getByText("Here is the answer.")).toBeVisible();
  const [started] = sessionLaunches(stateDir);
  expect(started).toBeDefined();
  await window.keyboard.press("Alt+KeyA");
  await window.keyboard.press("KeyC");
  await expect(shellTab()).toBeVisible();

  await window.keyboard.press("Alt+KeyA");
  await window.keyboard.press("KeyD");

  // The shelf starts collapsed; it still shows the current task's row alone, and the toggle is
  // never disabled while the row it would hide is selected.
  const shelf = window.getByRole("button", { name: "Settled (1)" });
  await expect(shelf).toBeVisible();
  await expect(shelf).toHaveAttribute("aria-expanded", "false");
  await expect(shelf).toBeEnabled();
  const settledRow = window.getByRole("button", { name: /Finished/ });
  await expect(settledRow).toHaveAttribute("aria-current", "true");
  await expect(settledRow).toBeVisible();
  // Settle is metadata: both sessions keep running, so their tabs carry no state word.
  await expect(tabs.getByRole("tab", { name: /^pi/ })).toBeVisible();
  await expect(tabs.getByRole("tab", { name: "shell", exact: true })).toBeVisible();
  expect(isAlive(started!.pid)).toBe(true);

  await window.keyboard.press("Alt+KeyA");
  await window.keyboard.press("KeyD");

  await expect(window.getByRole("button", { name: "Settled (1)" })).toBeHidden();
  await expect(agentTab()).toBeVisible();
  await expect(shellTab()).toBeVisible();
  // Un-settling starts nothing: the agent process was never stopped, so it is still the first launch.
  await expect.poll(() => sessionLaunches(stateDir)).toEqual([started]);
  expect(isAlive(started!.pid)).toBe(true);

  // It kept running while the task was shelved: the same process and a live transcript.
  await agentTab().click();
  await expect(window.getByRole("log", { name: "Chat transcript" })).toBeVisible();
});
