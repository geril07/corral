import type { CorralClient } from "@corral/client/corral-client";
import type { CreateTaskInput, Project } from "@corral/protocol/rpc";
import { beforeEach, expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { createGitRepo } from "../../../test/git-repo.ts";
import { openCodeJournal } from "../../../test/fake-agents.ts";
import { prefixThen, realServerClients } from "../../../test/real-client.ts";
import { renderApp } from "../../../test/render-app.tsx";
import { recordOf } from "./json-record.ts";
import { SERVER_SCOPED_KEYS } from "../../common/storage-keys.ts";
import { newTaskDraft, serializeDrafts } from "./task-drafts.ts";
import { DRAFT_STORAGE_NOTICE } from "./use-task-drafts.ts";

const { newClient } = realServerClients();

const composer = () => page.getByRole("form", { name: "New task" });
const promptField = () => composer().getByRole("textbox", { name: "Prompt" });
const createButton = () => composer().getByRole("button", { name: /Create task|Creating task/ });
const projectChoice = () => page.getByRole("dialog", { name: "New task" });
const newTaskButton = () => page.getByRole("button", { name: "New task" });
const projectButton = () => composer().getByRole("button", { name: /^Project / });
const draftsSection = () => page.getByRole("region", { name: "Drafts" });
const draftsList = () => page.getByRole("list", { name: "Drafts" });
const draftRows = () => draftsList().element().querySelectorAll("[data-draft-id]");
const draftRow = (projectName: string) =>
  page.getByRole("button", { name: `Unsent draft: ${projectName}` });
const discardItem = () => page.getByRole("menuitem", { name: "Discard draft" });

/** Drafts are device-local, so every test starts from an empty store on the shared page. */
beforeEach(() => window.localStorage.removeItem(SERVER_SCOPED_KEYS.taskDrafts));

async function appWithProjects(names: readonly string[]) {
  const client = newClient();
  await expect.poll(() => client.connection.state.getSnapshot().status).toBe("connected");
  const projects = await Promise.all(
    names.map(async (name) =>
      client.connection.api.projects.add({ path: await createGitRepo(name) }),
    ),
  );
  const screen = await renderApp(client);
  await expect.poll(() => client.projects.getSnapshot().loaded).toBe(true);
  await expect.poll(() => client.tasks.getSnapshot().loaded).toBe(true);
  return { client, projects, screen };
}

async function chooseProject(project: Project) {
  await expect.element(projectChoice()).toBeVisible();
  await page.getByRole("option", { name: project.name, exact: true }).click();
  await expect.element(projectChoice()).not.toBeInTheDocument();
}

async function startNewTaskIn(project: Project) {
  await newTaskButton().click();
  await chooseProject(project);
  await expect.element(promptField()).toHaveFocus();
}

async function startNoProjectDraft() {
  await newTaskButton().click();
  await expect.element(projectChoice()).toBeVisible();
  await page.getByRole("option", { name: "No project", exact: true }).click();
  await expect.element(promptField()).toHaveFocus();
}

async function seedClosedDraft(project: Project) {
  await startNewTaskIn(project);
  await promptField().fill(`${project.name} draft`);
  await userEvent.keyboard("{Escape}");
}

async function discardDraft(projectName: string) {
  await draftRow(projectName).click({ button: "right" });
  await discardItem().click();
}

function storedDrafts(): unknown[] {
  const raw = window.localStorage.getItem(SERVER_SCOPED_KEYS.taskDrafts);
  if (raw === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const drafts = recordOf(parsed)?.["drafts"];
  return Array.isArray(drafts) ? drafts : [];
}

/** The hover action inside one draft card, not the copy in a neighbouring row. */
function discardButtonFor(projectName: string): HTMLButtonElement {
  const card = draftRow(projectName).element().closest(".visual-task-card");
  const button = card?.querySelector<HTMLButtonElement>('button[aria-label="Discard draft"]');
  if (button === null || button === undefined)
    throw new Error(`no discard button for ${projectName}`);
  return button;
}

test("typing survives closing the composer and a reload", async () => {
  const { projects, screen } = await appWithProjects(["drafts-reload"]);
  const project = projects[0]!;
  const prompt = "Keep the parser fix across a reload";

  await startNewTaskIn(project);
  await promptField().fill(prompt);
  // A composer choice rides along with the text.
  await page.getByRole("combobox", { name: "Workspace Current checkout" }).click();
  await page.getByRole("option", { name: "New worktree" }).click();
  await expect.element(page.getByRole("combobox", { name: "Base branch main" })).toBeVisible();

  // Escape leaves the draft behind; the page then reloads from this device's storage.
  await userEvent.keyboard("{Escape}");
  await expect.element(composer()).not.toBeInTheDocument();
  await expect.element(draftRow(project.name)).toBeVisible();
  await screen.unmount();

  const reloaded = newClient();
  const second = await renderApp(reloaded, ["/"]);
  await expect.poll(() => reloaded.projects.getSnapshot().loaded).toBe(true);
  await expect.element(draftRow(project.name)).toBeVisible();
  await draftRow(project.name).click();
  await expect.element(promptField()).toHaveValue(prompt);
  await expect.element(promptField()).toHaveFocus();
  await expect.element(projectButton()).toHaveTextContent(project.name);
  await expect.element(page.getByRole("combobox", { name: "Base branch main" })).toBeVisible();
  await second.unmount();
});

test("a reloaded OpenCode draft sends the same model and named variant to the first prompt", async () => {
  const { projects, screen } = await appWithProjects(["drafts-opencode-choice"]);
  const project = projects[0]!;
  const prompt = "OpenCode draft choice";

  await startNewTaskIn(project);
  await page.getByRole("button", { name: /^Agent / }).click();
  const firstPicker = page.getByRole("dialog", { name: "Agent and model" });
  await firstPicker.getByRole("radio", { name: "opencode", exact: true }).click();
  await vi.waitFor(() => expect(firstPicker.element().textContent).toContain("Stub Model"));
  await firstPicker.getByRole("option", { name: /Stub Model/ }).click();
  await expect.element(firstPicker).not.toBeInTheDocument();

  await page.getByRole("button", { name: /^Agent / }).click();
  const secondPicker = page.getByRole("dialog", { name: "Agent and model" });
  await secondPicker.getByRole("button", { name: "high", exact: true }).click();
  await expect.element(page.getByRole("button", { name: "Variant high" })).toBeVisible();
  await promptField().fill(prompt);
  await expect.element(page.getByRole("button", { name: /Agent opencode/ })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(composer()).not.toBeInTheDocument();
  await screen.unmount();

  const reloaded = newClient();
  const second = await renderApp(reloaded, ["/"]);
  await expect.poll(() => reloaded.projects.getSnapshot().loaded).toBe(true);
  await draftRow(project.name).click();
  await expect.element(promptField()).toHaveValue(prompt);
  await expect.element(page.getByRole("button", { name: "Variant high" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: /Agent opencode/ })).toBeVisible();
  await userEvent.keyboard("{Enter}");

  const task = await vi.waitFor(() => {
    const found = reloaded.tasks.getSnapshot().tasks.find((entry) => entry.title === prompt);
    if (found === undefined) throw new Error("the task has not been created yet");
    return found;
  });
  const session = reloaded.sessions
    .getSnapshot()
    .sessions.find((entry) => entry.id === task.primarySessionId);
  expect(session?.launch?.expectedModel).toEqual({ provider: "stub", id: "stub-model" });

  await vi.waitFor(async () => {
    const entries = await openCodeJournal();
    const switched = entries.find((entry) => {
      const record = recordOf(entry);
      return record?.["action"] === "model-switch" && record["tui"] !== true;
    });
    expect(recordOf(switched)?.["model"]).toMatchObject({
      id: "stub-model",
      providerID: "stub",
      variant: "high",
    });
    expect(
      entries.filter((entry) => {
        const record = recordOf(entry);
        return record?.["action"] === "prompt" && record["text"] === prompt;
      }),
    ).toHaveLength(1);
  });
  await second.unmount();
});

test("New task returns to the project's draft instead of opening a second one", async () => {
  const { projects, screen } = await appWithProjects(["drafts-reuse"]);
  const project = projects[0]!;
  const prompt = "Only draft for this project";

  await startNewTaskIn(project);
  await promptField().fill(prompt);
  await expect.element(draftRow(project.name)).toHaveAttribute("aria-current", "true");

  await userEvent.keyboard("{Escape}");
  await expect.element(composer()).not.toBeInTheDocument();
  await expect.element(draftRow(project.name)).not.toHaveAttribute("aria-current", "true");
  await startNewTaskIn(project);
  await expect.element(promptField()).toHaveValue(prompt);
  expect(draftRows()).toHaveLength(1);
  await expect.element(draftRow(project.name)).toHaveAttribute("aria-current", "true");
  await screen.unmount();
});

test("each project keeps its own draft and row", async () => {
  const { projects, screen } = await appWithProjects(["drafts-alpha", "drafts-beta"]);
  const alpha = projects[0]!;
  const beta = projects[1]!;

  await startNewTaskIn(alpha);
  await promptField().fill("Alpha draft");
  await userEvent.keyboard("{Escape}");
  await expect.element(composer()).not.toBeInTheDocument();
  await startNewTaskIn(beta);
  await expect.element(promptField()).toHaveValue("");
  await promptField().fill("Beta draft");
  expect(draftRows()).toHaveLength(2);

  await draftRow(alpha.name).click();
  await expect.element(promptField()).toHaveValue("Alpha draft");
  await expect.element(projectButton()).toHaveTextContent(alpha.name);
  await expect.element(draftRow(alpha.name)).toHaveAttribute("aria-current", "true");
  await draftRow(beta.name).click();
  await expect.element(promptField()).toHaveValue("Beta draft");
  await expect.element(projectButton()).toHaveTextContent(beta.name);
  await screen.unmount();
});

test("a create clears only the draft it sent and opens the task", async () => {
  const { client, projects, screen } = await appWithProjects([
    "drafts-create-a",
    "drafts-create-b",
  ]);
  const alpha = projects[0]!;
  const beta = projects[1]!;

  await startNewTaskIn(alpha);
  await promptField().fill("Create from alpha");
  await userEvent.keyboard("{Escape}");
  await startNewTaskIn(beta);
  await promptField().fill("Beta draft, not sent");

  // Back to the first draft and send it.
  await draftRow(alpha.name).click();
  await expect.element(promptField()).toHaveValue("Create from alpha");
  await createButton().click();
  const task = await vi.waitFor(() => {
    const found = client.tasks
      .getSnapshot()
      .tasks.find((candidate) => candidate.prompt === "Create from alpha");
    if (found === undefined) throw new Error("the task is not in the store yet");
    return found;
  });

  // Successful creation opens the task, and the draft it consumed leaves the sidebar.
  await expect.element(page.getByRole("tablist", { name: "Sessions" })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: new RegExp(task.title) }))
    .toHaveAttribute("aria-current", "true");
  await expect.element(draftRow(alpha.name)).not.toBeInTheDocument();
  await expect.element(draftRow(beta.name)).toBeVisible();

  // The other project's draft kept its text.
  await draftRow(beta.name).click();
  await expect.element(promptField()).toHaveValue("Beta draft, not sent");
  await screen.unmount();
});

test("a blank composer adds no row, whether it is blank from the start or typed and cleared", async () => {
  const { projects, screen } = await appWithProjects(["drafts-empty"]);

  await startNewTaskIn(projects[0]!);
  await expect.element(composer()).toBeVisible();
  await expect.element(draftsSection()).not.toBeInTheDocument();
  await promptField().fill("Typed, then taken back");
  await expect.element(draftRow(projects[0]!.name)).toBeVisible();
  await promptField().fill("");
  await expect.element(draftsSection()).not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  await screen.unmount();

  expect(storedDrafts()).toHaveLength(0);
});

test("a draft with no project still gets a sidebar row", async () => {
  const { screen } = await appWithProjects(["drafts-scratch"]);

  await startNoProjectDraft();
  await promptField().fill("Scratch draft");
  await expect.element(draftRow("No project")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await draftRow("No project").click();
  await expect.element(promptField()).toHaveValue("Scratch draft");
  await expect.element(projectButton()).toHaveTextContent("No project");
  await screen.unmount();
});

test("a corrupt draft record is ignored", async () => {
  window.localStorage.setItem(SERVER_SCOPED_KEYS.taskDrafts, "{not json");
  const { projects, screen } = await appWithProjects(["drafts-corrupt"]);

  await startNewTaskIn(projects[0]!);
  await expect.element(promptField()).toHaveValue("");
  await promptField().fill("Typing still works");
  await expect.element(promptField()).toHaveValue("Typing still works");
  await screen.unmount();

  // A record written by another version is not read as this version's either.
  window.localStorage.setItem(
    SERVER_SCOPED_KEYS.taskDrafts,
    JSON.stringify({
      version: 2,
      drafts: [{ id: "future", composer: { projectId: null, prompt: "from the future" } }],
    }),
  );
  const reloaded = newClient();
  const second = await renderApp(reloaded, ["/"]);
  await expect.poll(() => reloaded.projects.getSnapshot().loaded).toBe(true);
  await startNewTaskIn(projects[0]!);
  await expect.element(promptField()).toHaveValue("");
  await second.unmount();
});

const noticeMessage = () => page.getByText("Discarded", { exact: true });
const undoButton = () => page.getByRole("button", { name: "Undo" });
const dismissNotice = () => page.getByRole("button", { name: "Dismiss notification" });
const storageWarning = () => page.getByRole("alert").filter({ hasText: DRAFT_STORAGE_NOTICE });

test("Escape keeps the draft while the row menu discards it with an Undo", async () => {
  const { projects, screen } = await appWithProjects(["drafts-close"]);
  const project = projects[0]!;
  const prompt = "Keep me on Escape";

  await startNewTaskIn(project);
  await promptField().fill(prompt);
  await userEvent.keyboard("{Escape}");
  await expect.element(composer()).not.toBeInTheDocument();
  await expect.element(draftRow(project.name)).toBeVisible();
  // Escape keeps the draft and says nothing; there is no undo to dismiss.
  await expect.element(undoButton()).not.toBeInTheDocument();

  await discardDraft(project.name);
  await expect.element(draftRow(project.name)).not.toBeInTheDocument();
  await expect.element(noticeMessage()).toBeVisible();
  await undoButton().click();
  // Undo restores the row without taking the view.
  await expect.element(composer()).not.toBeInTheDocument();
  await expect.element(draftRow(project.name)).toBeVisible();
  await expect.element(undoButton()).not.toBeInTheDocument();
  await draftRow(project.name).click();
  await expect.element(promptField()).toHaveValue(prompt);

  // The row's own hover action is the same discard, and the notice is dismissible without undo.
  await promptField().fill("Close with the button");
  await userEvent.hover(draftRow(project.name));
  await page.getByRole("button", { name: "Discard draft" }).click();
  await expect.element(composer()).not.toBeInTheDocument();
  await expect.element(noticeMessage()).toBeVisible();
  await dismissNotice().click();
  await expect.element(undoButton()).not.toBeInTheDocument();
  await expect.element(draftRow(project.name)).not.toBeInTheDocument();
  await screen.unmount();
});

test("discarding two drafts keeps one undo, for the last discard", async () => {
  const { projects, screen } = await appWithProjects(["drafts-undo-a", "drafts-undo-b"]);
  const alpha = projects[0]!;
  const beta = projects[1]!;

  await startNewTaskIn(alpha);
  await promptField().fill("Alpha draft");
  await userEvent.keyboard("{Escape}");
  await startNewTaskIn(beta);
  await promptField().fill("Beta draft");

  // Discarding a background draft keeps the open composer where it is.
  await discardDraft(alpha.name);
  await expect.element(promptField()).toHaveValue("Beta draft");
  await expect.element(undoButton()).toBeVisible();
  expect(undoButton().elements()).toHaveLength(1);

  // The second discard replaces the first undo instead of stacking one behind it.
  await discardDraft(beta.name);
  await expect.element(composer()).not.toBeInTheDocument();
  expect(undoButton().elements()).toHaveLength(1);
  await undoButton().click();

  // Only beta's draft comes back; alpha's undo was replaced and is gone.
  await expect.element(draftRow(beta.name)).toBeVisible();
  await expect.element(draftRow(alpha.name)).not.toBeInTheDocument();
  await draftRow(beta.name).click();
  await expect.element(promptField()).toHaveValue("Beta draft");
  await screen.unmount();
});

test("the discard notice's Undo is a keyboard-reachable button", async () => {
  const { projects, screen } = await appWithProjects(["drafts-undo-keyboard"]);
  const project = projects[0]!;
  const prompt = "Undo with the keyboard";

  await startNewTaskIn(project);
  await promptField().fill(prompt);
  await discardDraft(project.name);
  await expect.element(composer()).not.toBeInTheDocument();

  const undo = undoButton().element();
  expect(undo.tabIndex).toBe(0);
  undo.focus();
  await expect.element(undoButton()).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(draftRow(project.name)).toBeVisible();
  await draftRow(project.name).click();
  await expect.element(promptField()).toHaveValue(prompt);
  await screen.unmount();
});

test("discarding a background draft with its row action keeps the keyboard in the drafts", async () => {
  const { projects, screen } = await appWithProjects([
    "drafts-focus-x-a",
    "drafts-focus-x-b",
    "drafts-focus-x-c",
  ]);
  const alpha = projects[0]!;
  const beta = projects[1]!;
  const gamma = projects[2]!;
  await seedClosedDraft(alpha);
  await seedClosedDraft(beta);
  await seedClosedDraft(gamma);

  // The X belongs to one row; its removal hands the keyboard to the next surviving draft rather
  // than dropping it to the page.
  await userEvent.hover(draftRow(alpha.name));
  await userEvent.click(discardButtonFor(alpha.name));
  await expect.element(draftRow(alpha.name)).not.toBeInTheDocument();
  await expect.element(draftRow(beta.name)).toHaveFocus();
  await screen.unmount();
});

test("discarding the open draft from its keyboard menu closes it and focuses a surviving draft", async () => {
  const { projects, screen } = await appWithProjects([
    "drafts-focus-menu-a",
    "drafts-focus-menu-b",
  ]);
  const alpha = projects[0]!;
  const beta = projects[1]!;
  await startNewTaskIn(alpha);
  await promptField().fill("Alpha draft");
  await userEvent.keyboard("{Escape}");
  await startNewTaskIn(beta);
  await promptField().fill("Beta draft");
  await expect.element(composer()).toBeVisible();

  draftRow(beta.name).element().focus();
  await userEvent.keyboard("{Shift>}{F10}{/Shift}");
  await expect.element(page.getByRole("menu")).toBeVisible();
  await userEvent.keyboard("{ArrowDown}");
  await userEvent.keyboard("{Enter}");

  await expect.element(composer()).not.toBeInTheDocument();
  await expect.element(draftRow(beta.name)).not.toBeInTheDocument();
  await expect.element(draftRow(alpha.name)).toHaveFocus();
  await screen.unmount();
});

test("switching to a project whose draft has text opens that draft and keeps both", async () => {
  const { projects, screen } = await appWithProjects(["drafts-switch-a", "drafts-switch-b"]);
  const alpha = projects[0]!;
  const beta = projects[1]!;

  await startNewTaskIn(alpha);
  await promptField().fill("Alpha draft");
  await userEvent.keyboard("{Escape}");
  await startNewTaskIn(beta);
  await promptField().fill("Beta draft");

  // Alpha's draft has text, so beta's cannot take the project: the composer opens alpha's draft
  // and beta's keeps its own row and text.
  await projectButton().click();
  await chooseProject(alpha);

  expect(draftRows()).toHaveLength(2);
  await expect.element(draftRow(alpha.name)).toHaveAttribute("aria-current", "true");
  await expect.element(promptField()).toHaveValue("Alpha draft");
  await expect.element(projectButton()).toHaveTextContent(alpha.name);

  await draftRow(beta.name).click();
  await expect.element(promptField()).toHaveValue("Beta draft");
  await expect.element(projectButton()).toHaveTextContent(beta.name);

  // New task for alpha returns that one draft instead of opening a second.
  await userEvent.keyboard("{Escape}");
  await startNewTaskIn(alpha);
  expect(draftRows()).toHaveLength(2);
  await expect.element(promptField()).toHaveValue("Alpha draft");
  await screen.unmount();
});

test("switching to a project whose draft is empty moves the draft there", async () => {
  const { projects, screen } = await appWithProjects([
    "drafts-merge-a",
    "drafts-merge-b",
    "drafts-merge-c",
  ]);
  const beta = projects[1]!;
  const gamma = projects[2]!;

  // Gamma has a draft with nothing typed, so it has nothing to lose.
  await startNewTaskIn(gamma);
  await userEvent.keyboard("{Escape}");
  await startNewTaskIn(beta);
  await promptField().fill("Beta draft");

  await projectButton().click();
  await chooseProject(gamma);

  expect(draftRows()).toHaveLength(1);
  await expect.element(draftRow(gamma.name)).toHaveAttribute("aria-current", "true");
  await expect.element(promptField()).toHaveValue("Beta draft");
  await expect.element(projectButton()).toHaveTextContent(gamma.name);
  await expect.element(draftRow(beta.name)).not.toBeInTheDocument();
  await screen.unmount();
});

test("a draft row opens by keyboard and identifies its project", async () => {
  const { projects, screen } = await appWithProjects(["drafts-keyboard-a", "drafts-keyboard-b"]);
  const alpha = projects[0]!;
  const beta = projects[1]!;

  await startNewTaskIn(alpha);
  await promptField().fill("Alpha draft");
  await userEvent.keyboard("{Escape}");
  await startNewTaskIn(beta);
  await promptField().fill("Beta draft");
  await userEvent.keyboard("{Escape}");

  expect(draftRows()).toHaveLength(2);
  await expect.element(draftRow(alpha.name)).toMatchTextContent(alpha.name);
  await expect.element(draftRow(beta.name)).toMatchTextContent(beta.name);

  draftRow(alpha.name).element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(promptField()).toHaveValue("Alpha draft");
  await expect.element(promptField()).toHaveFocus();
  await screen.unmount();
});

test("the old draft close and number chords no longer touch drafts", async () => {
  const { projects, screen } = await appWithProjects(["drafts-chords"]);
  const project = projects[0]!;

  await startNewTaskIn(project);
  await promptField().fill("Still a draft after the chord");
  // The close chord belonged to the draft's tab; the composer now ignores it.
  await prefixThen("q");
  await expect.element(composer()).toBeVisible();
  await expect.element(promptField()).toHaveValue("Still a draft after the chord");

  await userEvent.keyboard("{Escape}");
  // A numbered chord cannot reopen a draft either; the row is opened by its own control.
  await prefixThen("1");
  await expect.element(composer()).not.toBeInTheDocument();
  await expect.element(draftRow(project.name)).toBeVisible();
  await screen.unmount();
});

test("closing the composer returns focus to the selected task tab", async () => {
  const { projects, screen } = await appWithProjects(["drafts-focus"]);
  const project = projects[0]!;

  await startNewTaskIn(project);
  await promptField().fill("A task with a session");
  await createButton().click();
  const sessions = page.getByRole("tablist", { name: "Sessions" });
  await expect.element(sessions).toBeVisible();
  const selectedTab = sessions.getByRole("tab", { selected: true });
  await expect.element(selectedTab).toBeVisible();

  await startNewTaskIn(project);
  await expect.element(promptField()).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(composer()).not.toBeInTheDocument();
  await expect.element(selectedTab).toHaveFocus();
  await screen.unmount();
});

test("typing is written after the debounce, not on the keystroke", async () => {
  const { projects, screen } = await appWithProjects(["drafts-debounce"]);
  const original = window.localStorage.setItem.bind(window.localStorage);
  const writes: number[] = [];
  const setItem = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation((key: string, value: string) => {
      if (key === SERVER_SCOPED_KEYS.taskDrafts) writes.push(performance.now());
      original(key, value);
    });
  try {
    await startNewTaskIn(projects[0]!);
    const started = performance.now();
    await promptField().fill("Wait for the debounce");
    const written = await vi.waitFor(() => {
      const at = writes.find((time) => time >= started);
      if (at === undefined) throw new Error("the draft is not written yet");
      return at;
    });
    // A literal floor, not the imported delay: shrinking the debounce to zero cannot keep this
    // green. The write happens before the unmount the other tests end with.
    expect(written - started).toBeGreaterThanOrEqual(250);
    expect(writes.filter((time) => time >= started)).toHaveLength(1);
  } finally {
    setItem.mockRestore();
  }
  await screen.unmount();
});

test("closing a window that never edited writes nothing", async () => {
  const { screen } = await appWithProjects(["drafts-idle"]);
  const setItem = vi.spyOn(Storage.prototype, "setItem");
  await screen.unmount();
  const writes = setItem.mock.calls.filter(([key]) => key === SERVER_SCOPED_KEYS.taskDrafts);
  setItem.mockRestore();
  // An idle window's empty snapshot must not replace the record another window typed into.
  expect(writes).toHaveLength(0);
});

test("opening New task without typing writes nothing", async () => {
  const { projects, screen } = await appWithProjects(["drafts-empty-open"]);
  const setItem = vi.spyOn(Storage.prototype, "setItem");
  await startNewTaskIn(projects[0]!);
  await screen.unmount();
  const writes = setItem.mock.calls.filter(([key]) => key === SERVER_SCOPED_KEYS.taskDrafts);
  setItem.mockRestore();
  // An empty draft is not part of the record, so opening one must not schedule a write of the
  // older snapshot this window mounted with.
  expect(writes).toHaveLength(0);
});

test("closing right after typing flushes the draft", async () => {
  const { projects, screen } = await appWithProjects(["drafts-flush"]);
  const setItem = vi.spyOn(Storage.prototype, "setItem");
  const writes = () =>
    setItem.mock.calls.filter(([key]) => key === SERVER_SCOPED_KEYS.taskDrafts).length;
  const prompt = "Flush me on close";
  await startNewTaskIn(projects[0]!);
  await promptField().fill(prompt);
  // The debounce has not run yet: the close is what writes the record.
  const before = writes();
  await screen.unmount();
  const after = writes();
  setItem.mockRestore();
  expect(before).toBe(0);
  expect(after).toBe(1);
  expect(storedDrafts()).toHaveLength(1);
  expect(recordOf(recordOf(storedDrafts()[0])?.["composer"])?.["prompt"]).toBe(prompt);
});

test("a page that could not read the record writes nothing", async () => {
  const original = window.localStorage.getItem.bind(window.localStorage);
  const getItem = vi.spyOn(Storage.prototype, "getItem").mockImplementation((key: string) => {
    if (key === SERVER_SCOPED_KEYS.taskDrafts) throw new DOMException("Denied", "SecurityError");
    return original(key);
  });
  try {
    const { projects, screen } = await appWithProjects(["drafts-unreadable"]);
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    await startNewTaskIn(projects[0]!);
    await promptField().fill("Typed but the record was unreadable");
    // The debounce window passes without a write, and the close writes nothing either.
    await new Promise((resolve) => setTimeout(resolve, 400));
    await screen.unmount();
    const writes = setItem.mock.calls.filter(([key]) => key === SERVER_SCOPED_KEYS.taskDrafts);
    setItem.mockRestore();
    expect(writes).toHaveLength(0);
  } finally {
    getItem.mockRestore();
  }
});

test("a refused write says so and keeps the draft in the page", async () => {
  const { projects, screen } = await appWithProjects(["drafts-quota"]);
  const original = window.localStorage.setItem.bind(window.localStorage);
  let refusing = true;
  const setItem = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation((key: string, value: string) => {
      if (refusing && key === SERVER_SCOPED_KEYS.taskDrafts)
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      original(key, value);
    });
  try {
    await startNewTaskIn(projects[0]!);
    await promptField().fill("Too big for this device");
    await expect.element(storageWarning()).toBeVisible();
    await expect.element(promptField()).toHaveValue("Too big for this device");

    // A write that lands clears the sentence instead of leaving it for the rest of the session.
    refusing = false;
    await promptField().fill("Too big for this device, then it fits");
    await expect.element(storageWarning()).not.toBeInTheDocument();
  } finally {
    setItem.mockRestore();
  }
  await screen.unmount();
  expect(storedDrafts()).toHaveLength(1);
});

test("dismissing another notice leaves a later write failure reportable", async () => {
  const { projects, screen } = await appWithProjects(["drafts-dismiss"]);
  const project = projects[0]!;

  // A discard notice is dismissed; that must not silence the storage sentence for good.
  await startNewTaskIn(project);
  await promptField().fill("Discard me");
  await discardDraft(project.name);
  await expect.element(noticeMessage()).toBeVisible();
  await dismissNotice().click();
  await expect.element(undoButton()).not.toBeInTheDocument();

  const original = window.localStorage.setItem.bind(window.localStorage);
  const setItem = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation((key: string, value: string) => {
      if (key === SERVER_SCOPED_KEYS.taskDrafts)
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      original(key, value);
    });
  try {
    await startNewTaskIn(project);
    await promptField().fill("Still cannot be saved");
    await expect.element(storageWarning()).toBeVisible();
  } finally {
    setItem.mockRestore();
  }
  await screen.unmount();
});

test("Undo after New task reopens the restored draft over the fresh empty one", async () => {
  const { projects, screen } = await appWithProjects(["drafts-undo-reopen"]);
  const project = projects[0]!;
  const prompt = "Restore me over the fresh draft";

  await startNewTaskIn(project);
  await promptField().fill(prompt);
  await discardDraft(project.name);
  await expect.element(noticeMessage()).toBeVisible();

  // New task reopens the project with a fresh empty draft, which the restore replaces.
  await startNewTaskIn(project);
  await expect.element(promptField()).toHaveValue("");
  await undoButton().click();

  await expect.element(promptField()).toHaveValue(prompt);
  await expect.element(promptField()).toHaveFocus();
  await expect.element(draftRow(project.name)).toHaveAttribute("aria-current", "true");
  expect(draftRows()).toHaveLength(1);
  await expect.element(undoButton()).not.toBeInTheDocument();
  await screen.unmount();
});

test("a create of the discarded draft's project drops its Undo", async () => {
  const { client, projects, screen } = await appWithProjects(["drafts-undo-create"]);
  const project = projects[0]!;
  const prompt = "Send this only once";

  await startNewTaskIn(project);
  await promptField().fill(prompt);
  await discardDraft(project.name);
  await expect.element(noticeMessage()).toBeVisible();

  // The same text is typed again and sent; its Undo must not bring the sent draft back.
  await startNewTaskIn(project);
  await promptField().fill(prompt);
  await createButton().click();
  await vi.waitFor(() => {
    const found = client.tasks.getSnapshot().tasks.find((candidate) => candidate.prompt === prompt);
    if (found === undefined) throw new Error("the task is not in the store yet");
    return found;
  });

  await expect.element(undoButton()).not.toBeInTheDocument();
  await expect.element(noticeMessage()).not.toBeInTheDocument();
  await screen.unmount();
});

/** Holds every `tasks.create` at the client's RPC boundary until the returned settle runs. */
function holdCreates(client: CorralClient): (error?: unknown) => void {
  const connection = client.connection;
  const tasks = connection.api.tasks;
  let settle!: (error?: unknown) => void;
  const held = new Promise<void>((resolve, reject) => {
    settle = (error) => {
      if (error === undefined) resolve();
      else reject(error);
    };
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
  return settle;
}

test("an unrelated create in the same project leaves the discard Undo", async () => {
  const { client, projects, screen } = await appWithProjects(["drafts-undo-unrelated"]);
  const project = projects[0]!;
  const discarded = "Discarded but not sent";

  await startNewTaskIn(project);
  await promptField().fill(discarded);
  await discardDraft(project.name);
  await expect.element(noticeMessage()).toBeVisible();

  // A different prompt is a different task: it spends none of the discarded draft's content.
  await startNewTaskIn(project);
  await promptField().fill("Another task");
  await createButton().click();
  await vi.waitFor(() => {
    expect(client.tasks.getSnapshot().tasks.some((task) => task.prompt === "Another task")).toBe(
      true,
    );
  });
  await expect.element(undoButton()).toBeVisible();
  await undoButton().click();

  await expect.element(draftRow(project.name)).toBeVisible();
  await draftRow(project.name).click();
  await expect.element(promptField()).toHaveValue(discarded);
  await screen.unmount();
});

test("Undo refuses to replace a draft that has new content", async () => {
  const { projects, screen } = await appWithProjects(["drafts-undo-new-content"]);
  const project = projects[0]!;

  await startNewTaskIn(project);
  await promptField().fill("The older draft");
  await discardDraft(project.name);
  await expect.element(noticeMessage()).toBeVisible();

  // New task opens a fresh draft; typing in it is newer content the restore must not overwrite.
  await startNewTaskIn(project);
  await promptField().fill("Newer text kept");
  await undoButton().click();

  await expect
    .element(page.getByRole("alert").filter({ hasText: "The draft has new content." }))
    .toBeVisible();
  await expect.element(promptField()).toHaveValue("Newer text kept");
  await expect.element(undoButton()).not.toBeInTheDocument();
  await screen.unmount();
});

test("an edit that cannot be saved warns once the record was unreadable at mount", async () => {
  const original = window.localStorage.getItem.bind(window.localStorage);
  const getItem = vi.spyOn(Storage.prototype, "getItem").mockImplementation((key: string) => {
    if (key === SERVER_SCOPED_KEYS.taskDrafts) throw new DOMException("Denied", "SecurityError");
    return original(key);
  });
  try {
    const { screen } = await appWithProjects(["drafts-unreadable-warning"]);
    await startNoProjectDraft();
    // Opening writes nothing, so nothing failed yet.
    await expect.element(storageWarning()).not.toBeInTheDocument();
    await promptField().fill("Typed, but this page never read the record");
    await expect.element(storageWarning()).toBeVisible();
    await screen.unmount();
  } finally {
    getItem.mockRestore();
  }
});

test("selecting a task does not cancel a discard Undo", async () => {
  const { client, projects, screen } = await appWithProjects(["drafts-undo-navigation"]);
  const project = projects[0]!;
  await client.connection.api.tasks.create({
    projectId: project.id,
    title: "A row to visit",
    workspace: { type: "main-worktree" },
  });
  const row = page.getByRole("button", { name: /A row to visit/ });
  await expect.element(row).toBeVisible();

  await startNewTaskIn(project);
  await promptField().fill("Restore after navigation");
  await discardDraft(project.name);
  await expect.element(undoButton()).toBeVisible();

  await row.click();
  await expect.element(page.getByRole("heading", { name: "A row to visit" })).toBeVisible();
  // Moving the selection is not an answer to the discard: the Undo stays reachable.
  await expect.element(undoButton()).toBeVisible();
  await undoButton().click();
  // The row returns with the keyboard on it; the newer task selection keeps the working area.
  await expect.element(draftRow(project.name)).toBeVisible();
  await expect.element(draftRow(project.name)).toHaveFocus();
  await expect.element(composer()).not.toBeInTheDocument();
  await expect.element(page.getByRole("heading", { name: "A row to visit" })).toBeVisible();
  await draftRow(project.name).click();
  await expect.element(promptField()).toHaveValue("Restore after navigation");
  await screen.unmount();
});

test("a pending create locks only its own draft's discard while another draft stays open", async () => {
  const { client, projects, screen } = await appWithProjects([
    "drafts-pending-a",
    "drafts-pending-b",
  ]);
  const alpha = projects[0]!;
  const beta = projects[1]!;
  const release = holdCreates(client);

  await startNewTaskIn(alpha);
  await promptField().fill("Alpha, on its way");
  await userEvent.keyboard("{Escape}");
  await startNewTaskIn(beta);
  const second = "Beta stays here";
  await promptField().fill(second);
  await userEvent.keyboard("{Escape}");

  await draftRow(alpha.name).click();
  await createButton().click();
  await expect.element(composer()).toHaveAttribute("aria-busy", "true");
  expect(discardButtonFor(alpha.name)).toBeDisabled();
  expect(discardButtonFor(beta.name)).not.toBeDisabled();

  // The row menu offers the same action, and it is unavailable for the submitting draft too.
  await draftRow(alpha.name).click({ button: "right" });
  await expect.element(discardItem()).toBeDisabled();
  await userEvent.keyboard("{Escape}");
  await expect.element(discardItem()).not.toBeInTheDocument();

  // Escape still leaves the composer, and another draft still opens and keeps its own text.
  await promptField().click();
  await userEvent.keyboard("{Escape}");
  await expect.element(composer()).not.toBeInTheDocument();
  await expect.element(draftRow(alpha.name)).toBeVisible();
  await draftRow(beta.name).click();
  await expect.element(promptField()).toHaveValue(second);

  release();
  await vi.waitFor(() => {
    expect(
      client.tasks.getSnapshot().tasks.some((task) => task.prompt === "Alpha, on its way"),
    ).toBe(true);
  });
  // The completion spends only the submitted draft and never takes the draft opened since.
  await expect.element(draftRow(alpha.name)).not.toBeInTheDocument();
  await expect.element(composer()).toBeVisible();
  await expect.element(promptField()).toHaveValue(second);
  await expect
    .element(page.getByRole("button", { name: /Alpha, on its way/ }))
    .not.toHaveAttribute("aria-current", "true");
  await screen.unmount();
});

test("a create that lands after another task was selected leaves that selection alone", async () => {
  const { client, projects, screen } = await appWithProjects(["drafts-late-selection"]);
  const project = projects[0]!;
  const anchor = await client.connection.api.tasks.create({
    projectId: project.id,
    title: "Anchor task",
    workspace: { type: "main-worktree" },
  });
  await vi.waitFor(() => {
    expect(client.tasks.getSnapshot().tasks.some((task) => task.id === anchor.id)).toBe(true);
  });
  const anchorRow = page.getByRole("button", { name: /Anchor task/ });
  await expect.element(anchorRow).toBeVisible();
  const release = holdCreates(client);

  await startNewTaskIn(project);
  await promptField().fill("A task that must not take over");
  await createButton().click();
  await expect.element(composer()).toHaveAttribute("aria-busy", "true");

  await anchorRow.click();
  await expect.element(page.getByRole("heading", { name: "Anchor task" })).toBeVisible();

  release();
  const created = await vi.waitFor(() => {
    const found = client.tasks
      .getSnapshot()
      .tasks.find((task) => task.prompt === "A task that must not take over");
    if (found === undefined) throw new Error("the task is not in the store yet");
    return found;
  });
  await expect.element(draftRow(project.name)).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: new RegExp(created.title) }))
    .not.toHaveAttribute("aria-current", "true");
  await expect.element(anchorRow).toHaveAttribute("aria-current", "true");
  await expect.element(page.getByRole("heading", { name: "Anchor task" })).toBeVisible();
  await expect.element(anchorRow).toHaveFocus();
  await screen.unmount();
});

test("a failed create keeps every field and makes the draft discardable again", async () => {
  const { client, projects, screen } = await appWithProjects(["drafts-create-fail"]);
  const project = projects[0]!;
  const prompt = "Still here after the refusal";
  const release = holdCreates(client);

  await startNewTaskIn(project);
  await promptField().fill(prompt);
  await createButton().click();
  await expect.element(composer()).toHaveAttribute("aria-busy", "true");
  expect(discardButtonFor(project.name)).toBeDisabled();

  release(new Error("The server refused the create."));
  await expect.element(composer().getByRole("alert")).toBeVisible();
  await expect.element(composer()).not.toHaveAttribute("aria-busy", "true");
  await expect.element(promptField()).toHaveValue(prompt);
  await expect.element(draftRow(project.name)).toBeVisible();
  expect(discardButtonFor(project.name)).not.toBeDisabled();

  // The refusal is not a consumed draft: the row and its fields can still be discarded.
  await userEvent.hover(draftRow(project.name));
  await userEvent.click(discardButtonFor(project.name));
  await expect.element(composer()).not.toBeInTheDocument();
  await expect.element(draftRow(project.name)).not.toBeInTheDocument();
  await expect.element(undoButton()).toBeVisible();
  await screen.unmount();
});

test("a Terminal launch keeps an unsent Chat prompt in the sidebar", async () => {
  const client = newClient();
  await expect.poll(() => client.connection.state.getSnapshot().status).toBe("connected");
  const project = await client.connection.api.projects.add({
    path: await createGitRepo("drafts-terminal-chat"),
  });
  const draft = newTaskDraft(project.id, undefined, "terminal");
  draft.composer.prompt = "This Chat prompt is never sent";
  draft.composer.title = "Terminal launch";
  window.localStorage.setItem(SERVER_SCOPED_KEYS.taskDrafts, serializeDrafts([draft]));
  const screen = await renderApp(client);
  await expect.poll(() => client.projects.getSnapshot().loaded).toBe(true);

  await draftRow(project.name).click();
  // The Terminal form has no prompt field, but it offers the way back to the Chat one.
  await expect
    .element(page.getByRole("textbox", { name: "Title (optional)" }))
    .toHaveValue("Terminal launch");
  await expect.element(page.getByRole("button", { name: "Back to Chat" })).toBeVisible();
  await createButton().click();
  await vi.waitFor(() => {
    expect(client.tasks.getSnapshot().tasks.some((task) => task.title === "Terminal launch")).toBe(
      true,
    );
  });

  // The title was sent, the prompt was not: its row survives with the unsent text.
  await expect.element(draftRow(project.name)).toMatchTextContent("This Chat prompt is never sent");
  await draftRow(project.name).click();
  await expect.element(promptField()).toHaveValue("This Chat prompt is never sent");
  await screen.unmount();
});
