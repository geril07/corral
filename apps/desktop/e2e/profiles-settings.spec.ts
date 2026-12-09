import { expect } from "@playwright/test";
import {
  addProject,
  chooseTaskProject,
  createRepo,
  newTaskView,
  openedWindow,
  sessionTabs,
  taskCard,
  titleField,
  writeConfig,
} from "./app-helpers.ts";
import { readLaunches, test } from "./fixtures.ts";

// A safe placeholder, not a credential: the profile only needs the server to have the name.
const ENV_SENTINEL = "e2e-profile-sentinel";

test("a profile's model starts in Electron, and settings shows the profile read-only", async ({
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
    tasks: { agent: "pi", view: "terminal" },
  });

  const repo = createRepo(stateDir);
  const window = await openedWindow(await launchApp());
  await addProject(window, repo);
  // The task composer's agent picker is the profile launch that remains; it starts the task's
  // primary session with the chosen profile.
  await window.keyboard.press("Alt+KeyA");
  await window.keyboard.press("KeyT");
  await chooseTaskProject(window);
  await expect(titleField(window)).toBeFocused();
  await window.getByRole("combobox", { name: /^Agent / }).click();
  const profile = window.getByRole("listbox").getByRole("option", { name: "Claude sonnet" });
  await expect(profile).toBeVisible();
  await profile.click();
  await titleField(window).fill("Profiles");
  await newTaskView(window).getByRole("button", { name: "Create task" }).click();
  await expect(taskCard(window, "Profiles")).toHaveAttribute("aria-current", "true");

  const tab = sessionTabs(window).getByRole("tab", { name: /^claude/ });
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await expect
    .poll(() =>
      readLaunches(stateDir)
        .find((launch) => launch.agent === "claude")
        ?.argv.slice(0, 2),
    )
    .toEqual(["--model", "claude-sonnet-4-5"]);

  await window.keyboard.press("Alt+KeyA");
  await window.keyboard.press("KeyO");
  const settings = window.getByRole("heading", { name: "Settings", level: 1 });
  await expect(settings).toBeVisible();
  await window
    .getByRole("navigation", { name: "Settings categories" })
    .getByRole("button", { name: "Profiles", exact: true })
    .click();
  const profiles = window.getByRole("region", { name: "Profiles" });
  await expect(profiles).toContainText("Claude sonnet");
  await expect(profiles).toContainText("claude-sonnet-4-5");
  await profiles.getByRole("button", { name: "environment references for Claude sonnet" }).click();
  await expect(profiles).toContainText("from server variable");
  await expect(profiles).toContainText("ANTHROPIC_AUTH_TOKEN");
  await expect(profiles).toContainText("E2E_PROFILE_TOKEN");
  await profiles.getByRole("button", { name: "environment references for Claude secret" }).click();
  await expect(profiles).toContainText("from stored secret");
  await expect(profiles).toContainText("e2e-token");
  await expect(profiles.getByRole("button", { name: /save|create/i })).toHaveCount(0);

  await window.keyboard.press("Escape");
  await expect(settings).toBeHidden();
  await expect(taskCard(window, "Profiles")).toHaveAttribute("aria-current", "true");
  // Keyboard-opened settings return to the terminal, not a route's sidebar fallback.
  await expect(window.locator(".terminal-host .xterm-helper-textarea")).toBeFocused();
});
