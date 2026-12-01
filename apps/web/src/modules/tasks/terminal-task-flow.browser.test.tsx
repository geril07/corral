import type { CorralClient } from "@corral/client/corral-client";
import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { writeConfig } from "../../../test/config-command.ts";
import { agentLaunches } from "../../../test/fake-agents.ts";
import { createGitRepo } from "../../../test/git-repo.ts";
import { prefixThen, realServerClients } from "../../../test/real-client.ts";
import { appWithProject } from "../../../test/task-flows.tsx";

const { newClient } = realServerClients();

const composer = () => page.getByRole("form", { name: "New task" });
const titleField = () => composer().getByRole("textbox", { name: "Title (optional)" });
const promptField = () => composer().getByRole("textbox", { name: "Prompt" });
const createButton = () => composer().getByRole("button", { name: /Create task|Creating task/ });
const projectChoice = () => page.getByRole("dialog", { name: "New task" });

/** A client whose chat discovery never answers; a rejected request leaves the same unloaded state. */
function awaitingChatCapabilities(client: CorralClient): CorralClient {
  const snapshot = { loaded: false, failed: false, drivers: [] };
  return {
    ...client,
    chatCapabilities: {
      subscribe: () => () => undefined,
      getSnapshot: () => snapshot,
      retry: () => undefined,
      close: () => undefined,
    },
  };
}

async function openForProject(projectName: string) {
  await prefixThen("t");
  const choice = projectChoice();
  if (choice.elements().length > 0)
    await choice.getByRole("option", { name: new RegExp(projectName) }).click();
  await expect.element(composer()).toBeVisible();
}

async function waitForView(client: CorralClient, view: "chat" | "terminal") {
  await vi.waitFor(() => expect(client.config.getSnapshot().config.tasks.view.value).toBe(view));
}

async function waitForProjectView(client: CorralClient, repo: string, view: "chat" | "terminal") {
  await vi.waitFor(() =>
    expect(client.config.getSnapshot().config.projects[repo]?.view.value).toBe(view),
  );
}

async function chooseWorkspace(name: string) {
  await composer()
    .getByRole("combobox", { name: /^Workspace / })
    .click();
  await page.getByRole("option", { name: new RegExp(name) }).click();
}

test("the configured view opens the terminal form for one project and chat for another", async () => {
  const { client, project, rendered: screen } = await appWithProject(newClient());
  const chatRepo = await createGitRepo("terminal-chat-project");
  const chatProject = await client.connection.api.projects.add({ path: chatRepo });
  await vi.waitFor(() =>
    expect(client.projects.getSnapshot().projects.some((each) => each.id === chatProject.id)).toBe(
      true,
    ),
  );

  await writeConfig(`[tasks]\nview = "terminal"\n\n[projects."${chatRepo}"]\nview = "chat"\n`);
  await waitForView(client, "terminal");
  await waitForProjectView(client, chatRepo, "chat");

  await openForProject(project.name);
  await expect.element(titleField()).toHaveFocus();
  await expect.element(promptField()).not.toBeInTheDocument();
  await expect.element(createButton()).toBeEnabled();

  await userEvent.keyboard("{Escape}");
  await expect.element(composer()).not.toBeInTheDocument();

  await openForProject(chatProject.name);
  await expect.element(promptField()).toHaveFocus();
  await expect.element(titleField()).not.toBeInTheDocument();
  await screen.unmount();
});

test("switching to a project whose effective view is chat opens the chat composer", async () => {
  const { client, project, rendered: screen } = await appWithProject(newClient());
  const chatRepo = await createGitRepo("terminal-switch-chat");
  const chatProject = await client.connection.api.projects.add({ path: chatRepo });
  await vi.waitFor(() =>
    expect(client.projects.getSnapshot().projects.some((each) => each.id === chatProject.id)).toBe(
      true,
    ),
  );
  await writeConfig(`[tasks]\nview = "terminal"\n\n[projects."${chatRepo}"]\nview = "chat"\n`);
  await waitForView(client, "terminal");
  await waitForProjectView(client, chatRepo, "chat");

  await openForProject(project.name);
  await expect.element(titleField()).toHaveFocus();
  await composer()
    .getByRole("button", { name: /^Project / })
    .click();
  await page.getByRole("option", { name: chatProject.name, exact: true }).click();

  await expect.element(promptField()).toHaveFocus();
  await expect.element(titleField()).not.toBeInTheDocument();
  await expect
    .element(composer().getByRole("button", { name: /^Project / }))
    .toHaveTextContent(chatProject.name);
  await screen.unmount();
});

test("moving a written chat draft to a terminal-default project still sends from chat", async () => {
  const { client, project, rendered: screen } = await appWithProject(newClient());
  const terminalRepo = await createGitRepo("chat-switch-terminal");
  const terminalProject = await client.connection.api.projects.add({ path: terminalRepo });
  await vi.waitFor(() =>
    expect(
      client.projects.getSnapshot().projects.some((each) => each.id === terminalProject.id),
    ).toBe(true),
  );
  await writeConfig(
    `[tasks]\nview = "chat"\nagent = "pi"\n\n[projects."${terminalRepo}"]\nview = "terminal"\n`,
  );
  await waitForProjectView(client, terminalRepo, "terminal");

  await openForProject(project.name);
  await promptField().fill("Keep this prompt in Chat");
  await composer()
    .getByRole("button", { name: /^Project / })
    .click();
  await page.getByRole("option", { name: terminalProject.name, exact: true }).click();

  await expect.element(promptField()).toHaveValue("Keep this prompt in Chat");
  await expect.element(createButton()).toBeEnabled();
  await createButton().click();
  await expect.element(page.getByRole("log", { name: "Chat transcript" })).toBeVisible();
  await vi.waitFor(() =>
    expect(client.tasks.getSnapshot().tasks[0]).toMatchObject({
      projectId: terminalProject.id,
      prompt: "Keep this prompt in Chat",
    }),
  );
  await screen.unmount();
});

test("a terminal task creates without a prompt while chat capabilities never load", async () => {
  const base = newClient();
  const client = awaitingChatCapabilities(base);
  const { project, rendered: screen } = await appWithProject(client);
  await writeConfig(`[tasks]\nview = "terminal"\nagent = "pi"\n`);
  await waitForView(client, "terminal");
  const before = (await agentLaunches()).length;

  await openForProject(project.name);
  await expect.element(titleField()).toHaveFocus();
  await expect.element(promptField()).not.toBeInTheDocument();
  // The form never waits for chat discovery: the native TUI owns the conversation.
  await expect.element(createButton()).toBeEnabled();

  await createButton().click();
  const task = await vi.waitFor(() => {
    const found = client.tasks.getSnapshot().tasks[0];
    if (found === undefined) throw new Error("the task is not in the store yet");
    return found;
  });

  expect(task).toMatchObject({ prompt: null, titleSource: "generated" });
  expect(task.title.trim()).not.toBe("");
  const session = client.sessions
    .getSnapshot()
    .sessions.find((candidate) => candidate.id === task.primarySessionId);
  expect(session).toMatchObject({ kind: "pi", view: "terminal" });
  await vi.waitFor(async () => {
    const launch = (await agentLaunches()).slice(before).find((each) => each.agent === "pi");
    expect(launch?.cwd).toBe(task.workspacePath);
    expect(launch?.argv).not.toContain(task.title);
  });
  await expect.element(page.getByRole("log", { name: "Chat transcript" })).not.toBeInTheDocument();
  await screen.unmount();
});

test("the terminal form honors a title, a branch and a worktree directory independently", async () => {
  const { client, project, rendered: screen } = await appWithProject(newClient());
  await writeConfig(`[tasks]\nview = "terminal"\n`);
  await waitForView(client, "terminal");

  await openForProject(project.name);
  await chooseWorkspace("New worktree");
  await expect
    .element(composer().getByRole("combobox", { name: "Base branch main" }))
    .toBeVisible();

  await titleField().fill("Release notes");
  await composer().getByRole("textbox", { name: "Branch name (optional)" }).fill("feature/notes");
  await composer()
    .getByRole("textbox", { name: "Worktree directory (optional)" })
    .fill("notes-work");
  await createButton().click();

  const titled = await vi.waitFor(() => {
    const found = client.tasks.getSnapshot().tasks[0];
    if (found === undefined) throw new Error("the task is not in the store yet");
    return found;
  });
  expect(titled).toMatchObject({
    title: "Release notes",
    titleSource: "user",
    branch: "feature/notes",
  });
  expect(titled.workspacePath.endsWith("/notes-work")).toBe(true);

  await prefixThen("t");
  await expect.element(composer()).toBeVisible();
  await chooseWorkspace("New worktree");
  await createButton().click();
  const unnamed = await vi.waitFor(() => {
    const found = client.tasks.getSnapshot().tasks.find((candidate) => candidate.id !== titled.id);
    if (found === undefined) throw new Error("the second task is not in the store yet");
    return found;
  });
  expect(unnamed).toMatchObject({ prompt: null, titleSource: "generated" });
  expect(unnamed.title).toBe(unnamed.branch);
  expect(unnamed.branch).toMatch(/^[a-z]+-[a-z]+$/);
  expect(unnamed.workspacePath.endsWith(`/${unnamed.branch}`)).toBe(true);
  await screen.unmount();
});

test("two unnamed common-checkout terminal tasks show distinct sidebar labels", async () => {
  const { client, repo, rendered: screen } = await appWithProject(newClient());
  await writeConfig(`[tasks]\nview = "terminal"\n`);
  await waitForView(client, "terminal");

  await prefixThen("t");
  await expect.element(composer()).toBeVisible();
  await expect.element(createButton()).toBeEnabled();
  await createButton().click();
  const first = await vi.waitFor(() => {
    const found = client.tasks.getSnapshot().tasks[0];
    if (found === undefined) throw new Error("the first task is not in the store yet");
    return found;
  });

  await prefixThen("t");
  await expect.element(composer()).toBeVisible();
  await createButton().click();
  const second = await vi.waitFor(() => {
    const found = client.tasks.getSnapshot().tasks.find((task) => task.id !== first.id);
    if (found === undefined) throw new Error("the second task is not in the store yet");
    return found;
  });

  expect(first.title).not.toBe(second.title);
  expect([first.title, second.title]).not.toContain("main");
  expect([first.title, second.title]).not.toContain(repo.split("/").at(-1));
  await expect.element(page.getByRole("button", { name: new RegExp(first.title) })).toBeVisible();
  await expect.element(page.getByRole("button", { name: new RegExp(second.title) })).toBeVisible();
  await screen.unmount();
});
