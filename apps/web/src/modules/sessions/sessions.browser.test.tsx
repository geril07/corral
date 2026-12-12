import type { CorralClient } from "@corral/client/corral-client";
import type { AgentKind, Task } from "@corral/protocol/rpc";
import { expect, test, afterEach, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { agentLaunches, setServerEnv } from "../../../test/fake-agents.ts";
import {
  prefixShifted,
  prefixThen,
  realServerClients,
  screenText,
} from "../../../test/real-client.ts";
import {
  appWithProject,
  focusedIsTerminal,
  sessionTabs,
  shellTabs,
  taskWithShell,
} from "../../../test/task-flows.tsx";

const { newClient } = realServerClients();

/** The screen with wrapped lines joined: the test viewport is narrow. */
const wrappedScreen = () => screenText().replaceAll("\n", "");
/** The session tab's accessible name includes the lifecycle badge or the reported agent status. */
const sessionButton = (kind: string, state?: string) =>
  sessionTabs().getByRole("tab", { name: state ? `${kind} ${state}` : new RegExp(`^${kind}$`) });
/** The pane of a session that is not running; its region is named by the state badge. */
const stoppedPane = () => page.getByRole("region", { name: /^(?:stopped|failed) session$/ });
const exitedNotice = () => page.getByRole("status", { name: "terminal exited" });

const restoredEnv: [string, string | null][] = [];
/** Changes the server's environment for this test; undone afterwards. */
async function withServerEnv(name: string, value: string | null) {
  restoredEnv.push([name, await setServerEnv(name, value)]);
}
afterEach(async () => {
  for (const [name, value] of restoredEnv.splice(0).toReversed()) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- restored in reverse order
    await setServerEnv(name, value);
  }
});

function sessionOf(client: CorralClient, kind: string) {
  const session = client.sessions.getSnapshot().sessions.find((each) => each.kind === kind);
  if (!session) throw new Error(`no ${kind} session`);
  return session;
}

/** The argument lists the fake agent was launched with for this session. */
/** The agent argv without Corral's scoped MCP config pair, which every launch carries. */
function withoutToolArgs(argv: readonly string[]): string[] {
  const args: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === "--mcp-config") index++;
    else args.push(argv[index]!);
  }
  return args;
}

async function argvOf(sessionId: string) {
  return (await agentLaunches())
    .filter((launch) => launch.env.CORRAL_SESSION_ID === sessionId)
    .map((launch) => withoutToolArgs(launch.argv));
}

/** Seed an additional managed tab as saved tasks from before this change can have. */
async function openSavedAgent(client: CorralClient, task: Task, kind: AgentKind, status?: string) {
  const session = await client.connection.api.sessions.start({
    taskId: task.id,
    kind,
    view: "terminal",
    size: { cols: 80, rows: 24 },
  });
  await sessionButton(kind, status).click();
  await expect.element(sessionButton(kind, status)).toHaveAttribute("aria-selected", "true");
  await expect.poll(wrappedScreen).toContain(`fake ${kind} ready`);
  return session;
}

test("a saved additional agent tab runs in the task workspace and takes keyboard input", async () => {
  const { client, project } = await appWithProject(newClient());
  const task = await taskWithShell(client, project.id);

  const session = await openSavedAgent(client, task, "claude");

  expect(session).toMatchObject({ taskId: task.id, state: "running" });
  await vi.waitFor(() => expect(focusedIsTerminal()).toBe(true));
  await userEvent.keyboard("hi-there{Enter}");
  await expect.poll(wrappedScreen).toContain("fake claude got: hi-there");
  const launch = (await agentLaunches()).find((each) => each.env.CORRAL_SESSION_ID === session.id);
  expect(launch && withoutToolArgs(launch.argv)).toEqual(["--session-id", session.agentSessionId]);
  expect(launch?.cwd).toBe(task.workspacePath);
});

test("prefix r restarts a stopped saved session and resumes its conversation", async () => {
  const { client, project } = await appWithProject(newClient());
  const task = await taskWithShell(client, project.id);
  const { id, agentSessionId } = await openSavedAgent(client, task, "claude");
  await userEvent.keyboard("remember-me{Enter}");
  await expect.poll(wrappedScreen).toContain("fake claude got: remember-me");

  await client.connection.api.sessions.stop({ id });
  await expect.element(sessionButton("claude", "stopped")).toHaveAttribute("aria-selected", "true");
  await expect.element(stoppedPane()).not.toMatchTextContent("resumes");
  await expect.element(stoppedPane()).not.toMatchTextContent("Enter, or");
  await expect.element(stoppedPane().getByRole("button", { name: "Restart" })).toBeVisible();
  await sessionButton("claude", "stopped").click({ button: "right" });
  await expect.element(page.getByRole("menuitem", { name: "Restart claude" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  expect(sessionOf(client, "claude")).toMatchObject({ state: "stopped", terminalId: null });

  await prefixThen("r");
  await expect.element(sessionButton("claude")).toHaveAttribute("aria-selected", "true");
  await expect.poll(screenText).toContain("fake claude ready");
  await vi.waitFor(async () =>
    expect(await argvOf(id)).toEqual([
      ["--session-id", agentSessionId],
      ["--resume", agentSessionId],
    ]),
  );
  await vi.waitFor(() => expect(focusedIsTerminal()).toBe(true));
});

test("prefix d shelves the task while its agent keeps working, and pressing it again starts nothing", async () => {
  const { client, project } = await appWithProject(newClient());
  const task = await taskWithShell(client, project.id);
  const { id, agentSessionId } = await openSavedAgent(client, task, "claude");
  await userEvent.keyboard("remember-me{Enter}");
  await expect.poll(wrappedScreen).toContain("fake claude got: remember-me");

  await prefixThen("d");
  await expect.element(page.getByRole("button", { name: "Settled (1)" })).toBeVisible();
  // Settle never stops a session: the tab keeps no state word, and the live terminal still answers.
  await expect.element(sessionButton("claude")).toBeVisible();
  expect(sessionOf(client, "claude")).toMatchObject({ state: "running" });
  await userEvent.keyboard("still-here{Enter}");
  await expect.poll(wrappedScreen).toContain("fake claude got: still-here");

  await prefixThen("d");
  await expect.element(page.getByRole("button", { name: /^Settled \(/ })).not.toBeInTheDocument();
  await vi.waitFor(() => expect(sessionOf(client, "claude").state).toBe("running"));
  // Un-settling starts nothing: the same conversation is still the only launch.
  await vi.waitFor(async () =>
    expect(await argvOf(id)).toEqual([["--session-id", agentSessionId]]),
  );
  await expect.poll(wrappedScreen).toContain("fake claude got: still-here");
});

test("the stopped session's pane starts it again", async () => {
  const { client, project } = await appWithProject(newClient());
  const task = await taskWithShell(client, project.id);
  const session = await openSavedAgent(client, task, "pi");
  await client.connection.api.sessions.stop({ id: session.id });
  // Wait for the stop to reach both the tab and the session before the pane's autofocus settles.
  await expect.element(sessionButton("pi", "stopped")).toHaveAttribute("aria-selected", "true");
  await vi.waitFor(() =>
    expect(sessionOf(client, "pi")).toMatchObject({ state: "stopped", terminalId: null }),
  );
  await stoppedPane().getByRole("button", { name: "Restart" }).click();

  await expect.element(sessionButton("pi")).toHaveAttribute("aria-selected", "true");
  await expect.poll(screenText).toContain("fake pi ready");
  expect(sessionOf(client, "pi").state).toBe("running");
});

test("an agent that ends by itself shows its last screen and is stopped until prefix r", async () => {
  const { client, project } = await appWithProject(newClient());
  const task = await taskWithShell(client, project.id);
  await openSavedAgent(client, task, "opencode", "idle");

  await userEvent.keyboard("exit{Enter}");

  await expect.element(sessionButton("opencode", "stopped")).toBeVisible();
  await expect.element(exitedNotice()).toMatchTextContent("alt+a r");
  // The fake TUI paints in the alternate buffer, which keeps no scrollback; this pane's grid is
  // two rows, so the ready banner has scrolled out and only the last painted rows remain. The
  // exact composer border row is layout-dependent; the preserved exit row and status text prove
  // the grid still holds the agent's last screen. A terminal that was reset instead would be blank.
  await expect.poll(wrappedScreen).toContain("exit");
  await expect.poll(wrappedScreen).toContain("Build · fake");

  await prefixThen("r");
  await expect.element(sessionButton("opencode", "idle")).toHaveAttribute("aria-selected", "true");
  await expect.element(exitedNotice()).not.toBeInTheDocument();
});

test("a shell that exits closes its tab instead of showing a notice or a stopped pane", async () => {
  const { client, project } = await appWithProject(newClient());
  await taskWithShell(client, project.id, "Exit");
  await expect.element(shellTabs()).toHaveLength(1);

  await userEvent.keyboard("exit{Enter}");

  await expect.element(shellTabs()).toHaveLength(0);
  await expect.element(exitedNotice()).not.toBeInTheDocument();
  await expect.element(stoppedPane()).not.toBeInTheDocument();
});

test("a shell whose process is already gone loses its tab when the task opens", async () => {
  const { client, project } = await appWithProject(newClient());
  const task = await client.connection.api.tasks.create({
    projectId: project.id,
    title: "Gone shell",
    workspace: { type: "main-worktree" },
  });
  const shell = await client.connection.api.sessions.start({
    taskId: task.id,
    kind: "shell",
    size: { cols: 80, rows: 24 },
  });
  await client.connection.api.sessions.stop({ id: shell.id });

  await page.getByRole("button", { name: /Gone shell/ }).click();

  await expect.element(shellTabs()).toHaveLength(0);
  await expect.element(stoppedPane()).not.toBeInTheDocument();
});

test("a Codex session whose conversation was never identified is unresumable and says it starts a new one", async () => {
  await withServerEnv("FAKE_CODEX_ROLLOUT", "never");
  const { client, project } = await appWithProject(newClient());
  const task = await taskWithShell(client, project.id);
  await openSavedAgent(client, task, "codex");

  await userEvent.keyboard("exit{Enter}");

  await expect.element(sessionButton("codex", "unresumable")).toBeVisible();
  await expect.element(exitedNotice()).toMatchTextContent("will start a new conversation");
});

test("prefix n and p cycle through the task's shells and agents", async () => {
  const { client, project } = await appWithProject(newClient());
  const task = await taskWithShell(client, project.id);
  await openSavedAgent(client, task, "claude");

  await prefixThen("n");
  await expect.element(shellTabs().first()).toHaveAttribute("aria-selected", "true");
  await prefixThen("p");
  await expect.element(sessionButton("claude")).toHaveAttribute("aria-selected", "true");
  await prefixThen("c");
  await expect.element(shellTabs()).toHaveLength(2);
  await prefixThen("p");
  await expect.element(sessionButton("claude")).toHaveAttribute("aria-selected", "true");
  await expect.poll(screenText).toContain("fake claude ready");
});

test("retired chords do nothing; closing a saved agent stops it without deleting its conversation", async () => {
  const { client, project } = await appWithProject(newClient());
  const task = await taskWithShell(client, project.id);
  const { agentSessionId } = await openSavedAgent(client, task, "claude");

  await prefixThen("s");
  await prefixShifted("s");
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await prefixThen("x");
  await prefixShifted("x");
  await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
  await userEvent.keyboard("still-running{Enter}");
  await expect.poll(wrappedScreen).toContain("fake claude got: still-running");
  expect(client.sessions.getSnapshot().sessions).toHaveLength(2);

  await prefixThen("q");
  await expect.element(sessionButton("claude")).not.toBeInTheDocument();
  await expect
    .poll(() => sessionOf(client, "claude"))
    .toMatchObject({
      state: "stopped",
      agentSessionId,
    });
  await expect.element(shellTabs()).toHaveAttribute("aria-selected", "true");
  await vi.waitFor(() => expect(focusedIsTerminal()).toBe(true));
});
