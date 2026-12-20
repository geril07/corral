import { expectPromptValue } from "../../../test/prompt-value.ts";
import type { CorralClient } from "@corral/client/corral-client";
import type { CreateSocket } from "@corral/client/reconnecting-socket";
import type { CreateTaskInput, Project, Task } from "@corral/protocol/rpc";
import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { writeConfig } from "../../../test/config-command.ts";
import { agentLaunches } from "../../../test/fake-agents.ts";
import { removeDirectoryIn, writeFilesIn } from "../../../test/files-client.ts";
import { createGitRepo, createGitRepoWithRemote } from "../../../test/git-repo.ts";
import { runGitIn } from "../../../test/git-client.ts";
import { prefixThen, realServerClients } from "../../../test/real-client.ts";
import { renderApp } from "../../../test/render-app.tsx";
import { serverTarget } from "../../../test/server-url.ts";
import {
  chooseTaskProject,
  taskProjectPicker as projectChoice,
} from "../../../test/task-flows.tsx";

const { newClient } = realServerClients();

const composer = () => page.getByRole("form", { name: "New task" });
const promptField = () => composer().getByRole("textbox", { name: "Prompt" });
const createButton = () => composer().getByRole("button", { name: /Create task|Creating task/ });
const agentPicker = () => page.getByRole("dialog", { name: "Agent and model" });
const newTaskButton = () => page.getByRole("button", { name: "New task" });
const searchProjects = () => projectChoice().getByRole("combobox", { name: "Search projects" });
const projectNames = () =>
  projectChoice()
    .getByRole("option")
    .elements()
    .map((option) => option.getAttribute("aria-label"));
const projectButton = () => composer().getByRole("button", { name: /^Project / });
const draftRow = (projectName: string) =>
  page.getByRole("button", { name: `Unsent draft: ${projectName}` });
const workspaceButton = (name: string) =>
  composer().getByRole("combobox", { name: `Workspace ${name}` });
const branchButton = (name: string) =>
  composer().getByRole("combobox", { name: `Base branch ${name}` });
const checkoutRowBranch = () => composer().element().querySelector(".task-composer-branch");

async function connected(client: CorralClient) {
  await expect.poll(() => client.connection.state.getSnapshot().status).toBe("connected");
}

async function appWithProject(
  name: string,
  branches: string[] = [],
  files: Record<string, string> = {},
) {
  const repo = await createGitRepo(name, branches, files);
  const client = newClient();
  await connected(client);
  const project = await client.connection.api.projects.add({ path: repo });
  const screen = await renderApp(client);
  await expect.poll(() => client.projects.getSnapshot().loaded).toBe(true);
  await expect.poll(() => client.tasks.getSnapshot().loaded).toBe(true);
  return { client, project, repo, screen };
}

async function selectOption(triggerName: string | RegExp, optionName: string | RegExp) {
  await page.getByRole("combobox", { name: triggerName }).click();
  await page.getByRole("option", { name: optionName }).click();
}

async function createTaskThroughApi(client: CorralClient, project: Project): Promise<Task> {
  return client.connection.api.tasks.create({
    projectId: project.id,
    title: "Anchor task",
    workspace: { type: "main-worktree" },
  });
}

const ctrl = (key: string) => userEvent.keyboard(`{Control>}${key}{/Control}`);
const ctrlShift = (key: string) => userEvent.keyboard(`{Control>}{Shift>}${key}{/Shift}{/Control}`);
const ctrlAlt = (key: string) => userEvent.keyboard(`{Control>}{Alt>}${key}{/Alt}{/Control}`);

async function openProjectDraft(project: Project) {
  await ctrl("n");
  await chooseTaskProject(project.name);
}

test("the New task button creates a project task through the real server and selects it", async () => {
  const { client, project, repo, screen } = await appWithProject("composer-project");
  const before = (await runGitIn(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();

  await newTaskButton().click();
  await expect.element(projectChoice().getByRole("option", { name: "No project" })).toBeVisible();
  await chooseTaskProject(project.name);
  await expect.element(composer()).toBeVisible();
  await expect.element(projectChoice()).not.toBeInTheDocument();
  await expect.element(promptField()).toHaveFocus();
  await expect.element(projectButton()).toHaveTextContent(project.name);

  const prompt = "Summarise the widget parser";
  await promptField().fill(prompt);
  await createButton().click();

  const task = await vi.waitFor(() => {
    const found = client.tasks.getSnapshot().tasks.find((candidate) => candidate.prompt === prompt);
    if (found === undefined) throw new Error("the task is not in the store yet");
    return found;
  });
  expect(task.projectId).toBe(project.id);
  expect(task.branch).toBe("main");
  expect((await runGitIn(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).trim()).toBe(before);

  // The created task is the selected card, and its primary agent owns the working area's first
  // tab. The card carries the project name; the branch is the server's recorded fact.
  const card = page.getByRole("button", { name: new RegExp(task.title) });
  await expect.element(card).toHaveAttribute("aria-current", "true");
  await expect.element(card).toMatchTextContent(project.name);
  await expect
    .element(page.getByRole("tablist", { name: "Sessions" }).getByRole("tab", { selected: true }))
    .toBeVisible();
  expect(page.getByRole("button", { name: /branch/i }).elements()).toHaveLength(0);
  await screen.unmount();
});

test("choosing a project in the first picker puts the keyboard in the prompt", async () => {
  const { client, project, screen } = await appWithProject("composer-first-choice");
  const secondRepo = await createGitRepo("composer-first-choice-two");
  const second = await client.connection.api.projects.add({ path: secondRepo });
  await vi.waitFor(() =>
    expect(client.projects.getSnapshot().projects.some((each) => each.id === second.id)).toBe(true),
  );

  // Pointer: the chosen project's draft owns the keyboard, not the sidebar button that opened it.
  await newTaskButton().click();
  await expect.element(projectChoice()).toBeVisible();
  await chooseTaskProject(project.name);
  await expect.element(projectChoice()).not.toBeInTheDocument();
  await expect.element(promptField()).toHaveFocus();
  await userEvent.keyboard("Typed straight after the picker");
  await expectPromptValue(promptField(), "Typed straight after the picker");

  // Keyboard: ArrowDown and Enter choose the first row, and the prompt takes the same keyboard.
  await userEvent.keyboard("{Escape}");
  await expect.element(composer()).not.toBeInTheDocument();
  await newTaskButton().click();
  await expect.element(page.getByRole("combobox", { name: "Search projects" })).toHaveFocus();
  // ArrowDown lands on the first row of the picker's own order, which is name order when no
  // project has a saved task yet; the test must not assume the order of the two names.
  const firstOption = page.getByRole("option").elements()[0];
  const firstName = firstOption?.getAttribute("aria-label");
  if (firstName === null || firstName === undefined) throw new Error("the picker has no first row");
  await userEvent.keyboard("{ArrowDown}{Enter}");
  await expect.element(projectChoice()).not.toBeInTheDocument();
  await expect.element(projectButton()).toHaveTextContent(firstName);
  await expect.element(promptField()).toHaveFocus();
  await screen.unmount();
});

test("a cancelled first picker returns the keyboard to the New task button", async () => {
  const { client, screen } = await appWithProject("composer-first-cancel");
  const secondRepo = await createGitRepo("composer-first-cancel-two");
  const second = await client.connection.api.projects.add({ path: secondRepo });
  await vi.waitFor(() =>
    expect(client.projects.getSnapshot().projects.some((each) => each.id === second.id)).toBe(true),
  );

  await newTaskButton().click();
  await expect.element(projectChoice()).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(projectChoice()).not.toBeInTheDocument();
  await expect.element(composer()).not.toBeInTheDocument();
  await expect.element(newTaskButton()).toHaveFocus();
  await screen.unmount();
});

test("Escape closes a context picker without leaving the draft", async () => {
  const { project, screen } = await appWithProject("composer-context-escape");
  await openProjectDraft(project);
  await workspaceButton("Current checkout").click();
  await expect.element(page.getByRole("option", { name: "New worktree" })).toBeVisible();

  // The trigger can hold the keyboard while the popup is open; Escape still belongs to the popup.
  workspaceButton("Current checkout").element().focus();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("option", { name: "New worktree" })).not.toBeInTheDocument();
  await expect.element(composer()).toBeVisible();
  await screen.unmount();
});

test("New task and the chat composer share live pins and scratch recency", async () => {
  const { client, project, screen } = await appWithProject("composer-project-picker");
  const scratch = await client.connection.api.tasks.create({
    projectId: null,
    title: "Scratch history",
    workspace: { type: "scratch" },
  });
  await expect
    .poll(() => client.tasks.getSnapshot().tasks.map((task) => task.id))
    .toContain(scratch.id);

  await newTaskButton().click();
  expect(projectNames()).toEqual(["No project", project.name]);
  await projectChoice()
    .getByRole("button", { name: `Pin ${project.name}` })
    .click();
  await expect.poll(projectNames).toEqual([project.name, "No project"]);
  await expect.element(composer()).not.toBeInTheDocument();
  await chooseTaskProject(project.name);
  await promptField().fill("Keep this draft");

  await projectButton().click();
  await expect.element(searchProjects()).toHaveFocus();
  expect(projectNames()).toEqual([project.name, "No project"]);
  const unpin = projectChoice().getByRole("button", { name: `Unpin ${project.name}` });
  await unpin.click();
  await expect.poll(projectNames).toEqual(["No project", project.name]);
  await chooseTaskProject(project.name);
  await expect.element(projectChoice()).not.toBeInTheDocument();
  await expect.element(promptField()).toHaveFocus();
  await expectPromptValue(promptField(), "Keep this draft");
  await screen.unmount();
});

test("Current checkout switches to a new worktree and sends the chosen base branch", async () => {
  const { client, project, repo, screen } = await appWithProject("composer-base-branch", [
    "feature/x",
  ]);
  await runGitIn(repo, ["checkout", "feature/x"]);
  await runGitIn(repo, ["commit", "--allow-empty", "-m", "feature base"]);
  await runGitIn(repo, ["checkout", "main"]);

  await openProjectDraft(project);
  await expect.element(promptField()).toHaveFocus();

  await vi.waitFor(() => expect(checkoutRowBranch()?.textContent).toBe("main"));

  await workspaceButton("Current checkout").click();
  await expect.element(page.getByRole("option", { name: "Current checkout" })).toBeVisible();
  await expect.element(page.getByRole("option", { name: "New worktree" })).toBeVisible();
  expect(page.getByRole("option").elements()).toHaveLength(2);
  await page.getByRole("option", { name: "New worktree" }).click();

  await expect.element(branchButton("main")).toBeVisible();
  await expect.element(composer().getByText("from main", { exact: true })).toBeVisible();

  await branchButton("main").click();
  const search = page.getByRole("combobox", { name: "Search branches" });
  await expect.element(search).toBeVisible();
  await expect.element(search).toHaveFocus();
  await expect.element(page.getByRole("option", { name: "main" })).toBeVisible();
  await expect
    .element(page.getByRole("option", { name: "main" }))
    .toHaveAttribute("aria-selected", "true");
  await expect.element(page.getByRole("option", { name: "feature/x" })).toBeVisible();

  // The current base is the first row, so Enter confirms it instead of taking the first ref.
  await userEvent.keyboard("{Enter}");
  await expect.element(search).not.toBeInTheDocument();
  await expect.element(branchButton("main")).toBeVisible();
  await expect.element(composer().getByText("from main", { exact: true })).toBeVisible();

  await branchButton("main").click();
  await expect.element(search).toBeVisible();
  await expect.element(search).toHaveFocus();
  await userEvent.fill(search, "feat");
  await expect.element(page.getByRole("option", { name: "feature/x" })).toBeVisible();
  await expect.element(page.getByRole("option", { name: "main" })).not.toBeInTheDocument();
  await page.getByRole("option", { name: "feature/x" }).click();

  await expect.element(branchButton("feature/x")).toBeVisible();
  await expect.element(composer().getByText("from feature/x", { exact: true })).toBeVisible();

  // The worktree base is not the checkout fact: switching back shows what is checked out and
  // keeps the base for the next switch to a new worktree.
  await workspaceButton("New worktree").click();
  await page.getByRole("option", { name: "Current checkout" }).click();
  await vi.waitFor(() => expect(checkoutRowBranch()?.textContent).toBe("main"));
  expect(composer().element().textContent).not.toContain("from feature/x");

  await workspaceButton("Current checkout").click();
  await page.getByRole("option", { name: "New worktree" }).click();
  await expect.element(branchButton("feature/x")).toBeVisible();

  const prompt = "Start from the feature branch";
  await promptField().fill(prompt);
  await createButton().click();

  const task = await vi.waitFor(() => {
    const found = client.tasks.getSnapshot().tasks.find((candidate) => candidate.prompt === prompt);
    if (found === undefined) throw new Error("the task is not in the store yet");
    return found;
  });
  expect(task.branch).not.toBe("main");
  expect(task.workspacePath).not.toBe(repo);
  expect((await runGitIn(task.workspacePath, ["log", "-1", "--format=%s"])).trim()).toBe(
    "feature base",
  );
  await screen.unmount();
});

test("a branch another worktree holds is offered as a base and the task starts from it", async () => {
  const { client, project, repo, screen } = await appWithProject("composer-held-base", [
    "feature/held",
  ]);
  await runGitIn(repo, ["checkout", "feature/held"]);
  await writeFilesIn(repo, { "held.txt": "held\n" });
  await runGitIn(repo, ["add", "held.txt"]);
  await runGitIn(repo, ["commit", "-m", "held base"]);
  await runGitIn(repo, ["checkout", "main"]);
  const held = `${repo}-held`;
  await runGitIn(repo, ["worktree", "add", held, "feature/held"]);

  await openProjectDraft(project);
  await workspaceButton("Current checkout").click();
  await page.getByRole("option", { name: "New worktree" }).click();
  await branchButton("main").click();
  const search = page.getByRole("combobox", { name: "Search branches" });
  await userEvent.fill(search, "held");
  await expect.element(page.getByRole("option", { name: "feature/held" })).toBeVisible();
  await page.getByRole("option", { name: "feature/held" }).click();
  await expect.element(branchButton("feature/held")).toBeVisible();

  const prompt = "Start from the held branch";
  await promptField().fill(prompt);
  await createButton().click();
  const task = await vi.waitFor(() => {
    const found = client.tasks.getSnapshot().tasks.find((candidate) => candidate.prompt === prompt);
    if (found === undefined) throw new Error("the task is not in the store yet");
    return found;
  });
  expect((await runGitIn(task.workspacePath, ["rev-parse", "HEAD"])).trim()).toBe(
    (await runGitIn(held, ["rev-parse", "HEAD"])).trim(),
  );
  expect((await runGitIn(task.workspacePath, ["log", "-1", "--format=%s"])).trim()).toBe(
    "held base",
  );
  await screen.unmount();
});

test("a pointer-created scratch task has no project, no Git controls and its own row", async () => {
  const { client, project, screen } = await appWithProject("composer-scratch");
  const earlier = await createTaskThroughApi(client, project);
  await expect
    .poll(() => client.tasks.getSnapshot().tasks.map((task) => task.id))
    .toContain(earlier.id);
  await newTaskButton().click();
  expect(projectNames()).toEqual([project.name, "No project"]);

  await chooseTaskProject("No project");
  await expect.element(projectButton()).toHaveTextContent("No project");
  await expect.element(promptField()).toHaveFocus();
  await expect
    .element(composer().getByRole("button", { name: /Workspace/ }))
    .not.toBeInTheDocument();
  await expect.element(composer().getByText(/Scratch workspace/)).not.toBeInTheDocument();

  const prompt = "Sketch a release checklist";
  await promptField().fill(prompt);
  await createButton().click();

  const task = await vi.waitFor(() => {
    const found = client.tasks.getSnapshot().tasks.find((candidate) => candidate.prompt === prompt);
    if (found === undefined) throw new Error("the scratch task is not in the store yet");
    return found;
  });
  expect(task.projectId).toBeNull();
  expect(task.branch).toBeNull();
  expect(task.primarySessionId).not.toBeNull();
  expect(
    client.sessions.getSnapshot().sessions.some((session) => session.id === task.primarySessionId),
  ).toBe(true);
  const card = page.getByRole("button", { name: new RegExp(task.title) });
  await expect.element(card).toHaveAttribute("aria-current", "true");
  await expect.element(card).toMatchTextContent("No project");
  await expect
    .element(page.getByRole("tablist", { name: "Sessions" }).getByRole("tab", { selected: true }))
    .toBeVisible();
  await newTaskButton().click();
  expect(projectNames()).toEqual(["No project", project.name]);
  await screen.unmount();
});

test("a remote-only base is tagged remote and starts the task from it", async () => {
  const { repo } = await createGitRepoWithRemote("composer-remote-base");
  const client = newClient();
  await connected(client);
  const project = await client.connection.api.projects.add({ path: repo });
  await writeFilesIn(repo, { "remote.txt": "remote\n" });
  await runGitIn(repo, ["add", "remote.txt"]);
  await runGitIn(repo, ["commit", "-m", "remote base"]);
  await runGitIn(repo, ["push", "origin", "HEAD:refs/heads/remote-base"]);
  await runGitIn(repo, ["fetch", "origin"]);
  await writeFilesIn(repo, { "local.txt": "local\n" });
  await runGitIn(repo, ["add", "local.txt"]);
  await runGitIn(repo, ["commit", "-m", "local head"]);
  const remoteHead = (await runGitIn(repo, ["rev-parse", "origin/remote-base"])).trim();

  const screen = await renderApp(client);
  await expect.poll(() => client.projects.getSnapshot().loaded).toBe(true);
  await openProjectDraft(project);
  await workspaceButton("Current checkout").click();
  await page.getByRole("option", { name: "New worktree" }).click();
  await branchButton("main").click();
  const search = page.getByRole("combobox", { name: "Search branches" });
  await userEvent.fill(search, "remote-base");
  const option = page.getByRole("option", { name: /origin\/remote-base/ });
  await expect.element(option).toBeVisible();
  expect(option.element().textContent).toContain("remote");
  await option.click();
  await expect.element(branchButton("origin/remote-base")).toBeVisible();

  const prompt = "Start from the remote-only base";
  await promptField().fill(prompt);
  await createButton().click();
  const task = await vi.waitFor(() => {
    const found = client.tasks.getSnapshot().tasks.find((candidate) => candidate.prompt === prompt);
    if (found === undefined) throw new Error("the task is not in the store yet");
    return found;
  });
  expect((await runGitIn(task.workspacePath, ["rev-parse", "HEAD"])).trim()).toBe(remoteHead);
  expect((await runGitIn(task.workspacePath, ["log", "-1", "--format=%s"])).trim()).toBe(
    "remote base",
  );
  await screen.unmount();
});

test("Current checkout names the main tree's branch, not the stored default base", async () => {
  const client = newClient();
  await connected(client);
  const repo = await createGitRepo("composer-checkout-fact");
  const project = await client.connection.api.projects.add({ path: repo });
  await runGitIn(repo, ["switch", "-c", "side"]);

  const screen = await renderApp(client);
  await expect.poll(() => client.projects.getSnapshot().loaded).toBe(true);
  await openProjectDraft(project);
  await vi.waitFor(() => expect(checkoutRowBranch()?.textContent).toBe("side"));
  expect(project.defaultBaseBranch).toBe("main");
  expect(checkoutRowBranch()?.textContent).not.toBe(project.defaultBaseBranch);
  await screen.unmount();
});

test("Current checkout shows HEAD when detached and no row when the read fails", async () => {
  const client = newClient();
  await connected(client);
  const repo = await createGitRepo("composer-checkout-detached");
  const project = await client.connection.api.projects.add({ path: repo });
  await runGitIn(repo, ["checkout", "--detach"]);

  const screen = await renderApp(client);
  await expect.poll(() => client.projects.getSnapshot().loaded).toBe(true);
  await openProjectDraft(project);
  await vi.waitFor(() => expect(checkoutRowBranch()?.textContent).toBe("HEAD"));

  // A repository gone behind the project is a failed read, not a detached checkout.
  await removeDirectoryIn(repo);
  await userEvent.keyboard("{Escape}");
  await expect.element(composer()).not.toBeInTheDocument();
  await openProjectDraft(project);
  await expect.element(composer().getByRole("alert")).toBeVisible();
  expect(checkoutRowBranch()).toBeNull();
  await screen.unmount();
});

test("a refused configured profile is named from the config problem, not silently replaced", async () => {
  await writeConfig({
    tasks: { agent: "pi", profile: "gateway" },
    profiles: { gateway: { name: "Gateway", agent: "pi", model: "stub-1", enabled: false } },
  });
  const { client, project, screen } = await appWithProject("composer-refused-profile");
  await expect
    .poll(() =>
      client.config.getSnapshot().problems.some((problem) => problem.path === "tasks.profile"),
    )
    .toBe(true);

  await openProjectDraft(project);
  await expect
    .element(
      composer().getByText(
        "The configured profile cannot be used: the profile is disabled. Choose another agent.",
      ),
    )
    .toBeVisible();
  // The parser drops the refused profile from resolved settings; the fallback agent is named.
  await expect.element(composer().getByRole("button", { name: /^Agent Pi/ })).toBeVisible();
  await expect
    .element(composer().getByRole("button", { name: /^Agent Gateway/ }))
    .not.toBeInTheDocument();
  await screen.unmount();
});

test("a draft whose project is removed shows it unavailable and cannot submit it", async () => {
  const { client, project, screen } = await appWithProject("composer-removed-project");
  await newTaskButton().click();
  await chooseTaskProject(project.name);
  await expect.element(projectButton()).toHaveTextContent(project.name);
  const prompt = "Keep this prompt";
  await promptField().fill(prompt);

  await client.connection.api.projects.remove({ id: project.id });
  await expect.element(projectButton()).toHaveTextContent("Project unavailable");
  await expect
    .element(composer().getByRole("alert"))
    .toHaveTextContent(
      "The selected project is no longer available. Choose another project or No project.",
    );
  await expectPromptValue(promptField(), prompt);
  await expect.element(createButton()).toBeDisabled();
  await expect
    .element(composer().getByRole("button", { name: /Workspace/ }))
    .not.toBeInTheDocument();
  expect(client.tasks.getSnapshot().tasks).toHaveLength(0);

  // The draft survives the reselection and is created as the scratch task it now is, not with
  // the removed project's id.
  await projectButton().click();
  await page.getByRole("option", { name: "No project" }).click();
  await expect.element(projectButton()).toHaveTextContent("No project");
  await expectPromptValue(promptField(), prompt);
  await createButton().click();
  const task = await vi.waitFor(() => {
    const found = client.tasks.getSnapshot().tasks.find((candidate) => candidate.prompt === prompt);
    if (found === undefined) throw new Error("the scratch task is not in the store yet");
    return found;
  });
  expect(task.projectId).toBeNull();
  expect(task.branch).toBeNull();
  await screen.unmount();
});

test("the shell prefix and direct commands stay live while a draft is open", async () => {
  const { project, screen } = await appWithProject("composer-prefix");
  await openProjectDraft(project);
  await expect.element(composer()).toBeVisible();
  const sidebar = screen.container.querySelector<HTMLElement>("#visual-sidebar");
  if (sidebar === null) throw new Error("the sidebar is missing");

  await prefixThen("\\");
  await vi.waitFor(() => expect(sidebar.getAttribute("aria-hidden")).toBe("true"));
  await prefixThen("\\");
  await vi.waitFor(() => expect(sidebar.getAttribute("aria-hidden")).toBeNull());

  // The direct creation command shares the same listener and still opens the draft.
  await openProjectDraft(project);
  await expect.element(composer()).toBeVisible();
  await expect.element(promptField()).toHaveFocus();
  await screen.unmount();
});

test("Mod+N and the New task prefix both show the picker with one project", async () => {
  const { client, project, screen } = await appWithProject("composer-direct-new");
  await ctrl("n");
  await expect.element(searchProjects()).toHaveFocus();
  await chooseTaskProject(project.name);
  await expect.element(composer()).toBeVisible();
  await expect.element(projectChoice()).not.toBeInTheDocument();
  await expect.element(projectButton()).toHaveTextContent(project.name);
  await expect.element(promptField()).toHaveFocus();

  await userEvent.keyboard("{Escape}");
  await expect.element(composer()).not.toBeInTheDocument();

  await prefixThen("t");
  await expect.element(searchProjects()).toHaveFocus();
  await chooseTaskProject("No project");
  await expect.element(composer()).toBeVisible();
  await expect.element(projectButton()).toHaveTextContent("No project");

  // Opening drafts created nothing.
  expect(client.tasks.getSnapshot().tasks).toHaveLength(0);
  await screen.unmount();
});

test("Import session leaves an unsent New task draft intact", async () => {
  const { project, screen } = await appWithProject("import-draft");
  await openProjectDraft(project);
  await expect.element(composer()).toBeVisible();
  await promptField().fill("Keep this draft");
  await prefixThen("i");
  await expect.element(page.getByRole("dialog", { name: "Import session" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect
    .element(page.getByRole("dialog", { name: "Import session" }))
    .not.toBeInTheDocument();
  await expect.element(composer()).toBeVisible();
  await expectPromptValue(promptField(), "Keep this draft");
  await screen.unmount();
});

test("adding a project from the importer resumes the importer on that project", async () => {
  const repo = await createGitRepo("import-add-project");
  const client = newClient();
  await connected(client);
  const screen = await renderApp(client);
  await expect.poll(() => client.projects.getSnapshot().loaded).toBe(true);

  await newTaskButton().click();
  await projectChoice().getByRole("button", { name: "Import agent session" }).click();

  const addProject = page.getByRole("dialog", { name: "Add project" });
  await expect.element(addProject).toBeVisible();
  await addProject.getByRole("combobox").fill(repo);
  await userEvent.keyboard("{Enter}");

  await expect.element(page.getByRole("dialog", { name: "Import session" })).toBeVisible();
  const project = await vi.waitFor(() => {
    const found = client.projects.getSnapshot().projects.find((each) => each.path === repo);
    if (found === undefined) throw new Error("the added project is not registered yet");
    return found;
  });
  await expect
    .element(page.getByRole("combobox", { name: "Import project" }))
    .toHaveTextContent(project.name);
  await screen.unmount();
});

test("Import agent session appears once the host connects, not from a read at mount", async () => {
  // Every socket fails until the app has mounted, so the shell's first render cannot see a host.
  // A capability read taken once at mount would reject here and leave import off for good.
  let hostUp = false;
  const createSocket: CreateSocket = (url, protocols) =>
    hostUp ? new WebSocket(url, protocols) : new WebSocket("ws://127.0.0.1:1");
  const client = newClient(serverTarget(), createSocket, {
    backoff: { initialMs: 20, maxMs: 20 },
  });
  const screen = await renderApp(client);
  hostUp = true;
  await expect.poll(() => client.connection.state.getSnapshot().status).toBe("connected");

  await newTaskButton().click();
  await expect
    .element(projectChoice().getByRole("button", { name: "Import agent session" }))
    .toBeVisible();
  await screen.unmount();
});

test("Import agent session sits in the New task picker and returns focus to New task", async () => {
  const { screen } = await appWithProject("import-picker-focus");
  const newTask = newTaskButton();
  await newTask.click();
  const importAction = projectChoice().getByRole("button", { name: "Import agent session" });
  await expect.element(importAction).toBeVisible();
  await importAction.click();
  await expect.element(page.getByRole("dialog", { name: "Import session" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect
    .element(page.getByRole("dialog", { name: "Import session" }))
    .not.toBeInTheDocument();
  await expect.element(newTask).toHaveFocus();
  await screen.unmount();
});

test("a configured direct chord replaces the default in the shell", async () => {
  await writeConfig({ keys: { direct: { "new-task": "ctrl+shift+j" } } });
  const { client, project, screen } = await appWithProject("composer-direct-config");
  await expect
    .poll(() => client.config.getSnapshot().config.keys.direct["new-task"])
    .toBe("ctrl+shift+j");

  await ctrlShift("j");
  await chooseTaskProject(project.name);
  await expect.element(composer()).toBeVisible();
  await expect.element(projectButton()).toHaveTextContent(project.name);
  await userEvent.keyboard("{Escape}");

  // The old default no longer opens a picker.
  await ctrl("n");
  await expect.element(projectChoice()).not.toBeInTheDocument();
  await expect.element(composer()).not.toBeInTheDocument();
  await screen.unmount();
});

test("Mod+Shift+N drafts in the current project, and without one it asks instead of guessing", async () => {
  const { client, project, screen } = await appWithProject("composer-direct-current");
  const anchor = await createTaskThroughApi(client, project);

  // The shell must be told which task is current; a fresh app restores it from the route.
  await screen.unmount();
  const second = await renderApp(client, [`/?task=${anchor.id}`]);
  await ctrlShift("n");
  await expect.element(composer()).toBeVisible();
  await expect.element(projectButton()).toHaveTextContent(project.name);
  await userEvent.keyboard("{Escape}");

  // No selection: the current-project command must ask, even with exactly one project.
  await second.unmount();
  const third = await renderApp(client, ["/?task=none"]);
  await ctrlShift("n");
  await expect.element(projectChoice()).toBeVisible();
  await expect.element(composer()).not.toBeInTheDocument();
  await page.getByRole("option", { name: project.name }).click();
  await expect.element(composer()).toBeVisible();
  await expect.element(projectButton()).toHaveTextContent(project.name);
  await third.unmount();
});

test("Mod+Alt+N drafts without a project on an install that has one", async () => {
  const { screen } = await appWithProject("composer-direct-scratch");
  await ctrlAlt("n");
  await expect.element(composer()).toBeVisible();
  await expect.element(projectButton()).toHaveTextContent("No project");
  await expect.element(composer().getByText(/Scratch workspace/)).not.toBeInTheDocument();
  await screen.unmount();
});

test("opening a draft creates no task and launches no agent", async () => {
  const { client, project, screen } = await appWithProject("composer-draft-no-write");
  const anchor = await createTaskThroughApi(client, project);
  await screen.unmount();
  const second = await renderApp(client, [`/?task=${anchor.id}`]);
  const tasksBefore = client.tasks.getSnapshot().tasks.length;
  const launchesBefore = (await agentLaunches()).length;

  await ctrlShift("n");
  await expect.element(composer()).toBeVisible();
  await promptField().fill("Draft only, do not start");
  await expectPromptValue(promptField(), "Draft only, do not start");

  expect(client.tasks.getSnapshot().tasks).toHaveLength(tasksBefore);
  expect(await agentLaunches()).toHaveLength(launchesBefore);
  await second.unmount();
});

test("a cancelled picker and a failed create keep the prompt and its focus", async () => {
  const { client, project, repo, screen } = await appWithProject("composer-preserve");
  const anchor = await createTaskThroughApi(client, project);
  await screen.unmount();
  const second = await renderApp(client, [`/?task=${anchor.id}`]);

  await ctrlShift("n");
  await expect.element(promptField()).toHaveFocus();
  const prompt = "Keep this prompt through every failure";
  await promptField().fill(prompt);

  await composer()
    .getByRole("button", { name: /^Agent / })
    .click();
  await expect.element(page.getByRole("dialog", { name: "Agent and model" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect
    .element(page.getByRole("dialog", { name: "Agent and model" }))
    .not.toBeInTheDocument();
  await expectPromptValue(promptField(), prompt);
  await expect.element(promptField()).toHaveFocus();

  // A real server refusal: the project's repository disappears before a new-worktree create.
  await selectOption("Workspace Current checkout", "New worktree");
  await expect.element(branchButton("main")).toBeVisible();
  await removeDirectoryIn(repo);
  await createButton().click();
  await expect.element(composer().getByRole("alert")).toBeVisible();
  await expectPromptValue(promptField(), prompt);
  expect(client.tasks.getSnapshot().tasks.some((task) => task.prompt === prompt)).toBe(false);

  // A failure keeps the draft, but it must not trap the keyboard: focus returns to the prompt, and
  // Escape closes the composer; the project's row reopens it with the same input and error.
  await expect.element(promptField()).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(composer()).not.toBeInTheDocument();
  await draftRow(project.name).click();
  await expectPromptValue(promptField(), prompt);
  await expect.element(composer().getByRole("alert")).toBeVisible();
  await second.unmount();
});

/** Holds every `tasks.create` at the client's RPC boundary until the returned release runs. */
function holdCreates(client: CorralClient): () => void {
  const connection = client.connection;
  const tasks = connection.api.tasks;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const gatedTasks = new Proxy(tasks, {
    get(target, property, receiver) {
      if (property !== "create") return Reflect.get(target, property, receiver);
      return async (input: CreateTaskInput) => {
        await held;
        return target.create(input);
      };
    },
  });
  Object.assign(connection, {
    api: new Proxy(connection.api, {
      get(target, property, receiver) {
        return property === "tasks" ? gatedTasks : Reflect.get(target, property, receiver);
      },
    }),
  });
  return release;
}

test("a rapid double submit creates one task and shows the busy state", async () => {
  const { client, project, screen } = await appWithProject("composer-double-submit");
  const original = client.connection.api;
  const creates: CreateTaskInput[] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const gatedTasks = new Proxy(original.tasks, {
    get(target, property, receiver) {
      if (property !== "create") return Reflect.get(target, property, receiver);
      return async (input: CreateTaskInput) => {
        creates.push(input);
        await held;
        return target.create(input);
      };
    },
  });
  Object.assign(client.connection, {
    api: new Proxy(original, {
      get(target, property, receiver) {
        return property === "tasks" ? gatedTasks : Reflect.get(target, property, receiver);
      },
    }),
  });

  await newTaskButton().click();
  await chooseTaskProject(project.name);
  await expect.element(promptField()).toHaveFocus();
  const prompt = "Sent once";
  await promptField().fill(prompt);
  // Two Enter keydowns in the same task, before React can commit the busy state.
  const editor = promptField().element();
  for (let index = 0; index < 2; index += 1) {
    editor.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
  }

  expect(creates).toHaveLength(1);
  await expect.element(createButton()).toBeDisabled();
  await expect.element(createButton()).toHaveAttribute("aria-busy", "true");
  await expect.element(composer()).toHaveAttribute("aria-busy", "true");
  expect(composer().element().querySelector('[data-slot="spinner"]')).not.toBeNull();

  release();
  await vi.waitFor(() => {
    expect(client.tasks.getSnapshot().tasks.filter((task) => task.prompt === prompt)).toHaveLength(
      1,
    );
  });
  await screen.unmount();
});

test("a pending create's busy state belongs to its own draft and leaves the next one alone", async () => {
  const { client, project, screen } = await appWithProject("composer-late-create");
  const secondRepo = await createGitRepo("composer-late-create-two");
  const secondProject = await client.connection.api.projects.add({ path: secondRepo });
  await vi.waitFor(() => {
    expect(
      client.projects.getSnapshot().projects.some((each) => each.id === secondProject.id),
    ).toBe(true);
  });
  const release = holdCreates(client);

  await newTaskButton().click();
  await chooseTaskProject(project.name);
  await expect.element(promptField()).toHaveFocus();
  await promptField().fill("First draft");
  await userEvent.keyboard("{Enter}");
  await expect.element(composer()).toHaveAttribute("aria-busy", "true");

  // Escape keeps the submitting draft, and another project's draft opens with its own idle state.
  await userEvent.keyboard("{Escape}");
  await expect.element(composer()).not.toBeInTheDocument();
  await newTaskButton().click();
  await chooseTaskProject(secondProject.name);
  await expect.element(composer()).toBeVisible();
  const second = "Second draft, still mine";
  await promptField().fill(second);
  // The first create's busy state belongs to the draft that sent it, not to this one.
  await expect.element(composer()).not.toHaveAttribute("aria-busy", "true");

  release();
  // Another draft's completion lands without closing or replacing this draft, which is still
  // usable for its own create.
  await vi.waitFor(() => {
    expect(client.tasks.getSnapshot().tasks.some((task) => task.prompt === "First draft")).toBe(
      true,
    );
  });
  await createButton().click();
  await vi.waitFor(() => {
    expect(client.tasks.getSnapshot().tasks.some((task) => task.prompt === second)).toBe(true);
  });
  await screen.unmount();
});

test("an edit made while its create runs survives the completion", async () => {
  const { client, project, screen } = await appWithProject("composer-late-edit");
  const release = holdCreates(client);

  await newTaskButton().click();
  await chooseTaskProject(project.name);
  await promptField().fill("Submitted text");
  await userEvent.keyboard("{Enter}");
  await expect.element(composer()).toHaveAttribute("aria-busy", "true");
  const edited = "Edited while the create ran";
  await promptField().fill(edited);

  release();
  const created = await vi.waitFor(() => {
    const found = client.tasks.getSnapshot().tasks.find((task) => task.prompt === "Submitted text");
    if (found === undefined) throw new Error("the task is not in the store yet");
    return found;
  });
  // The edit differs from what the payload sent, so it survives as the project's draft while the
  // created task takes the view.
  await expect.element(composer()).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: new RegExp(created.title) }))
    .toHaveAttribute("aria-current", "true");
  await draftRow(project.name).click();
  await expectPromptValue(promptField(), edited);
  await screen.unmount();
});

test("an empty install reaches a scratch draft without inventing a project", async () => {
  const client = newClient();
  await connected(client);
  const screen = await renderApp(client);
  await expect.poll(() => client.projects.getSnapshot().loaded).toBe(true);

  await newTaskButton().click();
  await expect.element(projectChoice()).toBeVisible();
  await page.getByRole("option", { name: "No project" }).click();
  await expect.element(composer()).toBeVisible();
  await expect.element(projectButton()).toHaveTextContent("No project");
  await screen.unmount();
});

test("Settings opens the existing screen over the shell and returns to the draft", async () => {
  const { project, screen } = await appWithProject("composer-settings");
  await openProjectDraft(project);
  await promptField().fill("Keep this across Settings");
  await page.getByRole("button", { name: "Settings" }).click();
  await expect.element(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
  await page.getByRole("button", { name: "Close settings" }).click();
  await expect.element(composer()).toBeVisible();
  await expectPromptValue(promptField(), "Keep this across Settings");
  await screen.unmount();
});

test("a disabled instance is filtered from new choices and invalidates the current pick", async () => {
  await writeConfig({ tasks: { agent: "pi" }, agents: { pi: { enabled: true } } });
  const { client, project, screen } = await appWithProject("composer-disabled-instance");
  await expect.poll(() => client.config.getSnapshot().config.tasks.agent.value).toBe("pi");

  await openProjectDraft(project);
  await expect.element(composer()).toBeVisible();
  await composer()
    .getByRole("button", { name: /^Agent Pi/ })
    .click();
  const rail = page.getByRole("radiogroup", { name: "Instances" });
  await expect.element(rail.getByRole("radio", { name: "Pi" })).toBeChecked();
  await userEvent.keyboard("{Escape}");

  await writeConfig({ tasks: { agent: "pi" }, agents: { pi: { enabled: false } } });
  await expect.poll(() => client.config.getSnapshot().config.agents.pi.enabled.value).toBe(false);
  await expect
    .element(composer().getByRole("alert"))
    .toHaveTextContent("The pi agent is disabled in the config file. Choose another agent.");

  await promptField().fill("This cannot start the disabled agent");
  await expect.element(createButton()).toBeDisabled();
  await composer()
    .getByRole("button", { name: /^Agent Pi/ })
    .click();
  await expect
    .element(page.getByRole("radiogroup", { name: "Instances" }).getByRole("radio", { name: "Pi" }))
    .not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  await screen.unmount();
});

test("typing @chat att searches the project workspace and inserts an inline chip without creating", async () => {
  const { client, project, screen } = await appWithProject("composer-file-search", [], {
    "apps/web/src/modules/chat/chat-attachments.tsx": "export {};\n",
    "apps/web/src/modules/chat/chat-prompt.tsx": "export {};\n",
    "docs/notes.md": "# notes\n",
  });
  await openProjectDraft(project);
  const field = promptField();
  await expect.element(field).toHaveFocus();
  await userEvent.keyboard("@chat att");

  const menu = page.getByRole("listbox", { name: "Files" });
  await expect.element(menu).toBeVisible();
  const option = menu.getByRole("option", { name: "chat-attachments.tsx" });
  await expect.element(option).toBeVisible();
  await expect.element(option).toMatchTextContent("apps/web/src/modules/chat");

  await userEvent.keyboard("{Enter}");
  await expect.element(menu).not.toBeInTheDocument();
  await expectPromptValue(
    field,
    "[chat-attachments.tsx](apps/web/src/modules/chat/chat-attachments.tsx) ",
  );
  expect(field.element().querySelector('[data-prompt-chip="file"]')?.textContent).toBe(
    "chat-attachments.tsx",
  );
  expect(client.tasks.getSnapshot().tasks).toHaveLength(0);
  await expect.element(composer()).toBeVisible();
  await screen.unmount();
});

test("Tab accepts a file result and Escape closes only the autocomplete menu", async () => {
  const { client, project, screen } = await appWithProject("composer-file-tab", [], {
    "apps/web/src/modules/chat/chat-attachments.tsx": "export {};\n",
  });
  await openProjectDraft(project);
  const field = promptField();
  await expect.element(field).toHaveFocus();
  await field.fill("@chatt");

  const menu = page.getByRole("listbox", { name: "Files" });
  await expect.element(menu).toBeVisible();
  await userEvent.keyboard("{Tab}");
  await expect.element(menu).not.toBeInTheDocument();
  await expectPromptValue(
    field,
    "[chat-attachments.tsx](apps/web/src/modules/chat/chat-attachments.tsx) ",
  );
  await expect.element(composer()).toBeVisible();

  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}{Backspace}");
  await expectPromptValue(field, "");
  await userEvent.keyboard("@chatt");
  await expect.element(menu).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(menu).not.toBeInTheDocument();
  await expect.element(composer()).toBeVisible();
  await expectPromptValue(field, "@chatt");
  expect(client.tasks.getSnapshot().tasks).toHaveLength(0);
  await screen.unmount();
});

test("a scratch task does not call files.search for @", async () => {
  const { client, screen } = await appWithProject("composer-file-scratch");
  const original = client.connection.api;
  const search = vi.fn<typeof original.files.search>(original.files.search.bind(original.files));
  const api = new Proxy(original, {
    get(target, property, receiver) {
      if (property !== "files") return Reflect.get(target, property, receiver);
      const files: object = Reflect.get(target, property, receiver);
      return new Proxy(files, {
        get(fileTarget, fileProperty, fileReceiver) {
          if (fileProperty === "search") return search;
          return Reflect.get(fileTarget, fileProperty, fileReceiver);
        },
      });
    },
  });
  Object.defineProperty(client.connection, "api", { value: api, configurable: true });

  await ctrlAlt("n");
  await expect.element(composer()).toBeVisible();
  await expect.element(projectButton()).toHaveTextContent("No project");
  const field = promptField();
  await field.click();
  await userEvent.keyboard("@chatt");
  await new Promise((resolve) => setTimeout(resolve, 200));
  await expect.element(page.getByRole("listbox", { name: "Files" })).not.toBeInTheDocument();
  expect(search).not.toHaveBeenCalled();
  await screen.unmount();
});

test("a server without files.search.v1 keeps @ inactive in the new task composer", async () => {
  const { client, project, screen } = await appWithProject("composer-file-no-feature", [], {
    "apps/web/src/modules/chat/chat-attachments.tsx": "export {};\n",
  });
  const info = await client.connection.api.server.info();
  const original = client.connection.api;
  const search = vi.fn<typeof original.files.search>(original.files.search.bind(original.files));
  const api = new Proxy(original, {
    get(target, property, receiver) {
      if (property === "server") {
        const server: object = Reflect.get(target, property, receiver);
        return new Proxy(server, {
          get(targetServer, serverProperty, serverReceiver) {
            if (serverProperty === "info")
              return async () => ({
                ...info,
                features: info.features.filter((feature) => feature !== "files.search.v1"),
              });
            return Reflect.get(targetServer, serverProperty, serverReceiver);
          },
        });
      }
      if (property === "files") {
        const files: object = Reflect.get(target, property, receiver);
        return new Proxy(files, {
          get(fileTarget, fileProperty, fileReceiver) {
            if (fileProperty === "search") return search;
            return Reflect.get(fileTarget, fileProperty, fileReceiver);
          },
        });
      }
      return Reflect.get(target, property, receiver);
    },
  });
  Object.defineProperty(client.connection, "api", { value: api, configurable: true });

  await openProjectDraft(project);
  const field = promptField();
  await expect.element(field).toHaveFocus();
  await userEvent.keyboard("@chatt");
  await new Promise((resolve) => setTimeout(resolve, 200));
  await expect.element(page.getByRole("listbox", { name: "Files" })).not.toBeInTheDocument();
  expect(search).not.toHaveBeenCalled();
  await screen.unmount();
});

test("a stale profile selection keeps the draft and needs an explicit reselect before create", async () => {
  await writeConfig({
    tasks: { agent: "claude" },
    profiles: {
      "claude-gateway": { name: "Claude gateway", agent: "claude", model: "claude-sonnet-4-5" },
    },
  });
  const { client, project, screen } = await appWithProject("composer-stale-profile");
  await expect
    .poll(() =>
      client.config.getSnapshot().profiles.find((profile) => profile.id === "claude-gateway"),
    )
    .toBeDefined();

  await openProjectDraft(project);
  await expect.element(composer()).toBeVisible();
  const prompt = "Keep this draft through the profile change";
  await promptField().fill(prompt);

  await composer()
    .getByRole("button", { name: /^Agent / })
    .click();
  await expect.element(agentPicker()).toBeVisible();
  await agentPicker().getByRole("radio", { name: "Claude gateway" }).click();
  // The rail browses; the profile's own configured model commits it in the center column.
  const profileModel = agentPicker().getByRole("option", { name: /claude-sonnet-4-5/ });
  await expect.element(profileModel).toBeVisible();
  await profileModel.click();
  await expect.element(agentPicker()).not.toBeInTheDocument();
  await expect.element(createButton()).toBeEnabled();
  const agentButton = () => composer().getByRole("button", { name: /^Agent Claude gateway/ });

  const revision = () =>
    client.config.getSnapshot().profiles.find((profile) => profile.id === "claude-gateway")
      ?.revision;
  const before = revision();
  await writeConfig({
    tasks: { agent: "claude" },
    profiles: {
      "claude-gateway": { name: "Claude gateway", agent: "claude", model: "claude-haiku-4" },
    },
  });
  await vi.waitFor(() => expect(revision()).not.toBe(before));

  // The pinned selection still names the reviewed model; create refuses it in place.
  await expect
    .element(composer().getByRole("button", { name: "Agent Claude gateway · claude-sonnet-4-5" }))
    .toBeVisible();
  await expect
    .element(composer().getByRole("alert"))
    .toHaveTextContent(
      'The profile "Claude gateway" changed on the server. Review it and choose it again.',
    );
  await expect.element(createButton()).toBeDisabled();
  await expectPromptValue(promptField(), prompt);
  expect(client.tasks.getSnapshot().tasks).toHaveLength(0);

  // Only an explicit reselect accepts the new revision, and the draft stays as it was.
  await agentButton().click();
  await expect.element(agentPicker()).toBeVisible();
  await agentPicker().getByRole("radio", { name: "Claude gateway" }).click();
  // The rail browses; the profile's changed configured model commits it explicitly.
  const reselectedModel = agentPicker().getByRole("option", { name: /claude-haiku-4/ });
  await expect.element(reselectedModel).toBeVisible();
  await reselectedModel.click();
  await expect.element(agentPicker()).not.toBeInTheDocument();
  await expect
    .element(composer().getByRole("button", { name: "Agent Claude gateway · claude-haiku-4" }))
    .toBeVisible();
  await expect.element(composer().getByRole("alert")).not.toBeInTheDocument();
  await expect.element(createButton()).toBeEnabled();
  await expectPromptValue(promptField(), prompt);

  await createButton().click();
  const task = await vi.waitFor(() => {
    const found = client.tasks.getSnapshot().tasks.find((candidate) => candidate.prompt === prompt);
    if (found === undefined) throw new Error("the task is not in the store yet");
    return found;
  });
  const session = await vi.waitFor(() => {
    const found = client.sessions
      .getSnapshot()
      .sessions.find((candidate) => candidate.id === task.primarySessionId);
    if (found === undefined) throw new Error("the primary session is not in the store yet");
    return found;
  });
  expect(session.launch).toMatchObject({
    profile: { id: "claude-gateway" },
    model: "claude-haiku-4",
  });
  await screen.unmount();
});
