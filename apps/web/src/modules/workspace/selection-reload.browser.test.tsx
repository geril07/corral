import type { Task } from "@corral/protocol/rpc";
import { expect, test } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { createGitRepo } from "../../../test/git-repo.ts";
import { realServerClients } from "../../../test/real-client.ts";
import { renderApp } from "../../../test/render-app.tsx";

const { newClient } = realServerClients();
const SIZE = { cols: 80, rows: 24 };
const tab = (name: string | RegExp) =>
  page.getByRole("tablist", { name: "Sessions" }).getByRole("tab", { name });

async function seed(
  secondKind: "terminal" | "claude",
  label?: string,
  title = "Two sessions",
): Promise<{
  task: Task;
  secondId: string;
  href: string;
}> {
  const setup = newClient();
  await expect.poll(() => setup.connection.state.getSnapshot().status).toBe("connected");
  const { api } = setup.connection;
  const project = await api.projects.add({ path: await createGitRepo("repo") });
  const task = await api.tasks.create({
    projectId: project.id,
    title,
    workspace: { type: "new-branch" },
  });
  await api.terminals.create({ taskId: task.id, size: SIZE });
  let secondId: string;
  if (secondKind === "terminal") {
    const second = await api.terminals.create({ taskId: task.id, size: SIZE });
    if (label !== undefined) await api.terminals.setLabel({ id: second.id, label });
    secondId = second.id;
  } else {
    const second = await api.sessions.start({ taskId: task.id, kind: secondKind, size: SIZE });
    if (label !== undefined) await api.sessions.setLabel({ id: second.id, label });
    secondId = second.id;
  }
  return { task, secondId, href: `/?task=${task.id}` };
}

test("a fresh client restores a selected non-first agent session", async () => {
  const { href } = await seed("claude");
  const first = await renderApp(newClient(), [href]);
  const transcript = () => page.getByRole("log", { name: "Chat transcript" });
  await tab(/^claude/).click();
  await expect.element(tab(/^claude/)).toHaveAttribute("aria-selected", "true");
  await expect.element(transcript()).toBeVisible();
  await first.unmount();

  await renderApp(newClient(), [href]);
  await expect.element(tab(/^claude/)).toHaveAttribute("aria-selected", "true");
  await expect.element(tab(/^shell/)).not.toHaveAttribute("aria-selected", "true");
  await expect.element(transcript()).toBeVisible();
});

test("a fresh client restores a selected renamed non-first terminal", async () => {
  const { href } = await seed("terminal", "deploy shell");
  const first = await renderApp(newClient(), [href]);
  await tab(/^deploy shell/).click();
  await expect.element(tab(/^deploy shell/)).toHaveAttribute("aria-selected", "true");
  await first.unmount();

  await renderApp(newClient(), [href]);
  await expect.element(tab(/^deploy shell/)).toHaveAttribute("aria-selected", "true");
  await expect.element(tab(/^shell$/)).not.toHaveAttribute("aria-selected", "true");
});

test("task route changes and Back/Forward follow the task URL", async () => {
  const first = await seed("terminal");
  const second = await seed("terminal", undefined, "Another task");
  const screen = await renderApp(newClient(), [first.href]);
  await expect.element(page.getByRole("heading", { name: first.task.title })).toBeVisible();
  screen.history.push(second.href);
  await expect.element(page.getByRole("heading", { name: second.task.title })).toBeVisible();
  screen.history.back();
  await expect.element(page.getByRole("heading", { name: first.task.title })).toBeVisible();
  screen.history.forward();
  await expect.element(page.getByRole("heading", { name: second.task.title })).toBeVisible();
});

test("a closed selected terminal falls back to the remaining terminal on reopen", async () => {
  const { href, secondId } = await seed("terminal");
  const screen = await renderApp(newClient(), [href]);
  await tab(/^shell$/)
    .nth(1)
    .click();
  await expect.element(tab(/^shell$/).nth(1)).toHaveAttribute("aria-selected", "true");
  await screen.unmount();
  const setup = newClient();
  await expect.poll(() => setup.connection.state.getSnapshot().status).toBe("connected");
  await setup.connection.api.terminals.close({ id: secondId });

  await renderApp(newClient(), [href]);
  await expect.element(tab(/^shell$/)).toHaveLength(1);
  await expect.element(tab(/^shell$/)).toHaveAttribute("aria-selected", "true");
});
