import { expect } from "@playwright/test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  addProject,
  chooseTaskProject,
  createRepo,
  openedWindow,
  promptField,
  unwrappedScreenText,
  writeConfig,
} from "./app-helpers.ts";
import { test } from "./fixtures.ts";

/** The document a window URL loads, without the hash route the app navigates by. */
const documentOf = (url: string) => url.split("#")[0];

/**
 * Local links in chat, in the desktop app where the OS browser is the answer for a web link: the
 * fake pi names a workspace path with a line and an ordinary URL, `editor` runs `/bin/echo` so the
 * terminal shows the argv it was given, and `shell.openExternal` is recorded in the main process.
 */
test("a file link opens the editor at its line and a web link goes to the OS browser", async ({
  launchApp,
  stateDir,
}) => {
  const repo = createRepo(stateDir);
  mkdirSync(path.join(repo, "src"));
  writeFileSync(path.join(repo, "src", "app.ts"), "const answer = 42;\n");
  // The server reads this at startup: the fake editor prints its argv and stays open like a real
  // terminal editor until the user closes it.
  const editorScript = path.join(stateDir, "fake-editor.sh");
  writeFileSync(editorScript, '#!/bin/sh\nprintf "%s\\n" "$1"\nread _\n');
  chmodSync(editorScript, 0o755);
  writeConfig(stateDir, {
    tasks: { agent: "pi" },
    editor: { command: `${editorScript} {file}:{line}` },
  });

  const app = await launchApp({ FAKE_PI_RPC: "links" });
  const window = await openedWindow(app);
  // Record what the shell hands to the OS instead of opening a real browser.
  await app.evaluate(({ shell }) => {
    const opened: string[] = [];
    Reflect.set(globalThis, "__opened", opened);
    shell.openExternal = async (url: string) => {
      opened.push(url);
    };
  });

  await addProject(window, repo);

  // A prompt-created chat task: pi is the agent with a driver in this build (chat.spec.ts).
  await window.keyboard.press("Alt+KeyA");
  await window.keyboard.press("KeyT");
  await chooseTaskProject(window);
  await expect(promptField(window)).toBeFocused();
  await window.keyboard.type("Fix the build");
  await promptField(window).click();
  await window.keyboard.press("Enter");

  await expect(
    window.getByRole("tablist", { name: "Sessions" }).getByRole("tab", { name: /^pi/ }),
  ).toHaveAttribute("aria-selected", "true");
  const transcript = window.getByRole("log", { name: "Chat transcript" });
  await expect(transcript.getByText("Here is the answer.")).toBeVisible();

  // The URL never loads in the access token-bearing window: the shell hands it to the OS browser,
  // and the app stays on the chat lane it was showing.
  const before = window.url();
  await transcript.getByRole("link", { name: "https://example.com/docs" }).click();
  await expect
    .poll(() =>
      app.evaluate(() => {
        const opened: unknown = Reflect.get(globalThis, "__opened");
        return Array.isArray(opened) ? opened.map(String) : [];
      }),
    )
    .toEqual(["https://example.com/docs"]);
  expect(window.url()).toBe(before);
  await expect(transcript.getByRole("link", { name: "https://example.com/docs" })).toBeVisible();

  // The path in the answer is an action too (a button, not a URL), and it opens the editor as a
  // terminal in the workspace.
  await transcript.getByRole("button", { name: "src/app.ts:12" }).click();
  // The access-token-bearing document must never navigate away.
  expect(documentOf(window.url())).toBe(documentOf(before));
  await expect
    .poll(() => unwrappedScreenText(window), { timeout: 15_000 })
    .toContain(`${repo}/src/app.ts:12`);
});
