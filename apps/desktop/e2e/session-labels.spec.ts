import { expect, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import path from "node:path";
import {
  addProject,
  createRepo,
  createTask,
  openedWindow,
  sessionTab,
  writeConfig,
} from "./app-helpers.ts";
import { isAlive, readEndpoint, readLaunches, test } from "./fixtures.ts";

/** Built evidence stays out of the commit; `.e2e/` is scratch. */
const EVIDENCE = path.join(import.meta.dirname, "../../../.e2e/session-labels");

/** A session tab of the current task. */
const tab = (window: Page, name: string | RegExp) => sessionTab(window, name);

/** The launches of sessions, not the catalog probes that carry no Corral session id. */
const sessionLaunches = (stateDir: string) =>
  readLaunches(stateDir).filter(
    (launch) => launch.agent === "pi" && launch.env["CORRAL_SESSION_ID"] !== undefined,
  );

async function renameCurrent(window: Page, from: string, to: string) {
  await window.keyboard.press("Alt+KeyA");
  await window.keyboard.press("Shift+KeyR");
  const dialog = window.getByRole("dialog", { name: `Rename ${from}` });
  await expect(dialog.getByRole("textbox", { name: "Name" })).toBeFocused();
  await window.keyboard.type(to);
  await window.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
}

test("a renamed task session keeps its name, its process and its conversation across a server restart", async ({
  launchApp,
  stateDir,
}) => {
  const repo = createRepo(stateDir);
  writeConfig(stateDir, { tasks: { agent: "pi" } });
  const first = await launchApp();
  const window = await openedWindow(first);
  await addProject(window, repo);
  await createTask(window, "Labels");

  // The task's primary session is chat, and the fake pi answers the task's prompt.
  await expect(tab(window, /^pi/)).toHaveAttribute("aria-selected", "true");
  await expect(window.getByText("Here is the answer.")).toBeVisible();
  const [started] = sessionLaunches(stateDir);
  expect(started).toBeDefined();

  await window.keyboard.press("Alt+KeyA");
  await window.keyboard.press("KeyC");
  await expect(tab(window, "shell")).toBeVisible();
  await tab(window, /^pi/).click();

  // Renaming changes the name only: the same process, still on the same conversation.
  await renameCurrent(window, "pi", "reviewer");
  await expect(tab(window, /^reviewer/)).toHaveAttribute("aria-selected", "true");
  await expect(tab(window, "shell")).toBeVisible();
  expect(sessionLaunches(stateDir)).toHaveLength(1);
  await expect(window.getByRole("log", { name: "Chat transcript" })).toBeVisible();

  mkdirSync(EVIDENCE, { recursive: true });
  await window.screenshot({ path: path.join(EVIDENCE, "task-session-rename.png") });

  // Quit the app and kill the server: the session resumes under the same name and conversation.
  const serverPid = readEndpoint(stateDir)?.pid ?? 0;
  await first.close();
  process.kill(serverPid, "SIGKILL");
  await expect.poll(() => isAlive(serverPid)).toBe(false);

  const second = await launchApp();
  const again = await openedWindow(second);
  await expect(tab(again, /^reviewer/)).toBeVisible();
  // A fresh window has no selection in its URL; choosing the session shows what was resumed.
  await tab(again, /^reviewer/).click();
  await expect(again.getByRole("log", { name: "Chat transcript" })).toBeVisible();
  await expect.poll(() => sessionLaunches(stateDir).length).toBe(2);
  const launches = sessionLaunches(stateDir);
  // The driver resumes the native conversation id it started with, not Corral's session id.
  const conversation = started!.argv[started!.argv.indexOf("--session-id") + 1];
  expect(conversation).toBeDefined();
  expect(launches[1]!.argv).toContain(conversation);
});
