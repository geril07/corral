import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { reportBody } from "../../../test/osc7501.ts";
import { realServerClients, screenText } from "../../../test/real-client.ts";
import { appWithProject, focusedIsTerminal, sessionTab } from "../../../test/task-flows.tsx";

const { newClient } = realServerClients();

const card = (title: string) => page.getByRole("button", { name: new RegExp(title) });
const cardRoot = (title: string) => {
  const root = card(title).element().closest(".visual-task-card");
  if (!(root instanceof HTMLElement)) throw new Error(`no card for ${title}`);
  return root;
};
const cardStatus = (title: string) => {
  const status = cardRoot(title).querySelector(".visual-task-status");
  return status instanceof HTMLElement ? status : undefined;
};
const cardStatusText = (title: string) => cardStatus(title)?.textContent ?? "";
const claudeButton = () => sessionTab(/^claude/);

/** What the agent in the focused terminal is told to print: an OSC 7501 report. */
const report = (fields: Parameters<typeof reportBody>[0]) =>
  userEvent.keyboard(`osc ${reportBody(fields)}{Enter}`);

/** A task whose primary session is the fake Claude terminal, so its card follows that status. */
async function taskWithClaude(
  client: ReturnType<typeof newClient>,
  projectId: string,
  title: string,
) {
  await client.connection.api.tasks.create({
    projectId,
    title,
    prompt: title,
    agent: { kind: "claude", view: "terminal" },
    workspace: { type: "main-worktree" },
  });
  await card(title).click();
  await expect.poll(screenText).toContain("fake claude ready");
  // Selecting a card leaves the keyboard on it; the status report is typed into the terminal.
  await userEvent.click(page.getByRole("region", { name: "active terminal" }));
  await vi.waitFor(() => expect(focusedIsTerminal()).toBe(true));
}

test("a blocked agent shows on its session and task card, and done updates both", async () => {
  const { client, project } = await appWithProject(newClient());
  await taskWithClaude(client, project.id, "Alpha");

  await report({ state: "blocked", kind: "permission", msg: "Run rm -rf build?" });
  // The card and the selected session tab both name what needs attention.
  await expect.poll(() => cardStatusText("Alpha")).toContain("Blocked");
  expect(cardStatus("Alpha")?.getAttribute("data-tone")).toBe("blocked");
  await expect.element(claudeButton()).toHaveAccessibleName(/blocked/i);

  // A second task becomes current; Alpha's sessions stay with Alpha.
  await client.connection.api.tasks.create({
    projectId: project.id,
    title: "Beta",
    workspace: { type: "main-worktree" },
  });
  await card("Beta").click();
  await expect.element(claudeButton()).not.toBeInTheDocument();

  await card("Alpha").click();
  await expect.element(card("Alpha")).toHaveAttribute("aria-current", "true");
  await expect.element(claudeButton()).toHaveAttribute("aria-selected", "true");
  await userEvent.click(page.getByRole("region", { name: "active terminal" }));
  await vi.waitFor(() => expect(focusedIsTerminal()).toBe(true));

  await report({ state: "done", msg: "All green" });
  // The selected task is marked seen: the tab keeps the completion, while the card fades from
  // the unseen green Done to the neutral age. The unseen card is covered by its own test below.
  await expect.element(claudeButton()).toHaveAccessibleName(/done/i);
  await expect.poll(() => cardStatusText("Alpha")).not.toContain("Done");
  expect(cardStatus("Alpha")?.getAttribute("data-tone")).toBe("neutral");
});

test("an agent exit drops the working status it had", async () => {
  const { client, project } = await appWithProject(newClient());
  await taskWithClaude(client, project.id, "Alpha");
  await report({ state: "working" });
  await expect.poll(() => cardStatusText("Alpha")).toContain("Working");

  await userEvent.keyboard("exit{Enter}");
  await expect.element(sessionTab("claude stopped")).toBeVisible();
  await expect.poll(() => cardStatusText("Alpha")).not.toContain("Working");
});

test("the card names working, blocked and error as the agent reports them", async () => {
  const { client, project } = await appWithProject(newClient());
  await taskWithClaude(client, project.id, "Colored");

  await report({ state: "working" });
  await expect.poll(() => cardStatusText("Colored")).toContain("Working");

  await report({ state: "blocked", kind: "question", msg: "Which branch?" });
  await expect.poll(() => cardStatusText("Colored")).toContain("Blocked");

  await report({ state: "error", msg: "The agent stopped" });
  await expect.poll(() => cardStatusText("Colored")).toContain("Error");
});

/**
 * The server-owned seen mark fades a completed card when its task is opened. The routed shell
 * marks the selected task once per task/seenAt/status update.
 */
test("opening a task clears its unseen done mark while the session keeps its state", async () => {
  const { client, project } = await appWithProject(newClient());
  await taskWithClaude(client, project.id, "Seen");
  await client.connection.api.tasks.create({
    projectId: project.id,
    title: "Away",
    workspace: { type: "main-worktree" },
  });
  await card("Away").click();

  const session = client.sessions
    .getSnapshot()
    .sessions.find((candidate) => candidate.kind === "claude")!;
  const stream = client.attach(session.terminalId!, {
    write: () => undefined,
    reset: () => undefined,
    resize: () => undefined,
  });
  await vi.waitFor(() => expect(stream.state.getSnapshot().status).toBe("connected"));
  stream.input(`osc ${reportBody({ state: "done", msg: "All green" })}\n`);
  await expect.poll(() => cardStatusText("Seen")).toContain("Done");

  await card("Seen").click();
  await expect.poll(() => cardStatusText("Seen")).not.toContain("Done");
  await expect.element(claudeButton()).toHaveAccessibleName(/done/i);
  stream.close();
});
