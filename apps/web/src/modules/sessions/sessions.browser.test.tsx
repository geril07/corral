import type { CorralClient } from "@corral/client/corral-client";
import type { AgentKind, Task } from "@corral/protocol/rpc";
import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { agentLaunches } from "../../../test/fake-agents.ts";
import { prefixShifted, prefixThen, realServerClients } from "../../../test/real-client.ts";
import {
  appWithProject,
  focusedIsTerminal,
  sessionTabs,
  shellTabs,
  taskWithShell,
} from "../../../test/task-flows.tsx";

const { newClient } = realServerClients();

const transcript = () => page.getByRole("log", { name: "Chat transcript" });
/** The session tab's accessible name includes the lifecycle badge or the reported agent status. */
const sessionButton = (kind: string, state?: string) =>
  sessionTabs().getByRole("tab", { name: state ? `${kind} ${state}` : new RegExp(`^${kind}$`) });

function sessionOf(client: CorralClient, kind: string) {
  const session = client.sessions.getSnapshot().sessions.find((each) => each.kind === kind);
  if (!session) throw new Error(`no ${kind} session`);
  return session;
}

/** The launches of one Corral session, without the catalog probes that carry no session id. */
async function launchesOf(sessionId: string) {
  return (await agentLaunches()).filter((launch) => launch.env.CORRAL_SESSION_ID === sessionId);
}

/** Starts an agent in the current task and selects its chat tab. */
async function openAgent(client: CorralClient, task: Task, kind: AgentKind) {
  const session = await client.connection.api.sessions.start({
    taskId: task.id,
    kind,
    size: { cols: 80, rows: 24 },
  });
  await sessionButton(kind).click();
  await expect.element(sessionButton(kind)).toHaveAttribute("aria-selected", "true");
  await expect.element(transcript()).toBeVisible();
  return session;
}

test("an agent session runs as chat in the task's workspace and takes no terminal", async () => {
  const { client, project } = await appWithProject(newClient());
  const task = await taskWithShell(client, project.id);

  const session = await openAgent(client, task, "claude");

  expect(session).toMatchObject({ taskId: task.id, state: "running" });
  await vi.waitFor(async () => {
    const [launch] = await launchesOf(session.id);
    expect(launch?.cwd).toBe(task.workspacePath);
  });
});

test("a stopped chat session restarts from prefix r and resumes its conversation", async () => {
  const { client, project } = await appWithProject(newClient());
  const task = await taskWithShell(client, project.id);
  const { id, agentSessionId } = await openAgent(client, task, "claude");

  await client.connection.api.sessions.stop({ id });
  await expect.element(sessionButton("claude", "stopped")).toBeVisible();
  expect(sessionOf(client, "claude")).toMatchObject({ state: "stopped" });

  await prefixThen("r");
  await expect.element(sessionButton("claude")).toHaveAttribute("aria-selected", "true");
  await expect.element(transcript()).toBeVisible();
  await vi.waitFor(() => expect(sessionOf(client, "claude").state).toBe("running"));

  // The restarted frontend keeps the same native conversation, not a new one. The Claude SDK
  // spawns its CLI lazily on the first message, so the conversation id is the evidence here.
  expect(sessionOf(client, "claude").agentSessionId).toBe(agentSessionId);
});

test("prefix d shelves the task while its agent keeps running, and pressing it again starts nothing", async () => {
  const { client, project } = await appWithProject(newClient());
  const task = await taskWithShell(client, project.id);
  const { id, agentSessionId } = await openAgent(client, task, "claude");
  await vi.waitFor(async () => expect(await launchesOf(id)).toHaveLength(1));

  await prefixThen("d");
  await expect.element(page.getByRole("button", { name: "Settled (1)" })).toBeVisible();
  // Settle never stops a session: the tab keeps no state word and the chat stays mounted.
  await expect.element(sessionButton("claude")).toBeVisible();
  await expect.element(transcript()).toBeVisible();
  expect(sessionOf(client, "claude")).toMatchObject({ state: "running" });

  await prefixThen("d");
  await expect.element(page.getByRole("button", { name: /^Settled \(/ })).not.toBeInTheDocument();
  await vi.waitFor(() => expect(sessionOf(client, "claude").state).toBe("running"));
  // Un-settling starts nothing: the same conversation is still the only launch.
  expect(sessionOf(client, "claude").agentSessionId).toBe(agentSessionId);
  await vi.waitFor(async () => expect(await launchesOf(id)).toHaveLength(1));
});

test("a shell that exits closes its tab instead of showing a notice or a stopped pane", async () => {
  const { client, project } = await appWithProject(newClient());
  await taskWithShell(client, project.id, "Exit");
  await expect.element(shellTabs()).toHaveLength(1);

  await userEvent.keyboard("exit{Enter}");

  await expect.element(shellTabs()).toHaveLength(0);
  await expect
    .element(page.getByRole("region", { name: /^(?:stopped|failed) session$/ }))
    .not.toBeInTheDocument();
});

test("a task terminal that was closed before the task opens leaves no tab behind", async () => {
  const { client, project } = await appWithProject(newClient());
  const task = await client.connection.api.tasks.create({
    projectId: project.id,
    title: "Gone shell",
    workspace: { type: "main-worktree" },
  });
  const terminal = await client.connection.api.terminals.create({
    taskId: task.id,
    size: { cols: 80, rows: 24 },
  });
  await client.connection.api.terminals.close({ id: terminal.id });

  await page.getByRole("button", { name: /Gone shell/ }).click();

  await expect.element(shellTabs()).toHaveLength(0);
  await expect
    .element(page.getByRole("region", { name: /^(?:stopped|failed) session$/ }))
    .not.toBeInTheDocument();
});

test("prefix n and p cycle through the task's shells and agent", async () => {
  const { client, project } = await appWithProject(newClient());
  const task = await taskWithShell(client, project.id);
  await openAgent(client, task, "claude");

  await prefixThen("n");
  await expect.element(shellTabs().first()).toHaveAttribute("aria-selected", "true");
  await prefixThen("p");
  await expect.element(sessionButton("claude")).toHaveAttribute("aria-selected", "true");
  await prefixThen("c");
  await expect.element(shellTabs()).toHaveLength(2);
  await expect.element(shellTabs().nth(1)).toHaveAttribute("aria-selected", "true");
  await prefixThen("p");
  await expect.element(shellTabs().first()).toHaveAttribute("aria-selected", "true");
  await prefixThen("p");
  await expect.element(sessionButton("claude")).toHaveAttribute("aria-selected", "true");
  await expect.element(transcript()).toBeVisible();
  await expect.element(page.getByRole("textbox", { name: "Message" })).toHaveFocus();
});

test("retired chords do nothing; closing a saved agent stops it without deleting its conversation", async () => {
  const { client, project } = await appWithProject(newClient());
  const task = await taskWithShell(client, project.id);
  const { agentSessionId } = await openAgent(client, task, "claude");

  await prefixThen("s");
  await prefixShifted("s");
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await prefixThen("x");
  await prefixShifted("x");
  await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
  expect(client.sessions.getSnapshot().sessions).toHaveLength(1);
  expect(
    client.terminals.getSnapshot().terminals.filter((terminal) => terminal.taskId === task.id),
  ).toHaveLength(1);

  await prefixThen("q");
  await expect.element(sessionButton("claude")).not.toBeInTheDocument();
  await expect
    .poll(() => sessionOf(client, "claude"))
    .toMatchObject({ state: "stopped", agentSessionId });
  await expect.element(shellTabs()).toHaveAttribute("aria-selected", "true");
  await vi.waitFor(() => expect(focusedIsTerminal()).toBe(true));
});
