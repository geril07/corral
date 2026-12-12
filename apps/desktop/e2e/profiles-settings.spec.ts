import { expect } from "@playwright/test";
import {
  addProject,
  chooseTaskProject,
  createRepo,
  openedWindow,
  promptField,
  sessionTabs,
  taskCard,
  writeConfig,
} from "./app-helpers.ts";
import { readLaunches, test } from "./fixtures.ts";

// A safe placeholder, not a credential: the profile only needs the server to have the name.
const ENV_SENTINEL = "e2e-profile-sentinel";

test("a profile's model starts in Electron and settings returns the keyboard to the terminal", async ({
  launchApp,
  stateDir,
}) => {
  process.env["E2E_PROFILE_TOKEN"] = ENV_SENTINEL;
  writeConfig(stateDir, {
    profiles: {
      "claude-sonnet": {
        name: "Claude sonnet",
        agent: "claude",
        model: "claude-sonnet-4-5",
        env: [{ targetName: "ANTHROPIC_AUTH_TOKEN", fromEnv: "E2E_PROFILE_TOKEN" }],
      },
      "claude-secret": {
        name: "Claude secret",
        agent: "claude",
        env: [{ targetName: "ANTHROPIC_API_KEY", secretRef: "e2e-token" }],
      },
    },
    tasks: { profile: "claude-sonnet" },
  });

  const repo = createRepo(stateDir);
  const window = await openedWindow(await launchApp());
  await addProject(window, repo);
  // The project's configured default is the profile, so the composer opens with it pinned.
  await window.keyboard.press("Alt+KeyA");
  await window.keyboard.press("KeyT");
  await chooseTaskProject(window);
  await expect(promptField(window)).toBeFocused();
  await expect(window.getByRole("button", { name: /^Agent Claude sonnet/ })).toBeVisible();
  await promptField(window).fill("Profiles");
  await promptField(window).press("Enter");
  await expect(taskCard(window, "Profiles")).toHaveAttribute("aria-current", "true");

  const tab = sessionTabs(window).getByRole("tab", { name: /^claude/ });
  await expect(tab).toHaveAttribute("aria-selected", "true");
  // The Claude Agent SDK spawns the CLI, so the profile's model is the conversation's choice,
  // not an argv word Corral adds; the launch itself proves the profile was used.
  await expect
    .poll(() => readLaunches(stateDir).some((launch) => launch.agent === "claude"))
    .toBe(true);

  // The profile surface itself is covered by the browser suite; the packaged app has to open
  // settings over the live terminal and give the keyboard back to it.
  await window.keyboard.press("Alt+KeyA");
  await window.keyboard.press("KeyO");
  const settings = window.getByRole("heading", { name: "Settings", level: 1 });
  await expect(settings).toBeVisible();

  await window.keyboard.press("Escape");
  await expect(settings).toBeHidden();
  await expect(taskCard(window, "Profiles")).toHaveAttribute("aria-current", "true");
  // Keyboard-opened settings return to the chat composer, not a route's sidebar fallback.
  await expect(window.getByRole("textbox", { name: "Message" })).toBeFocused();
});
