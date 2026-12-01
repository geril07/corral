import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { createGitRepo } from "../../../test/git-repo.ts";
import { prefixThen, realServerClients, screenText } from "../../../test/real-client.ts";
import { renderApp } from "../../../test/render-app.tsx";
import { focusedIsTerminal, sessionTab } from "../../../test/task-flows.tsx";

const { newClient } = realServerClients();

const chatTranscript = () => page.getByRole("log", { name: "Chat transcript" });
const terminalHost = () => document.querySelector(".terminal-host");

/**
 * A `both-live` session can show either pane. Returning to chat asks first and then retires the
 * idle TUI; returning to the terminal opens a fresh client of the same native conversation.
 * `prefix v` must render the pane the session's view names — otherwise the live terminal wins
 * forever — and it must work from a focused terminal in both directions.
 */
test("prefix v returns a both-live session from a focused terminal to chat, and back", async () => {
  const client = newClient();
  await expect.poll(() => client.connection.state.getSnapshot().status).toBe("connected");
  const project = await client.connection.api.projects.add({ path: await createGitRepo("repo") });
  const task = await client.connection.api.tasks.create({
    projectId: project.id,
    title: "both views",
    prompt: "both views",
    agent: { kind: "opencode", view: "chat" },
    workspace: { type: "main-worktree" },
  });
  await renderApp(client, [`/?task=${task.id}`]);

  // The task opens as chat on the fake OpenCode server Corral starts.
  await expect.element(chatTranscript()).toBeVisible();
  await expect.element(sessionTab(/^opencode/)).toHaveAttribute("aria-selected", "true");
  const session = await vi.waitFor(() => {
    const found = client.sessions.getSnapshot().sessions.find((each) => each.kind === "opencode");
    if (found === undefined) throw new Error("the session is not in the store yet");
    return found;
  });
  expect(session).toMatchObject({ view: "chat", terminalId: null });

  // Open the terminal: both frontends are live, and the terminal takes the keyboard.
  await prefixThen("v");
  await vi.waitFor(() => expect(focusedIsTerminal()).toBe(true));
  await expect.poll(() => screenText()).toContain("fake opencode ready");
  const opened = await vi.waitFor(() => {
    const found = client.sessions.getSnapshot().sessions.find((each) => each.id === session.id);
    if (found?.terminalId == null) throw new Error("the terminal is not attached yet");
    return found;
  });
  expect(opened.view).toBe("terminal");
  expect(opened.terminalId).not.toBeNull();

  // The return path, with the terminal focused: prefix v asks before closing the live TUI.
  await prefixThen("v");
  const confirm = page.getByRole("alertdialog");
  await expect.element(confirm).toBeVisible();
  await expect
    .element(confirm)
    .toMatchTextContent("Switching closes the terminal; unsent input may be lost.");
  await userEvent.click(confirm.getByRole("button", { name: "Switch to chat" }));
  await expect.element(chatTranscript()).toBeVisible();
  await vi.waitFor(() => expect(terminalHost()).toBeNull());
  await expect.element(sessionTab(/^opencode/)).toHaveAttribute("aria-selected", "true");
  await vi.waitFor(() => {
    const found = client.sessions.getSnapshot().sessions.find((each) => each.id === session.id);
    expect(found).toMatchObject({ view: "chat", terminalId: null });
  });

  // And back to the terminal once more: a fresh client of the same conversation, not the old PTY.
  await prefixThen("v");
  await vi.waitFor(() => expect(focusedIsTerminal()).toBe(true));
  await expect.element(chatTranscript()).not.toBeInTheDocument();
  await vi.waitFor(() => expect(terminalHost()).not.toBeNull());
  const reopened = await vi.waitFor(() => {
    const found = client.sessions.getSnapshot().sessions.find((each) => each.id === session.id);
    if (found?.terminalId == null) throw new Error("the fresh terminal is not attached yet");
    return found;
  });
  expect(reopened.terminalId).not.toBe(opened.terminalId);
  await expect.poll(() => screenText()).toContain("fake opencode ready");
});
