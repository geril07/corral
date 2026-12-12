import type { CorralClient } from "@corral/client/corral-client";
import type { Session } from "@corral/protocol/rpc";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { agentLaunches, setServerEnv } from "../../../test/fake-agents.ts";
import { createGitRepo } from "../../../test/git-repo.ts";
import { writeConfig } from "../../../test/config-command.ts";
import { realServerClients } from "../../../test/real-client.ts";
import { App } from "../../../test/render-app.tsx";
import { appWithProject, taskWithShell } from "../../../test/task-flows.tsx";
import { describeLaunchError } from "./launch-error.ts";

const { newClient } = realServerClients();

const stoppedPane = () => page.getByRole("region", { name: /^(?:stopped|failed) session$/ });

const PROFILES = {
  profiles: {
    "claude-gateway": { name: "Claude gateway", agent: "claude", model: "claude-sonnet-4-5" },
    "opencode-team": { name: "OpenCode team", agent: "opencode" },
  },
};

const ENV_PROFILE = {
  profiles: {
    "claude-env": {
      name: "Claude env",
      agent: "claude",
      model: "claude-sonnet-4-5",
      env: [{ targetName: "ANTHROPIC_AUTH_TOKEN", fromEnv: "PROFILE_MISSING_TOKEN" }],
    },
  },
};

const restoredEnv: [string, string | null][] = [];
async function withServerEnv(name: string, value: string | null) {
  restoredEnv.push([name, await setServerEnv(name, value)]);
}
afterEach(async () => {
  for (const [name, value] of restoredEnv.splice(0).toReversed()) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- restored in reverse order
    await setServerEnv(name, value);
  }
});

async function applyConfig(client: CorralClient, value: object, profiles: number) {
  await writeConfig(value);
  await vi.waitFor(() => expect(client.config.getSnapshot().profiles).toHaveLength(profiles));
}

function sessionOf(client: CorralClient, kind: Session["kind"]): Session {
  const session = client.sessions.getSnapshot().sessions.find((each) => each.kind === kind);
  if (!session) throw new Error(`no ${kind} session`);
  return session;
}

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

test("a revision pinned before a config edit is refused by the real RPC with no session", async () => {
  const { client, project } = await appWithProject(newClient());
  await taskWithShell(client, project.id, "Revision race");
  await applyConfig(client, PROFILES, 2);
  const task = client.tasks.getSnapshot().tasks[0]!;
  const revisionA = client.config
    .getSnapshot()
    .profiles.find((profile) => profile.id === "claude-gateway")?.revision;
  const before = client.sessions.getSnapshot().sessions.length;

  await applyConfig(
    client,
    {
      profiles: {
        "claude-gateway": { name: "Claude gateway", agent: "claude", model: "claude-haiku-4" },
      },
    },
    1,
  );
  const revisionB = client.config
    .getSnapshot()
    .profiles.find((profile) => profile.id === "claude-gateway")?.revision;
  expect(revisionB).not.toBe(revisionA);

  const error: unknown = await client.connection.api.sessions
    .start({
      taskId: task.id,
      kind: "claude",
      size: { cols: 80, rows: 24 },
      profileId: "claude-gateway",
      expectedProfileRevision: revisionA!,
    })
    .catch((caught: unknown) => caught);
  expect(error).toMatchObject({ code: "LAUNCH_PROFILE_CHANGED", data: { id: "claude-gateway" } });
  expect(describeLaunchError(error)).toContain("changed on the server");
  expect(
    (await agentLaunches()).filter((launch) => launch.env.CORRAL_TASK_ID === task.id),
  ).toHaveLength(0);
  expect(client.sessions.getSnapshot().sessions).toHaveLength(before);
  expect(
    client.sessions.getSnapshot().sessions.filter((session) => session.kind === "claude"),
  ).toHaveLength(0);

  const session = await client.connection.api.sessions.start({
    taskId: task.id,
    kind: "claude",
    size: { cols: 80, rows: 24 },
    profileId: "claude-gateway",
    expectedProfileRevision: revisionB,
  });
  expect(session.launch).toMatchObject({
    profile: { id: "claude-gateway" },
    model: "claude-haiku-4",
  });
  await expect
    .poll(() => argvOf(session.id))
    .toEqual([["--model", "claude-haiku-4", "--session-id", session.agentSessionId]]);
});

test("a client that connects after a failed restart sees the safe launchError on the stopped session", async () => {
  await withServerEnv("PROFILE_MISSING_TOKEN", "not-a-real-token");
  const first = newClient();
  const firstApp = await render(<App client={first} />);
  await vi.waitFor(() => expect(first.projects.getSnapshot().loaded).toBe(true));

  const repo = await createGitRepo("late-profile");
  const project = await first.connection.api.projects.add({ path: repo });
  const task = await first.connection.api.tasks.create({
    projectId: project.id,
    title: "Late",
    workspace: { type: "main-worktree" },
  });
  await applyConfig(first, ENV_PROFILE, 1);
  const session = await first.connection.api.sessions.start({
    taskId: task.id,
    kind: "claude",
    size: { cols: 80, rows: 24 },
    profileId: "claude-env",
  });
  await vi.waitFor(() => expect(sessionOf(first, "claude").state).toBe("running"));

  await first.connection.api.sessions.stop({ id: session.id });
  await withServerEnv("PROFILE_MISSING_TOKEN", null);
  const error: unknown = await first.connection.api.sessions
    .restart({ id: session.id, size: { cols: 80, rows: 24 } })
    .catch((thrown: unknown) => thrown);
  expect(error).toMatchObject({ code: "LAUNCH_ENV_MISSING" });
  expect(describeLaunchError(error)).toContain("no environment variable PROFILE_MISSING_TOKEN");
  await firstApp.unmount();

  const late = newClient();
  await render(
    <App
      client={late}
      initialEntries={[`/?project=${project.id}&task=${task.id}&entry=${session.id}`]}
    />,
  );
  await expect.element(stoppedPane()).toBeVisible();
  await expect
    .element(stoppedPane().getByRole("alert"))
    .toMatchTextContent("no environment variable PROFILE_MISSING_TOKEN");
  await expect.element(stoppedPane().getByRole("alert")).toMatchTextContent("Last start failed");
  expect(sessionOf(late, "claude").launchError).toContain("PROFILE_MISSING_TOKEN");
});

test("OpenCode's missing model capability is refused by the server, not simulated in the UI", async () => {
  const client = newClient();
  await render(<App client={client} />);
  await vi.waitFor(() => expect(client.projects.getSnapshot().loaded).toBe(true));

  const repo = await createGitRepo("opencode-model");
  const project = await client.connection.api.projects.add({ path: repo });
  const task = await client.connection.api.tasks.create({
    projectId: project.id,
    title: "No model",
    workspace: { type: "main-worktree" },
  });
  const error: unknown = await client.connection.api.sessions
    .start({
      taskId: task.id,
      kind: "opencode",
      size: { cols: 80, rows: 24 },
      model: "gpt-5-codex",
    })
    .catch((thrown: unknown) => thrown);

  expect(error).toMatchObject({ code: "LAUNCH_MODEL_UNSUPPORTED" });
  expect(describeLaunchError(error)).toBe("opencode has no model choice at launch.");
});

test("the live picker follows model-specific thinking and refuses another agent", async () => {
  const { client, project } = await appWithProject(newClient());
  await applyConfig(
    client,
    { profiles: { "pi-work": { name: "pi work", agent: "pi", model: "stub-1" } } },
    1,
  );
  const task = await client.connection.api.tasks.create({
    projectId: project.id,
    title: "Shared picker",
    workspace: { type: "main-worktree" },
  });
  await page.getByRole("button", { name: /Shared picker/ }).click();
  await client.connection.api.sessions.start({
    taskId: task.id,
    kind: "pi",
    view: "chat",
    size: { cols: 80, rows: 24 },
  });
  await expect.element(page.getByRole("button", { name: "Model Stub One" })).toBeVisible();
  expect(sessionOf(client, "pi")).toMatchObject({ view: "chat", terminalId: null });
  const message = page.getByRole("textbox", { name: "Message" });
  await message.fill("Keep the original chat draft");
  await page.getByRole("button", { name: "Model Stub One" }).click();
  const models = page.getByRole("dialog", { name: "Chat model" });
  await models.getByRole("option", { name: /Stub Two/ }).click();
  // Selecting a model closes the picker; the level control is the separate step.
  await expect.element(models).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Model Stub Two" })).toBeVisible();
  await page.getByRole("button", { name: /^Reasoning/ }).click();
  const levels = page.getByRole("dialog", { name: "Reasoning level" });
  await expect.element(levels).toBeVisible();
  await expect.element(levels.getByRole("button", { name: "max", exact: true })).toBeVisible();
  await expect
    .element(levels.getByRole("button", { name: "low", exact: true }))
    .not.toBeInTheDocument();
  await levels.getByRole("button", { name: "max", exact: true }).click();
  // The exact option commits with its model and closes, returning focus to the composer.
  await expect.element(levels).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Reasoning max" })).toBeVisible();
  await expect.element(message).toHaveValue("Keep the original chat draft");
  await expect.element(message).toHaveFocus();
  await page.getByRole("button", { name: "Model Stub Two" }).click();
  const profile = models.getByRole("radio", { name: /pi work/ });
  await expect.element(profile).not.toHaveAttribute("aria-disabled", "true");
  await profile.click();
  // Browsing the profile only filters the catalog; its model row commits the switch.
  await expect.element(models.getByRole("option", { name: /Stub One/ })).toBeVisible();
  await models.getByRole("option", { name: /Stub One/ }).click();
  await expect.element(models).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("status", { name: "Staged provider switch" }))
    .toHaveTextContent("Next turn: pi work");
  await page.getByRole("button", { name: "Cancel provider switch" }).click();
  await expect
    .element(page.getByRole("status", { name: "Staged provider switch" }))
    .not.toBeInTheDocument();
  // The task's one chat stays one session: staging a switch never spawns a second session.
  await vi.waitFor(() => expect(client.sessions.getSnapshot().sessions).toHaveLength(1));
  await expect.element(message).toHaveValue("Keep the original chat draft");
});

test("a configured local ACP agent stages a provider switch by its label", async () => {
  const { client, project } = await appWithProject(newClient());
  await writeConfig({
    acpAgents: { "my-acp": { label: "My ACP Agent", command: "agy" } },
  });
  await vi.waitFor(() =>
    expect(client.config.getSnapshot().config.acpAgents["my-acp"]).toBeDefined(),
  );
  const task = await client.connection.api.tasks.create({
    projectId: project.id,
    title: "ACP switch",
    workspace: { type: "main-worktree" },
  });
  await page.getByRole("button", { name: /ACP switch/ }).click();
  await client.connection.api.sessions.start({
    taskId: task.id,
    kind: "pi",
    view: "chat",
    size: { cols: 80, rows: 24 },
  });
  await expect.element(page.getByRole("button", { name: "Model Stub One" })).toBeVisible();
  await page.getByRole("button", { name: "Model Stub One" }).click();
  const models = page.getByRole("dialog", { name: "Chat model" });
  const acp = models.getByRole("radio", { name: "My ACP Agent", exact: true });
  await expect.element(acp).toBeVisible();
  await expect.element(acp).not.toHaveAttribute("aria-disabled", "true");
  await acp.click();
  // The ACP catalog may not enumerate models; its explicit native launch is a center row.
  const nativeChoice = models.getByRole("option", { name: /^Configured default/ });
  await expect.element(nativeChoice).toBeVisible();
  await nativeChoice.click();
  await expect.element(models).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("status", { name: "Staged provider switch" }))
    .toHaveTextContent("Next turn: My ACP Agent");

  await writeConfig(null);
  await vi.waitFor(() =>
    expect(client.config.getSnapshot().config.acpAgents["my-acp"]).toBeUndefined(),
  );
});

test("browsing the rail stages nothing; a model row commits the switch", async () => {
  const { client, project } = await appWithProject(newClient());
  await applyConfig(
    client,
    { profiles: { "pi-work": { name: "pi work", agent: "pi", model: "stub-1" } } },
    1,
  );
  const task = await client.connection.api.tasks.create({
    projectId: project.id,
    title: "Browse only",
    workspace: { type: "main-worktree" },
  });
  await page.getByRole("button", { name: /Browse only/ }).click();
  await client.connection.api.sessions.start({
    taskId: task.id,
    kind: "pi",
    view: "chat",
    size: { cols: 80, rows: 24 },
  });
  await expect.element(page.getByRole("button", { name: "Model Stub One" })).toBeVisible();
  const message = page.getByRole("textbox", { name: "Message" });
  await message.fill("Keep the unsent draft");
  const staged = page.getByRole("status", { name: "Staged provider switch" });

  await page.getByRole("button", { name: "Model Stub One" }).click();
  const models = page.getByRole("dialog", { name: "Chat model" });
  await models.getByRole("radio", { name: /pi work/ }).click();
  await userEvent.keyboard("{Escape}");
  await expect.element(models).not.toBeInTheDocument();
  // Exploring the profile changes neither the next target nor the draft.
  await expect.element(staged).not.toBeInTheDocument();
  await expect.element(message).toHaveValue("Keep the unsent draft");

  await page.getByRole("button", { name: "Model Stub One" }).click();
  const reopened = page.getByRole("dialog", { name: "Chat model" });
  // Reopening still starts on the running agent, not the merely browsed one.
  await expect.element(reopened.getByRole("radio", { name: "pi", exact: true })).toBeChecked();
  await reopened.getByRole("radio", { name: /pi work/ }).click();
  await expect.element(reopened.getByRole("option", { name: /Stub One/ })).toBeVisible();
  await reopened.getByRole("option", { name: /Stub One/ }).click();
  await expect.element(reopened).not.toBeInTheDocument();
  await expect.element(staged).toHaveTextContent("Next turn: pi work / stub-1");
  await expect.element(message).toHaveValue("Keep the unsent draft");

  await page.getByRole("button", { name: "Cancel provider switch" }).click();
  await page.getByRole("button", { name: "Model Stub One" }).click();
  const afterCancel = page.getByRole("dialog", { name: "Chat model" });
  await expect.element(afterCancel.getByRole("radio", { name: "pi", exact: true })).toBeChecked();
});
