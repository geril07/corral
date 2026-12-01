import type {
  ChatCapabilitiesSnapshot,
  ChatCapabilitiesStore,
} from "@corral/client/chat-capabilities-store";
import type { CorralClient } from "@corral/client/corral-client";
import { Store } from "@corral/client/store";
import type { AgentAvailability } from "@corral/protocol/config";
import type { ChatDriverCapabilities } from "@corral/protocol/chat";
import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { writeConfig } from "../../../test/config-command.ts";
import { prefixThen, realServerClients } from "../../../test/real-client.ts";
import { appWithProject, promptField, titleField } from "../../../test/task-flows.tsx";

const { newClient } = realServerClients();
const CHAT_CHECK_FAILED = "Could not check Chat availability.";

const composer = () => page.getByRole("form", { name: "New task" });
const createButton = () => composer().getByRole("button", { name: /Create task|Creating task/ });
const agentButton = () => composer().getByRole("button", { name: /^Agent / });
const agentDialog = () => page.getByRole("dialog", { name: "Agent and model" });
const projectChoice = () => page.getByRole("dialog", { name: "New task" });

const PI: ChatDriverCapabilities = {
  kind: "pi",
  steer: true,
  followUp: true,
  approvals: true,
  modelSwitch: true,
  reasoningLevels: true,
  terminalView: "handoff-only",
};

async function openDraft(projectName: string) {
  await prefixThen("t");
  const choice = projectChoice();
  if (choice.elements().length > 0)
    await choice.getByRole("option", { name: new RegExp(projectName) }).click();
  await expect.element(promptField()).toBeVisible();
}

/** The config's build fact list, over the real snapshot; omitted agents stay unknown. */
function withAgentAvailability(
  client: CorralClient,
  agents: readonly AgentAvailability[],
): CorralClient {
  const snapshot = client.config.getSnapshot();
  const config = new Store({ ...snapshot, agents });
  return {
    ...client,
    config: {
      subscribe: config.subscribe,
      getSnapshot: config.getSnapshot,
      failure: client.config.failure,
      retry: () => undefined,
      close: () => undefined,
    },
  };
}

/** A capabilities answer whose Retry the test decides: a repeated failure stays retryable. */
function withCapabilities(client: CorralClient) {
  const snapshot = new Store<ChatCapabilitiesSnapshot>({
    loaded: false,
    failed: true,
    drivers: [],
  });
  let succeeds = false;
  const retry = vi.fn<() => void>(() => {
    snapshot.set(
      succeeds
        ? { loaded: true, failed: false, drivers: [PI] }
        : { loaded: false, failed: true, drivers: [] },
    );
  });
  const capabilities: ChatCapabilitiesStore = {
    subscribe: snapshot.subscribe,
    getSnapshot: snapshot.getSnapshot,
    retry,
    close: () => undefined,
  };
  return {
    client: { ...client, chatCapabilities: capabilities },
    retry,
    succeed: () => {
      succeeds = true;
    },
  };
}

/** A model catalog that refuses until the user has retried twice. */
function withCatalogRetry(client: CorralClient): CorralClient {
  const catalog = client.connection.api.models.catalog.bind(client.connection.api.models);
  let failures = 2;
  const api = new Proxy(client.connection.api, {
    get(target, property, receiver) {
      if (property !== "models") return Reflect.get(target, property, receiver);
      const models = Reflect.get(target, property, receiver) as object;
      return new Proxy(models, {
        get(modelTarget, modelProperty, modelReceiver) {
          if (modelProperty !== "catalog") {
            return Reflect.get(modelTarget, modelProperty, modelReceiver);
          }
          return async (input: Parameters<typeof catalog>[0]) => {
            if (failures > 0) {
              failures -= 1;
              throw new Error("the catalog is busy");
            }
            return catalog(input);
          };
        },
      });
    },
  });
  return { ...client, connection: { ...client.connection, api } };
}

async function chatDefaults(client: CorralClient) {
  await writeConfig(`[tasks]\nview = "chat"\nagent = "pi"\n`);
  await vi.waitFor(() => {
    expect(client.config.getSnapshot().config.tasks.view.value).toBe("chat");
    expect(client.config.getSnapshot().config.tasks.agent.value).toBe("pi");
  });
}

test("an unknown Chat support failure keeps the prompt and offers Retry or Use Terminal", async () => {
  const real = newClient();
  await chatDefaults(real);
  const capabilities = withCapabilities(real);
  const client = withAgentAvailability(capabilities.client, []);
  const { project, rendered: screen } = await appWithProject(client);

  try {
    await openDraft(project.name);
    const prompt = "Keep this Chat prompt through recovery";
    await promptField().fill(prompt);
    await expect.element(createButton()).toBeDisabled();

    await agentButton().click();
    const dialog = agentDialog();
    await expect.element(dialog.getByText(CHAT_CHECK_FAILED)).toBeVisible();
    const retry = dialog.getByRole("button", { name: "Retry", exact: true });
    await retry.click();
    expect(capabilities.retry).toHaveBeenCalledTimes(1);
    // A repeated failure is still a failure with a way out, not a permanent block.
    await expect.element(dialog.getByText(CHAT_CHECK_FAILED)).toBeVisible();

    // Opening Terminal starts nothing and gives a direct way back to the same draft.
    await dialog.getByRole("button", { name: "Use Terminal" }).click();
    await expect.element(titleField()).toBeVisible();
    await expect.element(promptField()).not.toBeInTheDocument();
    await expect.element(createButton()).toBeEnabled();
    expect(client.tasks.getSnapshot().tasks).toEqual([]);

    await composer().getByRole("button", { name: "Back to Chat" }).click();
    await expect.element(promptField()).toHaveValue(prompt);
    await expect.element(createButton()).toBeDisabled();
    expect(client.tasks.getSnapshot().tasks).toEqual([]);

    await agentButton().click();
    await agentDialog().getByRole("button", { name: "Use Terminal" }).click();
    await createButton().click();
    await expect.element(composer()).not.toBeInTheDocument();
    const [terminalTask] = client.tasks.getSnapshot().tasks;
    expect(terminalTask).toMatchObject({ prompt: null });
    expect(
      client.sessions
        .getSnapshot()
        .sessions.find((session) => session.id === terminalTask?.primarySessionId),
    ).toMatchObject({ kind: "pi", view: "terminal" });
    await openDraft(project.name);
    await expect.element(promptField()).toHaveValue(prompt);

    // A successful Retry enables the same draft in place: no new selection, prompt or submit.
    await agentButton().click();
    const recovered = agentDialog();
    await expect.element(recovered.getByText(CHAT_CHECK_FAILED)).toBeVisible();
    capabilities.succeed();
    await recovered.getByRole("button", { name: "Retry", exact: true }).click();
    await expect.element(recovered.getByText(CHAT_CHECK_FAILED)).not.toBeInTheDocument();
    await expect.element(recovered.getByRole("radio", { name: "pi" })).toBeChecked();
    await userEvent.keyboard("{Escape}");
    await expect.element(recovered).not.toBeInTheDocument();
    await expect.element(createButton()).toBeEnabled();
    await expect.element(promptField()).toHaveValue(prompt);
    expect(client.tasks.getSnapshot().tasks.map((task) => task.id)).toEqual([terminalTask?.id]);
  } finally {
    await screen.unmount();
  }
});

test("a confirmed chat driver sends through a failed detailed capabilities reply", async () => {
  const real = newClient();
  await chatDefaults(real);
  // The config snapshot names pi as a chat driver: support is already confirmed.
  await vi.waitFor(() =>
    expect(
      real.config.getSnapshot().agents.some((agent) => agent.kind === "pi" && agent.chatDriver),
    ).toBe(true),
  );
  const { client } = withCapabilities(real);
  const { project, rendered: screen } = await appWithProject(client);

  try {
    await openDraft(project.name);
    await promptField().fill("Confirmed support still sends");
    await expect.element(createButton()).toBeEnabled();
    await expect.element(composer().getByText(CHAT_CHECK_FAILED)).not.toBeInTheDocument();
    await createButton().click();
    await expect.element(page.getByRole("log", { name: "Chat transcript" })).toBeVisible();
    const task = await vi.waitFor(() => {
      const found = client.tasks.getSnapshot().tasks[0];
      if (found === undefined) throw new Error("the task is not in the store yet");
      return found;
    });
    expect(task.prompt).toBe("Confirmed support still sends");
    expect(
      client.sessions
        .getSnapshot()
        .sessions.find((session) => session.id === task.primarySessionId),
    ).toMatchObject({ kind: "pi", view: "chat" });
  } finally {
    await screen.unmount();
  }
});

test("a failed launch model catalog retries in place without changing or submitting", async () => {
  const real = newClient();
  await chatDefaults(real);
  const client = withCatalogRetry(real);
  const { project, rendered: screen } = await appWithProject(client);

  try {
    await openDraft(project.name);
    const prompt = "A catalog failure is not a send";
    await promptField().fill(prompt);
    await expect.element(agentButton()).toHaveAccessibleName("Agent pi");

    await agentButton().click();
    const dialog = agentDialog();
    await expect.element(dialog.getByText("Could not load models.")).toBeVisible();
    const retry = dialog.getByRole("button", { name: "Retry", exact: true });
    await retry.click();
    await expect.element(dialog.getByText("Could not load models.", { exact: true })).toBeVisible();
    await retry.click();
    await expect.element(dialog.getByRole("option", { name: /Stub Two/ })).toBeVisible();
    await expect.element(dialog).toBeVisible();
    await expect.element(dialog.getByRole("radio", { name: "pi" })).toBeChecked();
    expect(client.tasks.getSnapshot().tasks).toEqual([]);

    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(agentButton()).toHaveAccessibleName("Agent pi");
    await expect.element(promptField()).toHaveValue(prompt);
    await expect.element(createButton()).toBeEnabled();
    await createButton().click();
    await expect.element(page.getByRole("log", { name: "Chat transcript" })).toBeVisible();
    expect(client.tasks.getSnapshot().tasks[0]?.prompt).toBe(prompt);
  } finally {
    await screen.unmount();
  }
});
