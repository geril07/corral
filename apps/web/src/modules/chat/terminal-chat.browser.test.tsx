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
  await page.getByRole("button", { name: "Chat", exact: true }).click();

  const composer = page.getByRole("textbox", { name: "Message" });
  await expect.element(composer).toBeVisible();
  await composer.fill("hello from chat");
  await userEvent.keyboard("{Enter}");

  await expect.element(page.getByText("echo: hello from chat")).toBeVisible();
  expect(await tuiLaunches(session.id)).toBe(launchesBefore);

  // Start a turn that keeps running, then leave and return: the same TUI keeps working and the
  // rebuilt chat shows its live state instead of stopping it or offering an abort this view lacks.
  await composer.fill("hold");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("holding")).toBeVisible();
  await page.getByRole("button", { name: "Terminal", exact: true }).click();
  await expect.element(page.getByRole("region", { name: "active terminal" })).toBeVisible();
  await page.getByRole("button", { name: "Chat", exact: true }).click();
  await expect
    .element(
      page
        .getByRole("log", { name: "Chat transcript" })
        .getByText(/^Working/)
        .first(),
    )
    .toBeVisible();
  expect(page.getByRole("button", { name: "Stop" }).elements()).toHaveLength(0);
  expect(await tuiLaunches(session.id)).toBe(launchesBefore);

  await page.getByRole("button", { name: "Terminal", exact: true }).click();
  await expect.element(page.getByRole("region", { name: "active terminal" })).toBeVisible();
  await vi.waitFor(() => expect(screenText()).toContain("ctrl+p commands"));
  await vi.waitFor(() => expect(screenText()).toContain("fake opencode ready"));
  // Returning is a client attach to the same PTY, not a second TUI launch.
  expect(await tuiLaunches(session.id)).toBe(launchesBefore);
  expect(sessionOf(client).terminalId).not.toBeNull();
});
