import type { CorralClient } from "@corral/client/corral-client";
import type { Session } from "@corral/protocol/rpc";
import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { agentLaunches } from "../../../test/fake-agents.ts";
import { createGitRepo } from "../../../test/git-repo.ts";
import { realServerClients, screenText } from "../../../test/real-client.ts";
import { renderApp } from "../../../test/render-app.tsx";

const { newClient } = realServerClients();

function sessionOf(client: CorralClient): Session {
  const session = client.sessions.getSnapshot().sessions.find((each) => each.kind === "opencode");
  if (session === undefined) throw new Error("the OpenCode session was not created");
  return session;
}

async function tuiLaunches(sessionId: string): Promise<number> {
  return (await agentLaunches()).filter(
    (launch) =>
      launch.agent === "opencode" &&
      launch.argv[0] !== "serve" &&
      launch.env.CORRAL_SESSION_ID === sessionId,
  ).length;
}

test("a running OpenCode terminal opens as chat, sends, and returns to the same TUI", async () => {
  const client = newClient();
  await expect.poll(() => client.connection.state.getSnapshot().status).toBe("connected");
  const { api } = client.connection;
  const project = await api.projects.add({ path: await createGitRepo("terminal-chat") });
  const task = await api.tasks.create({
    projectId: project.id,
    title: "Terminal chat",
    agent: { kind: "opencode", view: "terminal" },
    workspace: { type: "main-worktree" },
  });
  const session = await vi.waitFor(() => {
    const found = sessionOf(client);
    expect(found.state).toBe("running");
    expect(found.terminalId).not.toBeNull();
    return found;
  });
  await expect.poll(() => tuiLaunches(session.id)).toBe(1);
  const launchesBefore = await tuiLaunches(session.id);

  const screen = await renderApp(client, [`/?project=${project.id}&task=${task.id}`]);
  // The test page has no app root with a height; the real shell takes the window's.
  screen.container.style.height = "640px";
  await expect.element(page.getByRole("region", { name: "active terminal" })).toBeVisible();
  await vi.waitFor(() => expect(screenText()).toContain("ctrl+p commands"));
  await page.getByRole("button", { name: "Show terminal as chat", exact: true }).click();

  const composer = page.getByRole("textbox", { name: "Message" });
  await expect.element(composer).toBeVisible();
  // A draft belongs to this conversation and survives leaving and returning.
  await composer.fill("draft survives");
  await page.getByRole("button", { name: "Terminal", exact: true }).click();
  await expect.element(page.getByRole("region", { name: "active terminal" })).toBeVisible();
  await page.getByRole("button", { name: "Show terminal as chat", exact: true }).click();
  await expect.element(composer).toHaveValue("draft survives");
  await composer.fill("hello from chat");
  await userEvent.keyboard("{Enter}");

  await expect.element(page.getByText("echo: hello from chat")).toBeVisible();
  expect(await tuiLaunches(session.id)).toBe(launchesBefore);

  // A turn keeps working across the switch and finishes while the terminal is shown; the rebuilt
  // chat shows the answer instead of stopping the work or offering an abort this view lacks.
  await composer.fill("slow");
  await userEvent.keyboard("{Enter}");
  await expect
    .element(
      page
        .getByRole("log", { name: "Chat transcript" })
        .getByText(/^Working/)
        .first(),
    )
    .toBeVisible();
  await page.getByRole("button", { name: "Terminal", exact: true }).click();
  await expect.element(page.getByRole("region", { name: "active terminal" })).toBeVisible();
  await page.getByRole("button", { name: "Show terminal as chat", exact: true }).click();
  await vi.waitFor(
    () => expect(page.getByText("working then done").elements().length).toBeGreaterThan(0),
    { timeout: 8000 },
  );
  expect(page.getByRole("button", { name: "Stop" }).elements()).toHaveLength(0);
  expect(await tuiLaunches(session.id)).toBe(launchesBefore);

  // A dropped Enter is uncertain, not proof and not a silent retry. The warning and the text stay
  // recoverable across leaving and returning to the chat.
  await composer.fill("drop");
  await userEvent.keyboard("{Enter}");
  // Text typed after the submission is not the submitted draft and must survive the one clear.
  await composer.fill("replacement after submit");
  await vi.waitFor(
    () =>
      expect(
        page.getByText(/The message may have been submitted/).elements().length,
      ).toBeGreaterThan(0),
    { timeout: 8000 },
  );
  await expect.element(composer).toHaveValue("replacement after submit");
  await page.getByRole("button", { name: "Terminal", exact: true }).click();
  await expect.element(page.getByRole("region", { name: "active terminal" })).toBeVisible();
  await page.getByRole("button", { name: "Show terminal as chat", exact: true }).click();
  await vi.waitFor(
    () =>
      expect(
        page.getByText(/The message may have been submitted/).elements().length,
      ).toBeGreaterThan(0),
    { timeout: 8000 },
  );
  await expect.element(page.getByText("drop", { exact: true })).toBeVisible();
  await expect.element(composer).toHaveValue("replacement after submit");

  await page.getByRole("button", { name: "Terminal", exact: true }).click();
  await expect.element(page.getByRole("region", { name: "active terminal" })).toBeVisible();
  await vi.waitFor(() => expect(screenText()).toContain("ctrl+p commands"));
  // Returning is a client attach to the same PTY, not a second TUI launch.
  expect(await tuiLaunches(session.id)).toBe(launchesBefore);
  expect(sessionOf(client).terminalId).not.toBeNull();
});

test("a pending permission falls back to the terminal without answer controls", async () => {
  const client = newClient();
  await expect.poll(() => client.connection.state.getSnapshot().status).toBe("connected");
  const { api } = client.connection;
  const project = await api.projects.add({ path: await createGitRepo("terminal-permission") });
  const task = await api.tasks.create({
    projectId: project.id,
    title: "Terminal permission",
    agent: { kind: "opencode", view: "terminal" },
    workspace: { type: "main-worktree" },
  });
  const session = await vi.waitFor(() => {
    const found = sessionOf(client);
    expect(found.state).toBe("running");
    expect(found.terminalId).not.toBeNull();
    return found;
  });
  await expect.poll(() => tuiLaunches(session.id)).toBe(1);
  const screen = await renderApp(client, [`/?project=${project.id}&task=${task.id}`]);
  screen.container.style.height = "640px";
  await expect.element(page.getByRole("region", { name: "active terminal" })).toBeVisible();
  await vi.waitFor(() => expect(screenText()).toContain("ctrl+p commands"));
  await page.getByRole("button", { name: "Show terminal as chat", exact: true }).click();
  const composer = page.getByRole("textbox", { name: "Message" });
  await expect.element(composer).toBeVisible();
  await composer.fill("ask");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(
    () =>
      expect(
        page.getByText("The terminal is waiting for input. Continue in the terminal.").elements()
          .length,
      ).toBeGreaterThan(0),
    { timeout: 8000 },
  );
  expect(page.getByRole("button", { name: "Allow once" }).elements()).toHaveLength(0);
  await expect.element(page.getByRole("button", { name: "Send" })).toBeDisabled();

  await page.getByRole("button", { name: "Terminal", exact: true }).click();
  await expect.element(page.getByRole("region", { name: "active terminal" })).toBeVisible();
  const terminalInput = document.querySelector<HTMLTextAreaElement>(
    ".terminal-host .xterm-helper-textarea",
  );
  if (terminalInput === null) throw new Error("the terminal input is not mounted");
  terminalInput.focus();
  await userEvent.keyboard("allow{Enter}");
  await page.getByRole("button", { name: "Show terminal as chat", exact: true }).click();
  await vi.waitFor(
    () =>
      expect(
        page.getByText("The terminal is waiting for input. Continue in the terminal.").elements()
          .length,
      ).toBe(0),
    { timeout: 8000 },
  );
  await composer.fill("ready");
  await expect.element(page.getByRole("button", { name: "Send" })).toBeEnabled();
});
