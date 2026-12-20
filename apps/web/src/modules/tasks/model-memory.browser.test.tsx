import type { CorralClient } from "@corral/client/corral-client";
import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { renderApp } from "../../../test/render-app.tsx";
import { realServerClients } from "../../../test/real-client.ts";
import { appWithProject, openTaskDraftForProject, promptField } from "../../../test/task-flows.tsx";

const { newClient } = realServerClients();

const composer = () => page.getByRole("form", { name: "New task" });
const agentButton = () => composer().getByRole("button", { name: /^Agent / });
const reasoningButton = () => composer().getByRole("button", { name: /^Reasoning / });

async function freshApp(previous?: { client: CorralClient; unmount: () => Promise<void> }) {
  if (previous !== undefined) {
    await previous.unmount();
    previous.client.close();
  }
  const client = newClient();
  const rendered = await renderApp(client, ["/"]);
  await expect.poll(() => client.connection.state.getSnapshot().status).toBe("connected");
  await expect.poll(() => client.config.getSnapshot().loaded).toBe(true);
  await expect.poll(() => client.projects.getSnapshot().loaded).toBe(true);
  await expect.poll(() => client.tasks.getSnapshot().loaded).toBe(true);
  await expect.poll(() => client.modelMemory.getSnapshot().loaded).toBe(true);
  return { client, unmount: rendered.unmount };
}

async function pickModel(model: string) {
  await agentButton().click();
  const dialog = page.getByRole("dialog", { name: "Agent and model" });
  await dialog.getByRole("radio", { name: "Pi", exact: true }).click();
  const option = dialog.getByRole("option", { name: new RegExp(model) });
  await expect.element(option).toBeVisible();
  await option.click();
  await expect.element(dialog).not.toBeInTheDocument();
}

async function pickLevel(level: string) {
  const button = reasoningButton();
  await expect.element(button).toBeEnabled();
  await button.click();
  await page.getByRole("menuitemradio", { name: level, exact: true }).click();
  await expect
    .element(composer().getByRole("button", { name: `Reasoning ${level}`, exact: true }))
    .toBeVisible();
}

async function closeDraft() {
  await promptField().click();
  await userEvent.keyboard("{Escape}");
  await expect.element(composer()).not.toBeInTheDocument();
}

async function expectDraft(model: string, reasoning: string) {
  await expect.element(agentButton()).toHaveAccessibleName(`Agent Pi · ${model}`);
  await expect.element(reasoningButton()).toHaveAccessibleName(`Reasoning ${reasoning}`);
}

/** A client whose Pi catalog omits Stub Two's remembered "high" level. */
function withUnavailableHighCatalog(client: CorralClient): CorralClient {
  const catalog = client.connection.api.models.catalog.bind(client.connection.api.models);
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
            const result = await catalog(input);
            if (input.scope.kind !== "pi") return result;
            const nextModels = [];
            for (const model of result.models) {
              if (model.id === "stub-2")
                nextModels.push({ ...model, reasoningLevels: ["low", "medium"] });
              else nextModels.push(model);
            }
            return { ...result, models: nextModels };
          };
        },
      });
    },
  });
  return { ...client, connection: { ...client.connection, api } };
}

/** Holds catalog reads briefly so a dropped cached snapshot would be visible as a label flash. */
function withDelayedCatalog(client: CorralClient, delayMs = 40): CorralClient {
  const catalog = client.connection.api.models.catalog.bind(client.connection.api.models);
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
            await new Promise((resolve) => setTimeout(resolve, delayMs));
            return catalog(input);
          };
        },
      });
    },
  });
  return { ...client, connection: { ...client.connection, api } };
}

test("the last explicitly selected model and each model's thinking survive new tasks, conversations and clients", async () => {
  const firstClient = newClient();
  await expect.poll(() => firstClient.connection.state.getSnapshot().status).toBe("connected");
  const initialized = await appWithProject(firstClient);
  const project = initialized.project;
  const first = { client: firstClient, unmount: initialized.rendered.unmount };
  await expect.poll(() => firstClient.modelMemory.getSnapshot().loaded).toBe(true);
  await firstClient.connection.api.tasks.create({
    projectId: project.id,
    title: "Old Luna conversation",
    prompt: "Old Luna conversation",
    agent: {
      kind: "pi",
      model: "stub/stub-2",
      expectedModel: { provider: "stub", id: "stub-2" },
    },
    workspace: { type: "main-worktree" },
  });

  // Select Pi Stub Two · high in a new task, then reopen the app on a fresh client.
  await openTaskDraftForProject(project.name);
  await pickModel("Stub Two");
  await pickLevel("High");
  await closeDraft();

  let app = await freshApp(first);
  await openTaskDraftForProject(project.name);
  await expectDraft("Stub Two", "High");

  // Select Pi Stub One · medium; the last selected model and its own thinking are remembered.
  await pickModel("Stub One");
  await pickLevel("Medium");
  await closeDraft();

  app = await freshApp(app);
  // Opening the old Stub Two conversation does not change the remembered model, and a new task
  // opened from it uses shared memory rather than the conversation's model.
  await page.getByRole("button", { name: /Old Luna conversation/ }).click();
  await expect.element(page.getByRole("button", { name: "Model Stub Two" })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Reasoning Default (Medium)" }))
    .toBeVisible();
  await openTaskDraftForProject(project.name);
  await expectDraft("Stub One", "Medium");
  await closeDraft();

  // Changing the old conversation's thinking to high updates only Stub Two's preference, not the
  // remembered model.
  await page.getByRole("button", { name: /Old Luna conversation/ }).click();
  await expect.element(page.getByRole("button", { name: "Model Stub Two" })).toBeVisible();
  await page.getByRole("button", { name: "Reasoning Default (Medium)" }).click();
  await page.getByRole("menuitemradio", { name: "High", exact: true }).click();
  await expect.element(page.getByRole("button", { name: "Reasoning High" })).toBeVisible();
  await expect
    .poll(async () =>
      app.client.connection.api.models.thinking({
        scope: { kind: "pi", profileId: null },
        model: { provider: "stub", id: "stub-2" },
      }),
    )
    .toEqual({ level: "high", variant: null });

  app = await freshApp(app);
  await openTaskDraftForProject(project.name);
  await expectDraft("Stub One", "Medium");

  // Explicitly selecting Stub Two restores its remembered high preference.
  await pickModel("Stub Two");
  await expectDraft("Stub Two", "High");

  // The new selection and its thinking survive another client restart.
  app = await freshApp(app);
  await openTaskDraftForProject(project.name);
  await expectDraft("Stub Two", "High");

  // Selecting Stub One again restores its own remembered medium preference.
  await pickModel("Stub One");
  await expectDraft("Stub One", "Medium");
  await app.unmount();
}, 60_000);

/** A client whose Pi catalog omits the named model. */
function withoutPiModel(client: CorralClient, modelId: string): CorralClient {
  const catalog = client.connection.api.models.catalog.bind(client.connection.api.models);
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
            const result = await catalog(input);
            if (input.scope.kind !== "pi") return result;
            return { ...result, models: result.models.filter((model) => model.id !== modelId) };
          };
        },
      });
    },
  });
  return { ...client, connection: { ...client.connection, api } };
}

test("selecting a model whose remembered thinking is unavailable falls back to Default with one warning and keeps memory", async () => {
  const real = newClient();
  await expect.poll(() => real.connection.state.getSnapshot().status).toBe("connected");
  const client = withUnavailableHighCatalog(real);
  await client.connection.api.models.select({
    target: {
      kind: "pi",
      profileId: null,
      profileRevision: null,
      model: { provider: "stub", id: "stub-1" },
    },
  });
  await client.connection.api.models.select({
    thinking: {
      scope: { kind: "pi", profileId: null },
      model: { provider: "stub", id: "stub-2" },
      choice: { level: "high", variant: null },
    },
  });
  const { project, rendered } = await appWithProject(client);
  await expect.poll(() => client.modelMemory.getSnapshot().loaded).toBe(true);
  await openTaskDraftForProject(project.name);
  await expectDraft("Stub One", "Default");

  await agentButton().click();
  const dialog = page.getByRole("dialog", { name: "Agent and model" });
  await dialog.getByRole("radio", { name: "Pi", exact: true }).click();
  const option = dialog.getByRole("option", { name: /Stub Two/ });
  await expect.element(option).toBeVisible();
  // Highlighting a candidate is not a selection and must not warn.
  await option.hover();
  const warning = "The saved thinking choice for Stub Two is unavailable. Using Default.";
  expect(page.getByText(warning, { exact: true }).elements()).toHaveLength(0);
  await option.click();
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(page.getByText(warning, { exact: true })).toBeVisible();
  expect(page.getByText(warning, { exact: true }).elements()).toHaveLength(1);
  // The unavailable remembered level falls back to Default/native and remains sendable.
  await expect
    .element(composer().getByRole("button", { name: "Reasoning Default", exact: true }))
    .toBeVisible();
  await promptField().fill("Send with default thinking");
  await expect
    .element(composer().getByRole("button", { name: /Create task|Creating task/ }))
    .toBeEnabled();
  // Re-rendering while editing the prompt does not repeat the warning.
  expect(page.getByText(warning, { exact: true }).elements()).toHaveLength(1);
  // The saved preference stays in server memory for this model.
  await expect
    .poll(async () =>
      client.connection.api.models.thinking({
        scope: { kind: "pi", profileId: null },
        model: { provider: "stub", id: "stub-2" },
      }),
    )
    .toEqual({ level: "high", variant: null });
  await expect
    .poll(() => client.modelMemory.getSnapshot().memory)
    .toEqual({
      target: {
        kind: "pi",
        profileId: null,
        profileRevision: null,
        model: { provider: "stub", id: "stub-2" },
      },
      thinking: { level: "high", variant: null },
    });
  await rendered.unmount();
}, 60_000);

test("opening New Task on a remembered model absent from the catalog reconciles it before submit", async () => {
  const real = newClient();
  await expect.poll(() => real.connection.state.getSnapshot().status).toBe("connected");
  const client = withoutPiModel(real, "stub-2");
  await client.connection.api.models.select({
    target: {
      kind: "pi",
      profileId: null,
      profileRevision: null,
      model: { provider: "stub", id: "stub-2" },
    },
  });
  const { project, rendered } = await appWithProject(client);
  await expect.poll(() => client.config.getSnapshot().loaded).toBe(true);
  await expect.poll(() => client.modelMemory.getSnapshot().loaded).toBe(true);
  await expect.poll(() => client.modelMemory.getSnapshot().memory?.target.model.id).toBe("stub-2");

  // Config and shared memory are already loaded before New Task opens; the remembered model is
  // absent from the live catalog, so the automatic default reconciles to a live model.
  await openTaskDraftForProject(project.name);
  await expectDraft("Stub One", "Default");
  await promptField().fill("Use a live remembered model");
  await expect.element(composer().getByRole("button", { name: "Create task" })).toBeEnabled();
  await userEvent.keyboard("{Enter}");
  const task = await vi.waitFor(() => {
    const found = client.tasks
      .getSnapshot()
      .tasks.find((entry) => entry.prompt === "Use a live remembered model");
    if (found === undefined) throw new Error("the task is not in the store yet");
    return found;
  });
  const session = client.sessions
    .getSnapshot()
    .sessions.find((candidate) => candidate.id === task.primarySessionId);
  expect(session?.launch?.model).toBe("stub/stub-1");
  await rendered.unmount();
}, 60_000);

test("explicitly selecting Default clears that model's remembered thinking level", async () => {
  const client = newClient();
  await expect.poll(() => client.connection.state.getSnapshot().status).toBe("connected");
  const initialized = await appWithProject(client);
  await expect.poll(() => client.modelMemory.getSnapshot().loaded).toBe(true);
  const project = initialized.project;

  await openTaskDraftForProject(project.name);
  await pickModel("Stub Two");
  await pickLevel("High");
  await reasoningButton().click();
  await page.getByRole("menuitemradio", { name: "Default", exact: true }).click();
  await expect
    .element(composer().getByRole("button", { name: "Reasoning Default", exact: true }))
    .toBeVisible();

  const app = { client, unmount: initialized.rendered.unmount };
  const next = await freshApp(app);
  await openTaskDraftForProject(project.name);
  await pickModel("Stub Two");
  await expect
    .element(composer().getByRole("button", { name: "Reasoning Default", exact: true }))
    .toBeVisible();
  expect(composer().getByRole("button", { name: "Reasoning High" }).elements()).toHaveLength(0);
  await next.unmount();
}, 60_000);

test("choosing Default on a non-current model clears its remembered thinking level and remembers that model", async () => {
  const client = newClient();
  await expect.poll(() => client.connection.state.getSnapshot().status).toBe("connected");
  const initialized = await appWithProject(client);
  await expect.poll(() => client.modelMemory.getSnapshot().loaded).toBe(true);
  const project = initialized.project;

  await openTaskDraftForProject(project.name);
  await pickModel("Stub Two");
  await pickLevel("High");
  await pickModel("Stub One");

  await agentButton().click();
  const dialog = page.getByRole("dialog", { name: "Agent and model" });
  await dialog.getByRole("radio", { name: "Pi", exact: true }).click();
  const stubTwo = dialog.getByRole("option", { name: /Stub Two/ });
  await expect.element(stubTwo).toBeVisible();
  await stubTwo.hover();
  const defaultButton = page.getByRole("button", { name: "Default", exact: true });
  await expect.element(defaultButton).toBeVisible();
  await defaultButton.click();
  await expect.element(dialog).not.toBeInTheDocument();

  await expectDraft("Stub Two", "Default");
  await expect
    .poll(async () =>
      client.connection.api.models.thinking({
        scope: { kind: "pi", profileId: null },
        model: { provider: "stub", id: "stub-2" },
      }),
    )
    .toEqual({ level: null, variant: null });
  await expect
    .poll(() => client.modelMemory.getSnapshot().memory)
    .toEqual({
      target: {
        kind: "pi",
        profileId: null,
        profileRevision: null,
        model: { provider: "stub", id: "stub-2" },
      },
      thinking: { level: null, variant: null },
    });

  const app = { client, unmount: initialized.rendered.unmount };
  const next = await freshApp(app);
  await openTaskDraftForProject(project.name);
  await expectDraft("Stub Two", "Default");
  expect(composer().getByRole("button", { name: "Reasoning High" }).elements()).toHaveLength(0);
  await next.unmount();
}, 60_000);

test("choosing a model never flashes its raw id in the composer label", async () => {
  const real = newClient();
  await expect.poll(() => real.connection.state.getSnapshot().status).toBe("connected");
  const client = withDelayedCatalog(real);
  await client.connection.api.models.select({
    target: {
      kind: "pi",
      profileId: null,
      profileRevision: null,
      model: { provider: "stub", id: "stub-1" },
    },
  });
  const { project, rendered } = await appWithProject(client);
  await expect.poll(() => client.modelMemory.getSnapshot().loaded).toBe(true);
  await openTaskDraftForProject(project.name);
  await expectDraft("Stub One", "Default");

  const form = composer().element();
  const seen = new Set<string>();
  const record = () => {
    const label = form.querySelector('button[aria-label^="Agent "]')?.getAttribute("aria-label");
    if (label) seen.add(label);
  };
  record();
  const observer = new MutationObserver(record);
  observer.observe(form, { subtree: true, attributes: true, childList: true, characterData: true });

  await pickModel("Stub Two");
  await expect.element(agentButton()).toHaveAccessibleName("Agent Pi · Stub Two");
  observer.disconnect();

  expect(seen.has("Agent Pi · Stub Two")).toBe(true);
  expect([...seen].filter((label) => label.includes("stub-"))).toEqual([]);
  await rendered.unmount();
}, 60_000);
