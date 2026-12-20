import { expectPromptValue } from "../../../test/prompt-value.ts";
import { stubClipboard } from "../../../test/clipboard.ts";
import { Store } from "@corral/client/store";
import type { ChatStoreSnapshot } from "@corral/client/chat-state";
import type { ChatItem, ChatSubagentDescriptor } from "@corral/protocol/chat";
import type { CorralClient } from "@corral/client/corral-client";
import type { Session, Task, TerminalInfo } from "@corral/protocol/rpc";
import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { IDLE_CHAT } from "../../../test/recorded-chat.ts";
import { writeFilesIn } from "../../../test/files-client.ts";
import { createGitRepo } from "../../../test/git-repo.ts";
import {
  prefixShifted,
  prefixThen,
  realServerClients,
  screenText,
} from "../../../test/real-client.ts";
import { renderApp } from "../../../test/render-app.tsx";
import { focusedIsTerminal } from "../../../test/task-flows.tsx";

const { newClient } = realServerClients();
const SIZE = { cols: 80, rows: 24 };

const sessionTabs = () => page.getByRole("tablist", { name: "Sessions" });
const sessionTab = (name: string | RegExp) => sessionTabs().getByRole("tab", { name });
const shells = () => sessionTab(/^shell/);
const companionTabs = () => page.getByRole("tablist", { name: "Companion tabs" });
/** The keycaps under the add control's tooltip: its one chord, never the retired agent launch. */
const addKeycaps = () => {
  const tooltip = [...document.querySelectorAll('[role="tooltip"]')].find((element) =>
    (element.textContent ?? "").startsWith("Add session"),
  );
  return [...(tooltip?.querySelectorAll('kbd[data-slot="kbd"]') ?? [])].map(
    (keycap) => keycap.textContent,
  );
};

interface Seeded {
  client: CorralClient;
  projectId: string;
  task: Task;
  primary: Session;
  shell: TerminalInfo;
  href: string;
}

async function seedPrimary(): Promise<Omit<Seeded, "shell">> {
  const client = newClient();
  await expect.poll(() => client.connection.state.getSnapshot().status).toBe("connected");
  const { api } = client.connection;
  const project = await api.projects.add({ path: await createGitRepo("repo") });
  const task = await api.tasks.create({
    projectId: project.id,
    title: "Alpha",
    prompt: "Explain the build",
    agent: { kind: "pi" },
    workspace: { type: "main-worktree" },
  });
  const primary = await vi.waitFor(() => {
    const found = client.sessions
      .getSnapshot()
      .sessions.find((session) => session.id === task.primarySessionId);
    if (found === undefined) throw new Error("the primary session was not created");
    return found;
  });
  return {
    client,
    projectId: project.id,
    task,
    primary,
    href: `/?project=${project.id}&task=${task.id}`,
  };
}

/** A task with its primary chat agent and one shell terminal, made through the server's own calls. */
async function seed(): Promise<Seeded> {
  const seeded = await seedPrimary();
  const shell = await seeded.client.connection.api.terminals.create({
    taskId: seeded.task.id,
    size: SIZE,
  });
  return { ...seeded, shell };
}

async function open(seeded: Pick<Seeded, "href">) {
  return renderApp(newClient(), [seeded.href]);
}

/** A tab's close control lives on the tab; its context menu keeps only session actions. */
async function closeSessionTab(tab: ReturnType<typeof sessionTab>) {
  await userEvent.hover(tab);
  const control = tab
    .element()
    .closest<HTMLElement>(".visual-tab")
    ?.querySelector<HTMLElement>('[aria-label^="Close "]');
  if (control === null || control === undefined) throw new Error("the tab has no close control");
  await userEvent.click(control);
}

test("a task opens with its primary agent first and a shell beside it, in one strip", async () => {
  const seeded = await seed();
  const screen = await open(seeded);

  await expect.element(sessionTabs()).toBeVisible();
  await expect.element(sessionTab(/^Chat/)).toHaveAttribute("aria-selected", "true");
  await expect.element(page.getByRole("log", { name: "Chat transcript" })).toBeVisible();
  // The working area names its task above the strip.
  await expect.element(page.getByRole("heading", { name: "Alpha" })).toBeVisible();
  const names = sessionTabs()
    .getByRole("tab")
    .elements()
    .map((element) => element.textContent ?? "");
  expect(names[0]).toContain("Chat");
  expect(names[1]).toContain("shell");
  // The primary session is a role: its tab has no close control.
  const primaryTab = sessionTab(/^Chat/).element().closest(".visual-tab");
  expect(primaryTab?.querySelector('[aria-label="Close Chat tab"]')).toBeNull();
  // The add control follows the last tab inside the scroller.
  const scroller = screen.container.querySelector<HTMLElement>(".visual-tab-scroll")!;
  const add = page.getByRole("button", { name: "Add session" }).element();
  const lastTab = sessionTabs().getByRole("tab").elements().at(-1)!;
  expect(scroller.contains(add)).toBe(true);
  expect(lastTab.getBoundingClientRect().right).toBeLessThanOrEqual(
    add.getBoundingClientRect().left,
  );
  // The tablist holds exactly the tabs, and never the add control.
  expect(sessionTabs().element().querySelector('[aria-label="Add session"]')).toBeNull();
  expect(sessionTabs().getByRole("tab").elements()).toHaveLength(2);
  await userEvent.hover(add);
  await expect.poll(addKeycaps).toEqual(["alt+a", "c"]);
});

test("the plus opens a shell next to the primary and a native agent can run in it", async () => {
  const seeded = await seedPrimary();
  await open(seeded);
  await expect.element(sessionTab(/^Chat/)).toBeVisible();

  await page.getByRole("button", { name: "Add session" }).click();
  await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "New agent session" }))
    .not.toBeInTheDocument();
  await expect.element(shells()).toHaveAttribute("aria-selected", "true");
  await expect.element(sessionTabs().getByRole("tab")).toHaveLength(2);
  const sessionKinds = () =>
    seeded.client.sessions
      .getSnapshot()
      .sessions.filter((session) => session.taskId === seeded.task.id)
      .map((session) => session.kind);
  const taskTerminalCount = () =>
    seeded.client.terminals
      .getSnapshot()
      .terminals.filter((terminal) => terminal.taskId === seeded.task.id).length;
  await expect.poll(sessionKinds).toEqual(["pi"]);
  await expect.poll(taskTerminalCount).toBe(1);

  await vi.waitFor(() => expect(focusedIsTerminal()).toBe(true));
  await userEvent.keyboard("claude; printf '%s%s\\n' back-in- shell{Enter}");
  await expect.poll(screenText).toContain("fake claude ready");
  await expect.element(shells()).toHaveAttribute("aria-selected", "true");
  expect(sessionKinds()).toEqual(["pi"]);
  await userEvent.keyboard("exit{Enter}");
  await expect.poll(screenText).toContain("back-in-shell");
  await expect
    .poll(
      async () =>
        (await seeded.client.connection.api.terminals.list()).find(
          (terminal) => terminal.taskId === seeded.task.id,
        )?.cwd,
    )
    .toBe(seeded.task.workspacePath);
});

test("keyboard order reaches the add control after the last tab", async () => {
  const seeded = await seed();
  await open(seeded);
  const last = sessionTab(/^shell/);
  await userEvent.click(last);
  last.element().focus();
  await userEvent.keyboard("{Tab}");
  await expect.element(page.getByRole("button", { name: "Add session" })).toHaveFocus();
});

test("the only plus in a task with no tabs opens a closable shell", async () => {
  const setup = newClient();
  await expect.poll(() => setup.connection.state.getSnapshot().status).toBe("connected");
  const { api } = setup.connection;
  const project = await api.projects.add({ path: await createGitRepo("empty") });
  const task = await api.tasks.create({
    projectId: project.id,
    title: "Empty",
    workspace: { type: "main-worktree" },
  });

  const screen = await renderApp(newClient(), [`/?project=${project.id}&task=${task.id}`]);
  await expect.poll(() => screen.container.querySelector(".visual-tab-band") !== null).toBe(true);
  const band = screen.container.querySelector<HTMLElement>(".visual-tab-band")!;
  await expect.element(band).toBeVisible();
  expect(band.querySelectorAll('[role="tab"]')).toHaveLength(0);
  const add = page.getByRole("button", { name: "Add session" });
  await expect.element(add).toHaveLength(1);
  await add.click();
  await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
  await expect.element(shells()).toHaveAttribute("aria-selected", "true");
  await expect
    .poll(
      async () => (await api.terminals.list()).find((terminal) => terminal.taskId === task.id)?.cwd,
    )
    .toBe(task.workspacePath);
  await userEvent.hover(shells());
  await page.getByRole("button", { name: "Close shell tab" }).click();
  await expect.element(shells()).not.toBeInTheDocument();
  await expect.element(add).toHaveFocus();
});

test("no Changes button, tab, panel, finish bar or pull-request badge is reachable", async () => {
  const setup = newClient();
  await expect.poll(() => setup.connection.state.getSnapshot().status).toBe("connected");
  const { api } = setup.connection;
  const project = await api.projects.add({ path: await createGitRepo("no-changes") });
  const task = await api.tasks.create({
    projectId: project.id,
    title: "Changed work",
    workspace: { type: "new-branch" },
  });
  await writeFilesIn(task.workspacePath, {
    "README.md": "changed\n",
    "src/new.ts": "export {};\n",
  });
  const terminal = await api.terminals.create({ taskId: task.id, size: SIZE });

  await renderApp(newClient(), [`/?project=${project.id}&task=${task.id}`]);
  await expect.element(sessionTabs().getByRole("tab", { name: /^shell/ })).toBeVisible();
  // The workspace has changes to show, and the shell is the only view of them: no trailing
  // action, no tab, no finish controls and no request badge anywhere in the working area.
  await expect.element(page.getByRole("button", { name: "Changes" })).not.toBeInTheDocument();
  await expect.element(page.getByRole("tab", { name: "Changes" })).not.toBeInTheDocument();
  await expect.element(page.getByRole("group", { name: "Finish" })).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("listbox", { name: "Changed files" }))
    .not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: /PR #/ })).not.toBeInTheDocument();
  await expect.element(page.getByText("Stage all", { exact: true })).not.toBeInTheDocument();
  // The removed chord neither opens a companion group nor crashes the prefix.
  await prefixShifted("c");
  await expect.element(companionTabs()).not.toBeInTheDocument();
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
  await expect.element(sessionTab(/^shell/)).toHaveAttribute("aria-selected", "true");
  expect(
    setup.terminals
      .getSnapshot()
      .terminals.filter((each) => each.taskId === task.id)
      .map((each) => each.id),
  ).toEqual([terminal.id]);
});

test("closing a running shell tab closes its terminal, removes the view and keeps no history", async () => {
  const seeded = await seed();
  await open(seeded);
  await userEvent.click(sessionTab(/^shell/));
  await expect.element(sessionTab(/^shell/)).toHaveAttribute("aria-selected", "true");

  await userEvent.hover(sessionTab(/^shell/));
  await userEvent.click(page.getByRole("button", { name: "Close shell tab" }));

  await expect.element(sessionTab(/^shell/)).not.toBeInTheDocument();
  await expect
    .poll(() =>
      seeded.client.terminals
        .getSnapshot()
        .terminals.find((terminal) => terminal.id === seeded.shell.id),
    )
    .toBeUndefined();
  // The chat pane takes the keyboard; when the agent has a pending request its option owns it
  // instead of the composer, which the request deliberately blurs.
  await expect
    .poll(() => document.activeElement?.closest(".visual-workspace-pane") !== null)
    .toBe(true);

  // Closing is final: no closed-tab history is stored, and the removed chord does nothing.
  const stored: unknown = JSON.parse(
    window.localStorage.getItem(`corral.task-tabs.${seeded.task.id}`) ?? "{}",
  );
  expect(stored).not.toHaveProperty("closed");
  expect(stored).not.toHaveProperty("seenSessions");
  await prefixShifted("q");
  await expect.element(sessionTab(/^shell/)).not.toBeInTheDocument();
});

test("closing a shell tab focuses the shell that takes its place", async () => {
  const seeded = await seed();
  await open(seeded);
  await prefixThen("c");
  await expect.element(shells()).toHaveLength(2);
  await expect.element(shells().last()).toHaveAttribute("aria-selected", "true");
  await vi.waitFor(() => expect(focusedIsTerminal()).toBe(true));

  await userEvent.hover(shells().last());
  await userEvent.click(page.getByRole("button", { name: "Close shell tab" }).last());

  await expect.element(shells()).toHaveLength(1);
  await expect.element(shells().first()).toHaveAttribute("aria-selected", "true");
  await vi.waitFor(() => expect(focusedIsTerminal()).toBe(true));
});

test("a non-primary tab menu keeps only session actions, while its close control ends the session", async () => {
  const seeded = await seed();
  await open(seeded);
  await expect.element(sessionTab(/^shell/)).toBeVisible();
  const shellTab = sessionTab(/^shell/).element();
  await userEvent.click(sessionTab(/^shell/), { button: "right" });
  const menu = page.getByRole("menu", { name: "Terminal actions for shell" });
  await expect.element(menu).toBeVisible();
  const items = menu
    .getByRole("menuitem")
    .elements()
    .map((element) => element.textContent ?? "");
  expect(items).toEqual(["Rename…"]);

  // The open menu makes the strip behind it inert, so the close control is found from the tab
  // element captured above; a programmatic click is enough under the menu's backdrop.
  const close = shellTab
    .closest(".visual-tab")
    ?.querySelector<HTMLElement>('[aria-label="Close shell tab"]');
  if (close === null || close === undefined) throw new Error("the tab has no close control");
  close.click();
  await expect.element(sessionTab(/^shell/)).not.toBeInTheDocument();
  await expect
    .poll(() =>
      seeded.client.terminals
        .getSnapshot()
        .terminals.find((terminal) => terminal.id === seeded.shell.id),
    )
    .toBeUndefined();
});

test("closing a running chat tab stops its driver and leaves the task state alone", async () => {
  const seeded = await seed();
  const chatOnlyTask = await seeded.client.connection.api.tasks.create({
    projectId: seeded.projectId,
    title: "Chat tab close",
    workspace: { type: "main-worktree" },
  });
  const other = await seeded.client.connection.api.sessions.start({
    taskId: chatOnlyTask.id,
    kind: "pi",
    size: SIZE,
  });
  await open({ href: `/?project=${seeded.projectId}&task=${chatOnlyTask.id}` });
  await expect.poll(() => sessionTabs().getByRole("tab").elements().length).toBe(1);

  await closeSessionTab(sessionTabs().getByRole("tab").first());

  await expect.poll(() => sessionTabs().getByRole("tab").elements().length).toBe(0);
  await expect
    .poll(
      () =>
        seeded.client.sessions.getSnapshot().sessions.find((session) => session.id === other.id)
          ?.state,
    )
    .toBe("stopped");
  const task = seeded.client.tasks
    .getSnapshot()
    .tasks.find((entry) => entry.id === chatOnlyTask.id);
  expect(task?.state).toBe("active");
});

test("closing a tab still applies to its task after switching tasks during the close", async () => {
  const seeded = await seed();
  const beta = await seeded.client.connection.api.tasks.create({
    projectId: seeded.projectId,
    title: "Beta",
    prompt: "Beta work",
    agent: { kind: "pi" },
    workspace: { type: "main-worktree" },
  });
  await open(seeded);
  await userEvent.click(sessionTab(/^shell/));
  await expect.element(sessionTab(/^shell/)).toHaveAttribute("aria-selected", "true");
  await userEvent.hover(sessionTab(/^shell/));

  // Both clicks run in one task: the close hands off to `terminals.close`, and the switch happens
  // before that promise can resolve, so the post-close layout write sees another task on screen.
  const close = sessionTab(/^shell/)
    .element()
    .closest(".visual-tab")
    ?.querySelector<HTMLElement>('[aria-label="Close shell tab"]');
  const betaRow = document.querySelector<HTMLElement>(`[data-task-id="${beta.id}"]`);
  if (close === null || close === undefined || betaRow === null)
    throw new Error("the close and the task row");
  close.click();
  betaRow.click();

  await expect.element(page.getByRole("heading", { name: "Beta" })).toBeVisible();
  await expect
    .poll(() =>
      seeded.client.terminals
        .getSnapshot()
        .terminals.find((terminal) => terminal.id === seeded.shell.id),
    )
    .toBeUndefined();
  // The close landed on the task that owned the tab, not on the one now on screen.
  await page.getByRole("button", { name: /Alpha/ }).click();
  await expect.element(page.getByRole("heading", { name: "Alpha" })).toBeVisible();
  await expect.element(sessionTab(/^shell/)).not.toBeInTheDocument();
  expect(sessionTabs().getByRole("tab").elements()).toHaveLength(1);
});

test("the focused group does not leak into another task", async () => {
  const seeded = await seed();
  await seeded.client.connection.api.tasks.create({
    projectId: seeded.projectId,
    title: "Beta",
    prompt: "Beta work",
    agent: { kind: "pi" },
    workspace: { type: "main-worktree" },
  });
  await open(seeded);
  await userEvent.click(sessionTab(/^shell/));
  await prefixShifted("o");
  await expect.element(companionTabs()).toBeVisible();

  await page.getByRole("button", { name: /Beta/ }).click();
  await expect.element(page.getByRole("heading", { name: "Beta" })).toBeVisible();
  await prefixThen("q");
  await expect
    .element(page.getByRole("alert"))
    .toMatchTextContent("The primary session is not a closable view.");
});

test("the primary tab refuses close but can move to the other group without reopening its chat store", async () => {
  const seeded = await seed();
  const appClient = newClient();
  const openChatSpy = vi.spyOn(appClient, "openChat");
  await renderApp(appClient, [seeded.href]);
  await userEvent.click(sessionTab(/^Chat/));

  await prefixThen("q");
  await expect
    .element(page.getByRole("alert"))
    .toMatchTextContent("The primary session is not a closable view.");

  openChatSpy.mockClear();
  await prefixShifted("o");
  await expect.element(companionTabs().getByRole("tab", { name: /^Chat/ })).toBeVisible();
  await expect.element(sessionTab(/^shell/)).toBeVisible();
  expect(openChatSpy).not.toHaveBeenCalled();

  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
});

test("group changes and reload preserve the draft, split and a running shell", async () => {
  const seeded = await seed();
  await seeded.client.connection.api.tasks.create({
    projectId: seeded.projectId,
    title: "Beta",
    prompt: "Beta work",
    agent: { kind: "pi" },
    workspace: { type: "main-worktree" },
  });
  const screen = await open(seeded);
  const draft = page.getByRole("textbox", { name: "Message" });
  await expect.element(draft).toBeVisible();
  await userEvent.fill(draft, "A draft that stays");

  // The non-closable agent can move; the running shell is left in the first group.
  await prefixShifted("o");
  await expect.element(companionTabs().getByRole("tab", { name: /^Chat/ })).toBeVisible();
  await expectPromptValue(draft, "A draft that stays");
  await userEvent.click(sessionTab(/^shell/));
  await userEvent.keyboard("CORRAL_KEEP=alive{Enter}");
  await userEvent.keyboard("printf 'before_%s\\n' \"$CORRAL_KEEP\"{Enter}");
  await expect.poll(() => screenText()).toContain("before_alive");

  // Expanding one group and focusing the hidden group swaps the expanded surface.
  await prefixShifted("b");
  await expect.element(companionTabs()).not.toBeInTheDocument();
  await prefixShifted("w");
  await expect.element(companionTabs()).toBeVisible();
  await expect.element(sessionTabs()).not.toBeInTheDocument();
  await expectPromptValue(draft, "A draft that stays");
  await prefixShifted("b");
  await expect.element(sessionTabs()).toBeVisible();
  await expect.element(companionTabs()).toBeVisible();

  // A group control creates its shell in that group, not in the group on the left.
  const rightGroup = companionTabs().element().closest(".visual-workspace-group")!;
  await userEvent.click(rightGroup.querySelector<HTMLButtonElement>('[aria-label="Add session"]')!);
  const companionShells = () => companionTabs().getByRole("tab", { name: /^shell$/ });
  await expect.element(companionShells()).toHaveLength(1);
  await prefixThen("c");
  await expect.element(companionShells()).toHaveLength(2);
  await userEvent.click(companionTabs().getByRole("tab", { name: /^Chat/ }));
  await expectPromptValue(draft, "A draft that stays");
  await prefixShifted("b");
  await expect.element(sessionTabs()).not.toBeInTheDocument();

  await page.getByRole("button", { name: /Beta/ }).click();
  await expect.element(page.getByRole("heading", { name: "Beta" })).toBeVisible();
  await page.getByRole("button", { name: /Alpha/ }).click();
  await expect.element(companionTabs().getByRole("tab", { name: /^Chat/ })).toBeVisible();
  await expect.element(sessionTabs()).not.toBeInTheDocument();
  await expectPromptValue(draft, "A draft that stays");

  await screen.unmount();
  await open(seeded);
  await expect.element(companionTabs().getByRole("tab", { name: /^Chat/ })).toBeVisible();
  await expect.element(sessionTabs()).not.toBeInTheDocument();
  await expectPromptValue(draft, "A draft that stays");
  await prefixShifted("w");
  await userEvent.click(sessionTab(/^shell$/));
  await userEvent.keyboard("printf 'after_%s\\n' \"$CORRAL_KEEP\"{Enter}");
  await expect.poll(() => screenText()).toContain("after_alive");
  expect(
    seeded.client.terminals
      .getSnapshot()
      .terminals.find((terminal) => terminal.id === seeded.shell.id)?.exit,
  ).toBeNull();
});

test("a chat draft stays editable and warns once through the toast stack", async () => {
  const seeded = await seed();
  await open(seeded);
  const draft = page.getByRole("textbox", { name: "Message" });
  await expect.element(draft).toBeVisible();
  const setItem = window.localStorage.setItem.bind(window.localStorage);
  const storage = vi.spyOn(Storage.prototype, "setItem").mockImplementation((key, value) => {
    if (key.startsWith("corral.chat-draft.")) throw new Error("storage full");
    setItem(key, value);
  });
  try {
    await userEvent.fill(draft, "Keep this text");
    const warning = page.getByRole("alert").filter({
      hasText: "Drafts are kept in this session, but could not be saved on this device.",
    });
    await expect.element(warning).toBeVisible();
    // One warning for the device's drafts, not one per writer.
    expect(warning.elements()).toHaveLength(1);
    await expectPromptValue(draft, "Keep this text");
  } finally {
    storage.mockRestore();
  }
  await userEvent.fill(draft, "Keep this text too");
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
});

test("a terminal created in a group stays there when its watch update arrives after the reply", async () => {
  const seeded = await seed();
  const client = newClient();
  await expect.poll(() => client.terminals.getSnapshot().loaded).toBe(true);
  const held = client.terminals.getSnapshot();
  const getSnapshot = client.terminals.getSnapshot;
  const subscribe = client.terminals.subscribe;
  const notifications = new Set<() => void>();
  let hold = true;
  const snapshotSpy = vi
    .spyOn(client.terminals, "getSnapshot")
    .mockImplementation(() => (hold ? held : getSnapshot()));
  const subscriptionSpy = vi.spyOn(client.terminals, "subscribe").mockImplementation((listener) =>
    subscribe(() => {
      if (hold) notifications.add(listener);
      else listener();
    }),
  );
  try {
    await renderApp(client, [seeded.href]);
    await userEvent.click(sessionTab(/^shell/));
    await prefixShifted("o");
    const group = companionTabs().element().closest(".visual-workspace-group")!;
    await userEvent.click(group.querySelector<HTMLButtonElement>('[aria-label="Add session"]')!);
    await expect
      .poll(
        () =>
          seeded.client.terminals
            .getSnapshot()
            .terminals.filter((item) => item.taskId === seeded.task.id).length,
      )
      .toBe(2);
    sessionTab(/^Chat/).element().focus();
    hold = false;
    for (const notify of notifications) notify();
    await expect.element(companionTabs().getByRole("tab", { name: /^shell$/ })).toHaveLength(2);
    expect(sessionTabs().getByRole("tab").elements()).toHaveLength(1);
  } finally {
    hold = false;
    snapshotSpy.mockRestore();
    subscriptionSpy.mockRestore();
  }
});

test("the layout stored for this task and device is restored on open", async () => {
  const seeded = await seed();
  // What the previous visit wrote: the primary in the main group, the shell moved beside it.
  window.localStorage.setItem(
    `corral.task-tabs.${seeded.task.id}`,
    JSON.stringify({
      version: 2,
      tabs: [
        { kind: "session", sessionId: seeded.primary.id, group: "main", order: 0 },
        { kind: "terminal", terminalId: seeded.shell.id, group: "companion", order: 0 },
      ],
      active: {
        main: `session:${seeded.primary.id}`,
        companion: `terminal:${seeded.shell.id}`,
      },
      focused: "main",
      expanded: null,
      companionWidth: 600,
    }),
  );

  await open(seeded);
  await expect.element(companionTabs()).toBeVisible();
  await expect
    .element(companionTabs().getByRole("tab", { name: /^shell/ }))
    .toHaveAttribute("aria-selected", "true");
  await expect.element(sessionTab(/^Chat/)).toHaveAttribute("aria-selected", "true");
  // A dialog opened from a companion tab returns there, not to the main group's composer.
  await companionTabs()
    .getByRole("tab", { name: /^shell/ })
    .click({ button: "right" });
  await page
    .getByRole("menu", { name: "Terminal actions for shell" })
    .getByRole("menuitem", { name: "Rename…" })
    .click();
  await expect.element(page.getByRole("dialog", { name: /Rename/ })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await expect
    .poll(() => document.activeElement?.getAttribute("data-tab-id"))
    .toBe(`terminal:${seeded.shell.id}`);
  // A different task on this device still starts from its default layout.
  expect(window.localStorage.getItem("corral.task-tabs.other")).toBeNull();
});

test("a stored layout that still carries closed-tab history and seenSessions opens cleanly", async () => {
  const seeded = await seed();
  window.localStorage.setItem(
    `corral.task-tabs.${seeded.task.id}`,
    JSON.stringify({
      version: 2,
      tabs: [
        { kind: "session", sessionId: seeded.primary.id, group: "main", order: 0 },
        { kind: "session", sessionId: "removed-shell-session", group: "main", order: 1 },
      ],
      active: { main: `session:${seeded.primary.id}` },
      focused: "main",
      expanded: null,
      companionWidth: 600,
      closed: [{ kind: "session", sessionId: "removed-shell-session", group: "main", order: 1 }],
      seenSessions: [seeded.primary.id, "removed-shell-session", seeded.shell.id],
    }),
  );

  await open(seeded);
  await expect.element(sessionTab(/^Chat/)).toBeVisible();
  // Legacy closed history and removed shell session tabs are dropped, while live task terminals
  // are still discovered on open without seenSessions.
  await expect.element(sessionTab(/^shell/)).toBeVisible();
  expect(sessionTabs().getByRole("tab").elements()).toHaveLength(2);
});

test("a stored layout that still carries a changes tab opens without it", async () => {
  const seeded = await seed();
  window.localStorage.setItem(
    `corral.task-tabs.${seeded.task.id}`,
    JSON.stringify({
      version: 2,
      tabs: [
        { kind: "session", sessionId: seeded.primary.id, group: "main", order: 0 },
        { kind: "changes", group: "companion", order: 0 },
      ],
      active: { main: `session:${seeded.primary.id}`, companion: "changes" },
      focused: "main",
      expanded: null,
      companionWidth: 600,
      seenSessions: [seeded.primary.id, seeded.shell.id],
    }),
  );

  await open(seeded);
  await expect.element(sessionTab(/^Chat/)).toBeVisible();
  await expect.element(sessionTab(/^Chat/)).toHaveAttribute("aria-selected", "true");
  // The removed view is not read back, and the empty half it occupied stays shut.
  await expect.element(page.getByRole("tab", { name: "Changes" })).not.toBeInTheDocument();
  await expect.element(companionTabs()).not.toBeInTheDocument();
  expect(sessionTabs().getByRole("tab").elements()).toHaveLength(2);
});

test("number, step, focus and move keys reach both groups", async () => {
  const seeded = await seed();
  await open(seeded);

  await prefixThen("2");
  await expect.element(sessionTab(/^shell/)).toHaveAttribute("aria-selected", "true");
  await prefixThen("p");
  await expect.element(sessionTab(/^Chat/)).toHaveAttribute("aria-selected", "true");
  await prefixThen("n");
  await expect.element(sessionTab(/^shell/)).toHaveAttribute("aria-selected", "true");

  await prefixShifted("o");
  await expect.element(companionTabs().getByRole("tab", { name: /^shell/ })).toBeVisible();
  await expect
    .element(companionTabs().getByRole("tab", { name: /^shell/ }))
    .toHaveAttribute("aria-selected", "true");
  await expect.element(sessionTab(/^Chat/)).toHaveAttribute("aria-selected", "true");

  await prefixShifted("w");
  await expect
    .element(companionTabs().getByRole("tab", { name: /^shell/ }))
    .toHaveAttribute("aria-selected", "true");
  await prefixShifted("b");
  await expect.element(companionTabs()).not.toBeInTheDocument();

  // With the companion shut, the main group is still whole.
  await expect.element(sessionTab(/^Chat/)).toHaveAttribute("aria-selected", "true");
});

test("the splitter stores the width the frame can show in both directions", async () => {
  // A narrow sidebar leaves room for a real range: 160..548 at 1024.
  window.localStorage.setItem("corral.visual-sidebar-width", "100");
  const seeded = await seed();
  const beta = await seeded.client.connection.api.tasks.create({
    projectId: seeded.projectId,
    title: "Beta",
    prompt: "Beta work",
    agent: { kind: "pi" },
    workspace: { type: "main-worktree" },
  });
  await seeded.client.connection.api.terminals.create({ taskId: beta.id, size: SIZE });
  await open(seeded);
  await userEvent.click(sessionTab(/^shell/));
  await prefixShifted("o");
  await expect.element(companionTabs()).toBeVisible();
  const handle = page.getByRole("separator", { name: "Resize companion group" });
  await expect.element(handle).toHaveAttribute("aria-valuenow", "548");
  const press = (key: string) =>
    handle
      .element()
      .dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  press("ArrowRight");
  await expect.element(handle).toHaveAttribute("aria-valuenow", "532");
  await expect
    .poll(
      () =>
        JSON.parse(window.localStorage.getItem(`corral.task-tabs.${seeded.task.id}`) ?? "{}")
          .companionWidth,
    )
    .toBe(532);
  await page.getByRole("button", { name: /Beta/ }).click();
  await expect.element(page.getByRole("heading", { name: "Beta" })).toBeVisible();
  await userEvent.click(sessionTab(/^shell/));
  await prefixShifted("o");
  await expect.element(handle).toHaveAttribute("aria-valuenow", "548");
  await page.getByRole("button", { name: /Alpha/ }).click();
  await expect.element(handle).toHaveAttribute("aria-valuenow", "532");
  press("ArrowLeft");
  await expect.element(handle).toHaveAttribute("aria-valuenow", "548");
  await expect
    .poll(
      () =>
        JSON.parse(window.localStorage.getItem(`corral.task-tabs.${seeded.task.id}`) ?? "{}")
          .companionWidth,
    )
    .toBe(548);
  window.localStorage.setItem("corral.visual-sidebar-width", "320");
});

test("a bottom strip replaces the chrome row and opens its tab menu upward", async () => {
  window.localStorage.setItem(
    "corral.appearance",
    JSON.stringify({ scale: 100, tabPosition: "bottom" }),
  );
  const seeded = await seed();
  const screen = await open(seeded);
  await expect.element(sessionTabs()).toBeVisible();
  // The strip replaces the chrome row instead of leaving an empty band at the top.
  expect(screen.container.querySelector(".visual-main-chrome")).toBeNull();
  await userEvent.click(sessionTab(/^shell/));
  await prefixShifted("o");
  await expect.element(companionTabs()).toBeVisible();
  const bands = [...screen.container.querySelectorAll<HTMLElement>(".visual-tab-band")];
  expect(bands).toHaveLength(2);
  // Both groups put their strip under their content.
  expect(
    bands.every((band) => {
      const group = band.closest<HTMLElement>(".visual-workspace-group")!;
      return (
        Math.abs(band.getBoundingClientRect().bottom - group.getBoundingClientRect().bottom) < 1
      );
    }),
  ).toBe(true);
  const chatTab = sessionTab(/^Chat/);
  const chatTabElement = chatTab.element();
  await userEvent.click(chatTab, { button: "right" });
  const menu = page.getByRole("menu", { name: "Session actions for Chat" });
  await expect.element(menu).toBeVisible();
  expect(menu.element().getBoundingClientRect().top).toBeLessThan(
    chatTabElement.getBoundingClientRect().top,
  );
  await userEvent.keyboard("{Escape}");
  await expect.element(menu).not.toBeInTheDocument();
  window.localStorage.removeItem("corral.appearance");
});

test("closing the last companion tab collapses it but leaves the main strip alone", async () => {
  const seeded = await seed();
  await open(seeded);
  await userEvent.click(sessionTab(/^shell/));
  await prefixShifted("o");
  await expect.element(companionTabs()).toBeVisible();
  const mainCount = sessionTabs().getByRole("tab").elements().length;

  const movedTab = companionTabs().getByRole("tab", { name: /^shell/ });
  await userEvent.hover(movedTab);
  await userEvent.click(
    movedTab.element().closest(".visual-tab")!.querySelector('[aria-label="Close shell tab"]')!,
  );
  await expect.element(companionTabs()).not.toBeInTheDocument();
  expect(sessionTabs().getByRole("tab").elements()).toHaveLength(mainCount);
});

/** The live task plus a client whose parent timeline exposes one completed subagent row. */
async function seedSubagent() {
  const seeded = await seed();
  const client = newClient();
  const openChat = client.openChat.bind(client);
  const items: ChatItem[] = [
    { kind: "user-message", id: "u-agent", text: "Explore the repo" },
    {
      kind: "tool-call",
      id: "tool:toolu_1",
      name: "Task",
      arguments: '{"description":"Explore the repository"}',
      status: "running",
      output: null,
      diff: null,
    },
  ];
  const subagent: ChatSubagentDescriptor = {
    id: "toolu_1",
    parentSubagentId: null,
    origin: "provider_native",
    kind: "claude",
    runId: null,
    toolCallId: "toolu_1",
    title: "Earlier check",
    subtitle: null,
    status: "completed",
    createdAt: 1,
    updatedAt: 2,
  };
  client.openChat = (id, options) => {
    const chat = openChat(id, options);
    if (options?.subagentId !== undefined) {
      const child = new Store<ChatStoreSnapshot>({
        ...chat.getSnapshot(),
        loaded: true,
        live: false,
        state: IDLE_CHAT,
        items: [
          {
            kind: "assistant-message",
            id: "child-answer",
            text: "Child answer",
            streaming: false,
          },
        ],
        epoch: "child",
      });
      return { ...chat, subscribe: child.subscribe, getSnapshot: child.getSnapshot };
    }
    const parent = new Store<ChatStoreSnapshot>({
      ...chat.getSnapshot(),
      loaded: true,
      live: false,
      state: IDLE_CHAT,
      items,
      subagents: [subagent],
    });
    return { ...chat, subscribe: parent.subscribe, getSnapshot: parent.getSnapshot };
  };
  return { seeded, client };
}

test("a subagent row opens its conversation as a focused, read-only tab", async () => {
  const { seeded, client } = await seedSubagent();

  await renderApp(client, [seeded.href]);
  await expect.element(page.getByRole("button", { name: "1 subagent" })).toBeVisible();
  await page.getByRole("button", { name: "1 subagent" }).click();
  await page.getByRole("button", { name: "Earlier check, Completed" }).click();

  // The default open location is beside: the child opens in the companion group.
  await expect
    .element(companionTabs().getByRole("tab", { name: /Earlier check/ }))
    .toHaveAttribute("aria-selected", "true");
  await expect.element(page.getByText("Child answer")).toBeVisible();
  // A provider-managed child is read-only: its pane carries no composer and no prototype banner.
  const childPanel = page.getByRole("tabpanel").filter({ hasText: "Child answer" });
  await expect
    .element(childPanel.getByRole("textbox", { name: "Message" }))
    .not.toBeInTheDocument();
  expect(childPanel.getByText("Read-only · Provider-managed subagent").elements()).toHaveLength(0);
  // The keyboard lands in the child's own pane, not on the tab that opened it: the strip must
  // not show a focus ring for a tab that was only the way in.
  await expect
    .poll(() => document.activeElement?.closest("[data-subagent-tab]") !== null)
    .toBe(true);
  expect(document.activeElement?.getAttribute("role")).not.toBe("tab");

  await closeSessionTab(companionTabs().getByRole("tab", { name: /Earlier check/ }));
  await expect
    .element(companionTabs().getByRole("tab", { name: /Earlier check/ }))
    .not.toBeInTheDocument();
  // Closing the tab returns to the strip's neighbouring tab; the parent is one click away.
  await userEvent.click(sessionTab(/^Chat/));
  await expect.element(page.getByRole("log", { name: "Chat transcript" })).toBeVisible();
});

test("a subagent row opens the alternate group from its context menu and middle-click", async () => {
  const { seeded, client } = await seedSubagent();
  await renderApp(client, [seeded.href]);
  await page.getByRole("button", { name: "1 subagent" }).click();

  const row = page.getByRole("button", { name: "Earlier check, Completed" });
  await userEvent.click(row, { button: "right" });
  const menu = page.getByRole("menu", { name: "Subagent actions for Earlier check" });
  await expect.element(menu).toBeVisible();
  expect(
    menu
      .getByRole("menuitem")
      .elements()
      .map((element) => element.textContent),
  ).toEqual(["Open", "Open in this group"]);
  await menu.getByRole("menuitem", { name: "Open in this group" }).click();
  await expect.element(sessionTab(/Earlier check/)).toHaveAttribute("aria-selected", "true");
  await expect.element(companionTabs()).not.toBeInTheDocument();

  await closeSessionTab(sessionTab(/Earlier check/));
  await userEvent.click(sessionTab(/^Chat/));
  const subagentRow = page.getByRole("button", { name: "Earlier check, Completed" }).element();
  // Plain Shift and Alt are not activation gestures for a subagent link either.
  for (const modifier of [{ shiftKey: true }, { altKey: true }]) {
    subagentRow.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, ...modifier }),
    );
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(
    sessionTabs()
      .getByRole("tab", { name: /Earlier check/ })
      .elements(),
  ).toHaveLength(0);
  expect(
    companionTabs()
      .getByRole("tab", { name: /Earlier check/ })
      .elements(),
  ).toHaveLength(0);

  subagentRow.dispatchEvent(
    new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 1 }),
  );
  subagentRow.dispatchEvent(
    new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }),
  );
  await expect.element(sessionTab(/Earlier check/)).toHaveAttribute("aria-selected", "true");
});

test("the session menu reloads a chat agent and leaves no notice when nothing diverged", async () => {
  const seeded = await seed();
  await seeded.client.connection.api.sessions.stop({ id: seeded.primary.id });
  await open(seeded);
  await expect.element(sessionTab(/^Chat/)).toBeVisible();

  await userEvent.click(sessionTab(/^Chat/), { button: "right" });
  const menu = page.getByRole("menu", { name: /Session actions for Chat/ });
  await expect.element(menu).toBeVisible();
  await menu.getByRole("menuitem", { name: "Reload agent" }).click();

  await expect
    .poll(
      () =>
        seeded.client.sessions
          .getSnapshot()
          .sessions.find((session) => session.id === seeded.primary.id)?.state,
      { timeout: 10_000, message: "the reloaded chat session" },
    )
    .toBe("running");
  expect(document.querySelector(".visual-workspace-alert")).toBeNull();
  expect(document.querySelector('[data-slot="toast"]')).toBeNull();
});

test("the Reload agent palette row is disabled while the turn is working", async () => {
  const seeded = await seed();
  await open(seeded);
  await expect.element(sessionTab(/^Chat/)).toBeVisible();

  await prefixThen(" ");
  await userEvent.keyboard("reload agent");
  const row = page
    .getByRole("dialog", { name: "Command palette" })
    .getByRole("option", { name: /^Reload agent/ });
  await expect.element(row).toBeVisible();
  // The chat's live watch may not have reported the pending turn yet when the palette opens.
  await expect.element(row).toHaveAttribute("aria-disabled", "true");
  expect(row.element().querySelector("[data-palette-reason]")?.textContent).toBe(
    "The turn is still working.",
  );
});

test("the Reload agent menu item is disabled while the turn is working", async () => {
  const seeded = await seed();
  await open(seeded);
  await expect.element(sessionTab(/^Chat/)).toBeVisible();

  await userEvent.click(sessionTab(/^Chat/), { button: "right" });
  const menu = page.getByRole("menu", { name: /Session actions for Chat/ });
  await expect.element(menu).toBeVisible();
  await expect
    .element(menu.getByRole("menuitem", { name: "Reload agent" }))
    .toHaveAttribute("aria-disabled", "true");
});

test("file tabs disambiguate shared basenames and their menu copies, moves and closes", async () => {
  const client = newClient();
  await expect.poll(() => client.connection.state.getSnapshot().status).toBe("connected");
  const repo = await createGitRepo("repo", [], {
    "src/a/index.ts": "export const a = 1;\n",
    "src/b/index.ts": "export const b = 2;\n",
  });
  const project = await client.connection.api.projects.add({ path: repo });
  const task = await client.connection.api.tasks.create({
    projectId: project.id,
    title: "File tabs",
    workspace: { type: "main-worktree" },
  });
  window.localStorage.setItem(
    `corral.task-tabs.${task.id}`,
    JSON.stringify({
      version: 2,
      tabs: [
        { kind: "file", path: "src/a/index.ts", group: "main", order: 0 },
        { kind: "file", path: "src/b/index.ts", group: "main", order: 1 },
      ],
      active: { main: "file:src/a/index.ts" },
      focused: "main",
      expanded: null,
      companionWidth: 600,
    }),
  );
  const clipboard = stubClipboard(async () => undefined);
  try {
    await renderApp(newClient(), [`/?project=${project.id}&task=${task.id}`]);
    const tabs = sessionTabs();
    const first = tabs.getByRole("tab", { name: "a/index.ts" });
    await expect.element(first).toBeVisible();
    await expect.element(tabs.getByRole("tab", { name: "b/index.ts" })).toBeVisible();
    expect(first.element().querySelector(".visual-tab-glyph svg")?.getAttribute("class")).toContain(
      "lucide-file-code",
    );

    await userEvent.hover(first);
    await expect
      .element(page.getByRole("tooltip").filter({ hasText: "src/a/index.ts" }))
      .toBeVisible();

    await userEvent.click(first, { button: "right" });
    const menu = page.getByRole("menu", { name: "File actions for a/index.ts" });
    await expect.element(menu).toBeVisible();
    expect(
      menu
        .getByRole("menuitem")
        .elements()
        .map((element) => element.textContent),
    ).toEqual(["Open in editor", "Copy path", "Move to other group", "Close"]);
    await menu.getByRole("menuitem", { name: "Copy path" }).click();
    await vi.waitFor(() => expect(clipboard.writeText).toHaveBeenLastCalledWith("src/a/index.ts"));
    await vi.waitFor(() =>
      expect(document.querySelector('[data-slot="toast-title"]')?.textContent).toBe("Path copied"),
    );

    await userEvent.click(tabs.getByRole("tab", { name: "a/index.ts" }), { button: "right" });
    await page
      .getByRole("menu", { name: "File actions for a/index.ts" })
      .getByRole("menuitem", { name: "Move to other group" })
      .click();
    const companion = page.getByRole("tablist", { name: "Companion tabs" });
    await expect.element(companion.getByRole("tab", { name: "a/index.ts" })).toBeVisible();

    await userEvent.click(companion.getByRole("tab", { name: "a/index.ts" }), {
      button: "right",
    });
    await page
      .getByRole("menu", { name: "File actions for a/index.ts" })
      .getByRole("menuitem", { name: "Close" })
      .click();
    await expect.element(companion).not.toBeInTheDocument();
    await expect.element(page.getByRole("tab", { name: "a/index.ts" })).not.toBeInTheDocument();

    // With its shared basename gone, the remaining tab drops the parent qualifier.
    await expect.element(tabs.getByRole("tab", { name: "index.ts" })).toBeVisible();
  } finally {
    clipboard.restore();
  }
});

test("a diverged reload warns and a failed reload reports beside the workspace", async () => {
  const seeded = await seed();
  await seeded.client.connection.api.sessions.stop({ id: seeded.primary.id });
  const client = newClient();
  await expect.poll(() => client.connection.state.getSnapshot().status).toBe("connected");
  const real = client.connection.api;
  const divergence =
    "Reloaded the agent, but its history diverged from Corral's saved timeline. Corral kept its timeline.";
  let failure: Error | undefined;
  Object.assign(client.connection, {
    api: new Proxy(real, {
      get(target, property, receiver) {
        if (property !== "chat") return Reflect.get(target, property, receiver);
        const chat = target.chat;
        return new Proxy(chat, {
          get(chatTarget, chatProperty, chatReceiver) {
            if (chatProperty !== "reload")
              return Reflect.get(chatTarget, chatProperty, chatReceiver);
            return async (input: { sessionId: string }) => {
              if (failure !== undefined) throw failure;
              // Let the real reload reopen the frontend so the app's live watch can reconnect.
              await real.chat.reload(input);
              return { status: "diverged", reason: "prompt 1 differs from the agent's history" };
            };
          },
        });
      },
    }),
  });
  const screen = await renderApp(client, [seeded.href]);
  try {
    await expect.element(sessionTab(/^Chat/)).toBeVisible();
    const reload = async () => {
      await userEvent.click(sessionTab(/^Chat/), { button: "right" });
      const menu = page.getByRole("menu", { name: /Session actions for Chat/ });
      await expect.element(menu).toBeVisible();
      await menu.getByRole("menuitem", { name: "Reload agent" }).click();
    };

    await reload();
    await expect.element(page.getByText(divergence)).toBeVisible();

    failure = new Error("the reload failed");
    await reload();
    await expect.element(page.getByText("the reload failed")).toBeVisible();
  } finally {
    Object.assign(client.connection, { api: real });
    await screen.unmount();
  }
});
