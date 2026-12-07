import type { CorralClient } from "@corral/client/corral-client";
import type { Session } from "@corral/protocol/rpc";
import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { agentLaunches } from "../../../test/fake-agents.ts";
import { createGitRepo } from "../../../test/git-repo.ts";
import { realServerClients, screenText } from "../../../test/real-client.ts";
import { renderApp } from "../../../test/render-app.tsx";
import { terminalRecovery } from "./terminal-chat-recovery.ts";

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
  // The composer still owns this binding's draft, so it is not reported as another conversation's.
  expect(page.getByText("Saved text from another conversation").elements()).toHaveLength(0);
  await composer.fill("hello from chat");
  await userEvent.keyboard("{Enter}");

  await expect.element(page.getByText("echo: hello from chat")).toBeVisible();
  expect(await tuiLaunches(session.id)).toBe(launchesBefore);

  // A multiline draft arrives as one bracketed paste: the newline is text, not a submit key, and
  // the guard still verifies the composer before its single Enter.
  await composer.fill("first line\nsecond line");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(
    () => expect(page.getByText(/echo: first line/).elements().length).toBeGreaterThan(0),
    { timeout: 8000 },
  );
  await expect.element(page.getByText(/first line/).first()).toBeVisible();
  // The RPC resolved only after the server's guarded write and Enter, so the timeline shows no
  // unconfirmed row and the recovery copy is gone rather than consuming an attempt slot.
  expect(page.getByText("Not confirmed", { exact: true }).elements()).toHaveLength(0);
  expect(terminalRecovery.getSnapshot().filter((entry) => entry.kind === "attempt")).toEqual([]);
  expect(
    Object.keys(window.localStorage).filter(
      (key) =>
        key.startsWith("corral.terminal-chat-recovery.v2:") &&
        window.localStorage.getItem(key) === '{"deleted":true}',
    ),
  ).toEqual([]);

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

  // A dropped Enter is accepted by the PTY and Enter is written; that handoff is what the server
  // confirms, so the chat warns about nothing even though the TUI never forwards the line.
  await composer.fill("drop");
  await userEvent.keyboard("{Enter}");
  // Text typed after the submission is not the submitted draft and must survive the one clear.
  await composer.fill("replacement after submit");
  await vi.waitFor(() =>
    expect(terminalRecovery.getSnapshot().filter((entry) => entry.kind === "attempt")).toEqual([]),
  );
  expect(page.getByText("Not confirmed", { exact: true }).elements()).toHaveLength(0);
  await expect.element(composer).toHaveValue("replacement after submit");

  // An unverifiable typed screen is a genuinely uncertain handoff: the text may already sit in the
  // TUI's composer, so the warning and the text stay recoverable across leaving and returning.
  await page.getByRole("button", { name: "Terminal", exact: true }).click();
  await expect.element(page.getByRole("region", { name: "active terminal" })).toBeVisible();
  const echoInput = document.querySelector<HTMLTextAreaElement>(
    ".terminal-host .xterm-helper-textarea",
  );
  if (echoInput === null) throw new Error("the terminal input is not mounted");
  echoInput.focus();
  await userEvent.keyboard("noecho{Enter}");
  // `noecho` redraws an identical screen, so prove it ran by ordering a composer change after it.
  await userEvent.keyboard("draft probe{Enter}");
  await vi.waitFor(() => expect(screenText()).toContain("probe"));
  await userEvent.keyboard("draft {Enter}");
  await vi.waitFor(() => expect(screenText()).not.toContain("probe"));
  await page.getByRole("button", { name: "Show terminal as chat", exact: true }).click();
  await composer.fill("uncertain send");
  await userEvent.keyboard("{Enter}");
  await composer.fill("replacement after submit");
  // The guard's typed-screen wait is 1.5s, longer than the matcher default.
  await vi.waitFor(
    () =>
      expect(page.getByText("Not confirmed", { exact: true }).elements().length).toBeGreaterThan(0),
    { timeout: 8000 },
  );
  await expect.element(composer).toHaveValue("replacement after submit");
  await page.getByRole("button", { name: "Terminal", exact: true }).click();
  await expect.element(page.getByRole("region", { name: "active terminal" })).toBeVisible();
  // The refused send left its text in the TUI's line buffer; clear it before the next command.
  echoInput.focus();
  await userEvent.keyboard("{Control>}u{/Control}");
  await page.getByRole("button", { name: "Show terminal as chat", exact: true }).click();
  await expect.element(page.getByText("Not confirmed", { exact: true }).last()).toBeVisible();
  await expect
    .element(page.getByRole("article", { name: "Unconfirmed message" }).getByText("uncertain send"))
    .toBeVisible();
  await expect.element(composer).toHaveValue("replacement after submit");

  await page.getByRole("button", { name: "Terminal", exact: true }).click();
  await expect.element(page.getByRole("region", { name: "active terminal" })).toBeVisible();
  await vi.waitFor(() => expect(screenText()).toContain("ctrl+p commands"));
  // Returning is a client attach to the same PTY, not a second TUI launch.
  expect(await tuiLaunches(session.id)).toBe(launchesBefore);
  expect(sessionOf(client).terminalId).not.toBeNull();

  // The TUI leaves its conversation. The draft must not disappear with the binding: it moves to
  // the recovery area and can be copied or discarded, never restored into a new composer.
  const terminalInput = document.querySelector<HTMLTextAreaElement>(
    ".terminal-host .xterm-helper-textarea",
  );
  if (terminalInput === null) throw new Error("the terminal input is not mounted");
  terminalInput.focus();
  await userEvent.keyboard("new{Enter}");
  await page.getByRole("button", { name: "Show terminal as chat", exact: true }).click();
  await vi.waitFor(
    () =>
      expect(
        page.getByRole("region", { name: "Recovered terminal messages" }).elements().length,
      ).toBeGreaterThan(0),
    { timeout: 8000 },
  );
  const views = page
    .getByRole("region", { name: "Recovered terminal messages" })
    .getByRole("button", { name: "View" });
  let found = false;
  for (const view of views.elements()) {
    await userEvent.click(view);
    if (page.getByText("replacement after submit", { exact: true }).elements().length > 0) {
      found = true;
      await userEvent.click(page.getByRole("button", { name: "Discard" }));
      break;
    }
    await userEvent.keyboard("{Escape}");
  }
  expect(found).toBe(true);
  await expect.element(page.getByText("Draft discarded")).toBeVisible();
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
  const submit = page.getByRole("button", { name: /^(?:Send|Steer)$/ });
  await expect.element(submit).toBeDisabled();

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
  await expect.element(page.getByRole("button", { name: /^(?:Send|Steer)$/ })).toBeEnabled();
});

test("repeated identical messages each send and leave no unconfirmed row", async () => {
  const client = newClient();
  await expect.poll(() => client.connection.state.getSnapshot().status).toBe("connected");
  const { api } = client.connection;
  const project = await api.projects.add({ path: await createGitRepo("terminal-repeat") });
  const task = await api.tasks.create({
    projectId: project.id,
    title: "Terminal repeat",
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

  for (let index = 1; index <= 2; index += 1) {
    await composer.fill("same text");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(
      () => expect(page.getByText("echo: same text").elements()).toHaveLength(index),
      { timeout: 8000 },
    );
  }

  expect(page.getByText("Not confirmed", { exact: true }).elements()).toHaveLength(0);
  expect(terminalRecovery.getSnapshot().filter((entry) => entry.kind === "attempt")).toEqual([]);
  expect(await tuiLaunches(session.id)).toBe(1);
});
