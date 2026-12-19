import {
  defaultModelPolicy,
  modelScopeKey,
  type ModelPolicy,
  type ModelPreferences,
  type ModelScope,
} from "@corral/protocol/models";
import type { CorralClient } from "@corral/client/corral-client";
import type { ModelPreferenceEdit } from "@corral/client/model-preferences-store";
import { Store } from "@corral/client/store";
import type { WatchFailure, WatchStore } from "@corral/client/watch-store";
import type { Session } from "@corral/protocol/rpc";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";
import { ChatChoiceDialog, ChatView, chatTranscriptStore } from "../chat/index.ts";
import { Button } from "../../common/ui/index.ts";
import { SettingsScreen } from "./settings-screen.tsx";
import { AppProviders } from "../../../src/app/providers.tsx";
import { renderApp } from "../../../test/render-app.tsx";
import { createGitRepo } from "../../../test/git-repo.ts";
import { realServerClients } from "../../../test/real-client.ts";
import { writeConfig } from "../../../test/config-command.ts";
import { expectPromptValue } from "../../../test/prompt-value.ts";
import { promptField, newTaskView, openTaskDraftForProject } from "../../../test/task-flows.tsx";

const { newClient } = realServerClients();
const scope = { kind: "pi" as const, profileId: null };

async function appWithProject(client: ReturnType<typeof newClient>) {
  await expect.poll(() => client.connection.state.getSnapshot().status).toBe("connected");
  const repo = await createGitRepo("repo");
  const project = await client.connection.api.projects.add({ path: repo });
  const rendered = await renderApp(client);
  await expect.poll(() => client.projects.getSnapshot().loaded).toBe(true);
  return { client, repo, project, rendered };
}

const settings = () => page.getByRole("dialog", { name: "Settings", exact: true });
const settingsEntry = () => page.getByRole("button", { name: "Settings", exact: true });
const settingsCategories = () =>
  settings().getByRole("navigation", { name: "Settings categories" });
const providersNav = () => settings().getByRole("navigation", { name: "Providers", exact: true });
const models = () => page.getByRole("region", { name: "Models", exact: true });
const modelSwitch = (name: string) => models().getByRole("switch", { name, exact: true });
const checkbox = (name: string) => models().getByRole("checkbox", { name, exact: true });
const modelRow = (name: string) => models().getByRole("group", { name, exact: true });
const loadingStatus = () =>
  models().getByRole("status").filter({ hasText: "Loading preferences…" });
const configuredDefault = () => models().getByText("Configured default", { exact: true });
const configuredDefaultIn = (name: string) =>
  modelRow(name).getByText("Configured default", { exact: true });
const railButton = (name: string) =>
  settingsCategories().getByRole("button", { name, exact: true });

interface PreferencesSnapshot {
  loaded: boolean;
  items: readonly ModelPreferences[];
}

interface FakePreferences {
  store: WatchStore<PreferencesSnapshot> & {
    edits: {
      subscribe: Store<ReadonlyMap<string, ModelPreferenceEdit>>["subscribe"];
      getSnapshot: Store<ReadonlyMap<string, ModelPreferenceEdit>>["getSnapshot"];
    };
    mutate: (target: ModelScope, update: (policy: ModelPolicy) => ModelPolicy) => Promise<void>;
  };
  set(value: PreferencesSnapshot): void;
  fail(failure: WatchFailure | undefined): void;
  retries(): number;
}

/**
 * A preferences watch whose snapshot and refusal the test decides. Retry clears the refusal and
 * waits for `set` or `fail`, counting every call so duplicate UI activations are caught.
 */
function fakePreferences(initial: PreferencesSnapshot): FakePreferences {
  const snapshot = new Store(initial);
  const failure = new Store<WatchFailure | undefined>(undefined);
  const edits = new Store<ReadonlyMap<string, ModelPreferenceEdit>>(new Map());
  let retries = 0;
  return {
    store: {
      subscribe: snapshot.subscribe,
      getSnapshot: snapshot.getSnapshot,
      failure: { subscribe: failure.subscribe, getSnapshot: failure.getSnapshot },
      edits: { subscribe: edits.subscribe, getSnapshot: edits.getSnapshot },
      mutate: async () => undefined,
      retry: () => {
        retries += 1;
        failure.set(undefined);
      },
      close: () => {},
    },
    set: (value) => snapshot.set(value),
    fail: (value) => failure.set(value),
    retries: () => retries,
  };
}

function installPreferences(client: ReturnType<typeof newClient>, preferences: FakePreferences) {
  Object.defineProperty(client, "modelPreferences", {
    configurable: true,
    value: preferences.store,
  });
}

const NO_FILES = {
  resolve: () => Promise.resolve([]),
  read: () => Promise.reject(new Error("this chat has no local file links")),
  open: () => Promise.resolve(),
};

function LiveChat({ client, session }: { client: CorralClient; session: Session }) {
  const config = useSyncExternalStore(client.config.subscribe, client.config.getSnapshot);
  const chat = useMemo(() => client.openChat(session.id), [client, session.id]);
  useEffect(() => () => chat.close(), [chat]);
  const [draft, setDraft] = useState("");
  const [kind, setKind] = useState<"model" | "reasoning">();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const [memory] = useState(chatTranscriptStore);
  return (
    <AppProviders client={client}>
      <div className="h-screen w-full">
        <ChatView
          store={chat}
          memory={memory}
          draft={draft}
          onDraftChange={setDraft}
          agent={session.kind === "shell" ? "pi" : session.kind}
          followUp={undefined}
          canChooseAgent
          modelPickerAnchor={anchor}
          onSend={async (text, mode) => {
            await client.connection.api.chat.send({ sessionId: session.id, text, mode });
          }}
          onAbort={async () => {
            await client.connection.api.chat.abort({ sessionId: session.id });
          }}
          aborting={false}
          onRespond={async () => ({ status: "answered" })}
          onChangeModel={() => setKind("model")}
          onChangeReasoning={() => setKind("reasoning")}
          files={NO_FILES}
        />
      </div>
      {kind !== undefined && (
        <ChatChoiceDialog
          store={chat}
          kind={kind}
          agent={session.kind === "shell" ? "pi" : session.kind}
          launch={session.launch}
          profiles={config.profiles}
          agents={config.config.agents}
          acpAgents={config.config.acpAgents}
          context={{ taskId: session.taskId }}
          levelsSupported
          anchor={anchor}
          onSetModel={async (model) => {
            await client.connection.api.chat.setModel({ sessionId: session.id, model });
          }}
          onSetReasoning={async (level) => {
            await client.connection.api.chat.setReasoning({ sessionId: session.id, level });
          }}
          onClose={() => setKind(undefined)}
        />
      )}
      <Button type="button" variant="ghost" onClick={() => setSettingsOpen(true)}>
        Settings
      </Button>
      {settingsOpen && <SettingsScreen onClose={() => setSettingsOpen(false)} />}
    </AppProviders>
  );
}

async function openManager(
  options: {
    config?: object;
    beforeManage?: (client: ReturnType<typeof newClient>) => void;
    targetName?: string;
  } = {},
) {
  const client = newClient();
  await writeConfig(options.config ?? { tasks: { agent: "pi" } });
  const { rendered, repo, project } = await appWithProject(client);
  await openTaskDraftForProject(project.name);
  await promptField().fill("Keep this prompt and selection");
  const composer = promptField().element();
  await vi.waitFor(() => expect(client.modelPreferences.getSnapshot().loaded).toBe(true));
  options.beforeManage?.(client);
  await settingsEntry().click();
  await expect.element(settings()).toBeVisible();
  await railButton("Providers").click();
  await providersNav()
    .getByRole("button", { name: options.targetName ?? "Pi", exact: true })
    .click();
  await expect
    .element(modelSwitch("Show Stub One · stub/stub-1 in the model picker"))
    .toBeVisible();
  return { client, composer, rendered, repo };
}

function holdNextCatalog(client: ReturnType<typeof newClient>) {
  const api = client.connection.api;
  const catalog = api.models.catalog;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const gatedModels = new Proxy(api.models, {
    get(target, property, receiver) {
      if (property === "catalog")
        return async (input: Parameters<typeof catalog>[0]) => {
          await gate;
          return catalog(input);
        };
      return Reflect.get(target, property, receiver);
    },
  });
  Object.defineProperty(client.connection, "api", {
    configurable: true,
    value: new Proxy(api, {
      get(target, property, receiver) {
        if (property === "models") return gatedModels;
        return Reflect.get(target, property, receiver);
      },
    }),
  });
  return { release };
}

function holdNextSave(client: ReturnType<typeof newClient>) {
  const api = client.connection.api;
  const save = api.models.save;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = true;
  const gatedModels = new Proxy(api.models, {
    get(target, property, receiver) {
      if (property === "save")
        return async (input: Parameters<typeof save>[0]) => {
          if (held) {
            held = false;
            await gate;
          }
          return save(input);
        };
      return Reflect.get(target, property, receiver);
    },
  });
  Object.defineProperty(client.connection, "api", {
    configurable: true,
    value: new Proxy(api, {
      get(target, property, receiver) {
        if (property === "models") return gatedModels;
        return Reflect.get(target, property, receiver);
      },
    }),
  });
  return { release };
}

test("refreshing the same inventory preserves favorites, visibility and order", async () => {
  const { client } = await openManager();
  const favorite = models().getByRole("button", { name: "Favorite Stub Two · stub/stub-2" });
  const up = models().getByRole("button", { name: "Move model Stub Two · stub/stub-2 up" });
  const hidden = modelSwitch("Show Stub One · stub/stub-1 in the model picker");
  await up.click();
  await favorite.click();
  await hidden.click();

  await vi.waitFor(() => {
    const saved = client.modelPreferences
      .getSnapshot()
      .items.find((p) => modelScopeKey(p.scope) === modelScopeKey(scope));
    expect(saved?.policy.favorites).toEqual([{ provider: "stub", id: "stub-2" }]);
    expect(saved?.policy.deny).toEqual([{ type: "model", provider: "stub", id: "stub-1" }]);
  });

  const gate = holdNextCatalog(client);
  const refresh = models().getByRole("button", { name: "Refresh models", exact: true });
  await refresh.click();
  await expect.element(refresh).toBeDisabled();
  await expect.element(modelRow("Stub Two · stub/stub-2")).toBeVisible();
  await expect.element(favorite).toHaveAttribute("aria-pressed", "true");
  await expect.element(hidden).not.toBeChecked();

  gate.release();
  await expect.element(refresh).toBeEnabled();
  await expect.element(favorite).toHaveAttribute("aria-pressed", "true");
  await expect.element(hidden).not.toBeChecked();
});

test("the configured default row is marked in the real launch picker", async () => {
  const client = newClient();
  await writeConfig({ tasks: { agent: "pi", model: "stub-1" } });
  const { project } = await appWithProject(client);
  await openTaskDraftForProject(project.name);
  await newTaskView()
    .getByRole("button", { name: /^Agent Pi/ })
    .click();
  const agentPicker = page.getByRole("dialog", { name: "Agent and model", exact: true });
  const row = agentPicker.getByRole("option", {
    name: /^Stub One · Pi · stub · Default$/,
  });
  await expect.element(row).toBeVisible();
  const element = row.element();
  expect(element.textContent).not.toContain("stub-1");
  expect(agentPicker.getByText("Configured default").elements()).toHaveLength(0);
});

test("a refused preferences watch does not leave the launch picker loading forever", async () => {
  const client = newClient();
  const preferences = fakePreferences({ loaded: false, items: [] });
  installPreferences(client, preferences);
  preferences.fail({
    name: "models.watch",
    label: "model preferences",
    error: new Error("refused"),
  });
  await writeConfig({ tasks: { agent: "pi" } });
  const { project } = await appWithProject(client);
  await openTaskDraftForProject(project.name);
  await newTaskView()
    .getByRole("button", { name: /^Agent Pi/ })
    .click();
  const picker = page.getByRole("dialog", { name: "Agent and model", exact: true });
  await expect.element(picker.getByText("Could not load model preferences.")).toBeVisible();
  expect(
    picker.element().querySelector(".model-picker-body")?.getAttribute("aria-busy"),
  ).toBeNull();
});

test("the chat picker browses another agent without staging a switch", async () => {
  const client = newClient();
  await expect.poll(() => client.connection.state.getSnapshot().status).toBe("connected");
  const repo = await createGitRepo("browse-no-stage");
  const project = await client.connection.api.projects.add({ path: repo });
  const task = await client.connection.api.tasks.create({
    title: "Browse only",
    projectId: project.id,
    workspace: { type: "main-worktree" },
  });
  const session = await client.connection.api.sessions.start({
    taskId: task.id,
    kind: "pi",
    size: { cols: 80, rows: 24 },
  });
  const screen = await render(<LiveChat client={client} session={session} />);
  try {
    await page.getByRole("button", { name: "Model Stub One", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Chat model", exact: true });
    await expect.element(dialog).toBeVisible();
    await dialog.getByRole("radio", { name: /^OpenCode/ }).click();
    await expect.element(dialog.getByRole("option").first()).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
    const chat = client.openChat(session.id);
    try {
      await vi.waitFor(() => expect(chat.getSnapshot().loaded).toBe(true));
      expect(chat.getSnapshot().state.stagedSwitch ?? null).toBeNull();
    } finally {
      chat.close();
    }
  } finally {
    await screen.unmount();
  }
});

test("Settings opens the Providers panel and keeps the keyboard inside it at 1024 and 1920", async () => {
  const originalViewport = { width: window.innerWidth, height: window.innerHeight };
  try {
    await page.viewport(1024, 640);
    await openManager();
    const firstSwitch = modelSwitch("Show Stub One · stub/stub-1 in the model picker");
    await expect.element(firstSwitch).toBeVisible();
    firstSwitch.element().focus();
    await expect.element(firstSwitch).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect.element(models()).toBeVisible();
    await expect.element(railButton("Providers")).toHaveAttribute("aria-current", "page");
    await expect
      .element(page.getByRole("region", { name: "Appearance", exact: true }))
      .not.toBeInTheDocument();

    await settings().getByRole("button", { name: "Close settings" }).click();
    await expect.element(settings()).not.toBeInTheDocument();
    await page.viewport(1920, 1080);
    await settingsEntry().click();
    await expect.element(settings()).toBeVisible();
    await railButton("Providers").click();
    await providersNav().getByRole("button", { name: "Pi", exact: true }).click();
    await expect.element(firstSwitch).toBeVisible();
  } finally {
    await page.viewport(originalViewport.width, originalViewport.height);
  }
});

test("allowlist mode saves immediately and closing Settings returns to the composer draft", async () => {
  const { client, composer } = await openManager();
  const peer = newClient();
  await models().getByRole("radio", { name: "Allowlist", exact: true }).click();
  await vi.waitFor(() =>
    expect(
      peer.modelPreferences
        .getSnapshot()
        .items.find((p) => modelScopeKey(p.scope) === modelScopeKey(scope))?.policy.mode,
    ).toBe("allow"),
  );
  await modelSwitch("Show Stub One · stub/stub-1 in the model picker").click();
  await expect.element(checkbox("All models from stub")).toHaveAttribute("aria-checked", "mixed");
  await vi.waitFor(() => {
    const saved = peer.modelPreferences
      .getSnapshot()
      .items.find((p) => modelScopeKey(p.scope) === modelScopeKey(scope))?.policy;
    expect(saved?.mode).toBe("allow");
    expect(saved?.allow).toEqual([
      { type: "model", provider: "stub", id: "stub-1" },
      { type: "model", provider: "stub", id: "stub-2" },
    ]);
    expect(saved?.deny).toEqual([{ type: "model", provider: "stub", id: "stub-1" }]);
  });
  await settings().getByRole("button", { name: "Close settings" }).click();
  await expect.element(settings()).not.toBeInTheDocument();
  expect(promptField().element()).toBe(composer);
  await expectPromptValue(promptField(), "Keep this prompt and selection");
  await expect.element(settingsEntry()).toHaveFocus();
  await vi.waitFor(() => expect(client.tasks.getSnapshot().tasks).toHaveLength(0));
});

test("the configured default stays marked when disabled", async () => {
  const { client } = await openManager({
    config: { tasks: { agent: "pi", model: "stub-1" } },
  });
  const toggle = modelSwitch("Show Stub One · stub/stub-1 in the model picker");
  await expect.element(toggle).toBeChecked();
  await expect.element(configuredDefaultIn("Stub One · stub/stub-1")).toBeVisible();
  await expect.element(configuredDefault()).toHaveLength(1);

  await toggle.click();
  await expect.element(toggle).not.toBeChecked();
  await expect.element(configuredDefaultIn("Stub One · stub/stub-1")).toBeVisible();
  await vi.waitFor(() =>
    expect(
      client.modelPreferences
        .getSnapshot()
        .items.find((p) => modelScopeKey(p.scope) === modelScopeKey(scope))?.policy.deny,
    ).toEqual([{ type: "model", provider: "stub", id: "stub-1" }]),
  );
});

test("hiding a live model keeps its session, thinking, draft and composer node; other clients can reveal it again", async () => {
  const client = newClient();
  await expect.poll(() => client.connection.state.getSnapshot().status).toBe("connected");
  const repo = await createGitRepo("live-model");
  const project = await client.connection.api.projects.add({ path: repo });
  const task = await client.connection.api.tasks.create({
    title: "Model visibility",
    projectId: project.id,
    workspace: { type: "main-worktree" },
  });
  const session = await client.connection.api.sessions.start({
    taskId: task.id,
    kind: "pi",
    size: { cols: 80, rows: 24 },
  });
  const screen = await render(<LiveChat client={client} session={session} />);
  try {
    const message = page.getByRole("textbox", { name: "Message", exact: true });
    await expect
      .element(page.getByRole("button", { name: "Model Stub One", exact: true }))
      .toBeVisible();
    await message.fill("An independent live draft");
    const composer = message.element();
    await page.getByRole("button", { name: "Model Stub One", exact: true }).click();
    const live = page.getByRole("dialog", { name: "Chat model", exact: true });
    await userEvent.keyboard("{Escape}");
    await expect.element(live).not.toBeInTheDocument();

    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await expect.element(settings()).toBeVisible();
    await railButton("Providers").click();
    await providersNav().getByRole("button", { name: "Pi", exact: true }).click();
    await checkbox("All models from stub").click();
    await vi.waitFor(() =>
      expect(
        client.modelPreferences
          .getSnapshot()
          .items.find((p) => modelScopeKey(p.scope) === modelScopeKey(scope))?.policy.deny,
      ).toEqual([
        { type: "model", provider: "stub", id: "stub-1" },
        { type: "model", provider: "stub", id: "stub-2" },
      ]),
    );
    await settings().getByRole("button", { name: "Close settings" }).click();

    await page.getByRole("button", { name: "Model Stub One", exact: true }).click();
    await expect.element(live).toBeVisible();
    await expect.element(live.getByRole("option", { name: /Stub Two/ })).not.toBeInTheDocument();
    await expect.element(live.getByRole("option", { name: /Stub One/ })).toBeDisabled();

    const chat = client.openChat(session.id);
    try {
      await vi.waitFor(() => expect(chat.getSnapshot().state.model?.id).toBe("stub-1"));
      expect(chat.getSnapshot().state.reasoning).toBe("medium");
      const peer = newClient();
      await vi.waitFor(() => expect(peer.modelPreferences.getSnapshot().loaded).toBe(true));
      const prefs = peer.modelPreferences
        .getSnapshot()
        .items.find((p) => modelScopeKey(p.scope) === modelScopeKey(scope))!;
      await peer.connection.api.models.save({ ...prefs, policy: defaultModelPolicy() });
      await expect.element(live.getByRole("option", { name: /Stub Two/ })).toBeVisible();
    } finally {
      chat.close();
    }

    await userEvent.keyboard("{Escape}");
    expect(message.element()).toBe(composer);
    await expectPromptValue(message, "An independent live draft");
    await expect.element(message).toHaveFocus();
    expect(client.sessions.getSnapshot().sessions.filter((s) => s.taskId === task.id)).toHaveLength(
      1,
    );
  } finally {
    await screen.unmount();
  }
});

test("a refused preferences watch stays retryable and enables controls once it loads", async () => {
  const recovered: PreferencesSnapshot = {
    loaded: true,
    items: [
      {
        scope,
        revision: 4,
        policy: {
          ...defaultModelPolicy(),
          deny: [{ type: "model", provider: "stub", id: "stub-2" }],
        },
      },
    ],
  };
  const preferences = fakePreferences({ loaded: false, items: [] });
  await openManager({
    beforeManage: (client) => {
      installPreferences(client, preferences);
      preferences.fail({
        name: "models.watch",
        label: "model preferences",
        error: new Error("no such procedure"),
      });
    },
  });
  const note = models().getByRole("note");
  await expect.element(note).toMatchTextContent("Could not load model preferences.");
  const retry = note.getByRole("button", { name: "Retry", exact: true });
  await expect.element(retry).toBeVisible();
  await expect
    .element(modelSwitch("Show Stub One · stub/stub-1 in the model picker"))
    .toBeDisabled();

  await retry.click();
  expect(preferences.retries()).toBe(1);
  await expect.element(loadingStatus()).toHaveTextContent("Loading preferences…");

  preferences.set(recovered);
  await expect.element(note).not.toBeInTheDocument();
  await expect
    .element(modelSwitch("Show Stub One · stub/stub-1 in the model picker"))
    .toBeEnabled();
  await expect
    .element(modelSwitch("Show Stub Two · stub/stub-2 in the model picker"))
    .not.toBeChecked();
});

test("long profile names stay inside Providers without horizontal overflow", async () => {
  const { client } = await openManager();
  const name = "W".repeat(80);
  await writeConfig({
    tasks: { agent: "pi" },
    profiles: { long: { name, agent: "pi" } },
  });
  await vi.waitFor(() => expect(client.config.getSnapshot().profiles[0]?.name).toBe(name));
  const target = providersNav().getByRole("button", { name, exact: true });
  await expect.element(target).toBeVisible();
  await target.click();
  expect(providersNav().element().scrollWidth).toBeLessThanOrEqual(
    providersNav().element().clientWidth + 1,
  );
  expect(models().element().scrollWidth).toBeLessThanOrEqual(models().element().clientWidth + 1);
});

test("an idle Providers view updates when another client saves", async () => {
  const { client } = await openManager();
  const peer = newClient();
  await vi.waitFor(() => expect(peer.connection.state.getSnapshot().status).toBe("connected"));
  const saved = client.modelPreferences
    .getSnapshot()
    .items.find((p) => modelScopeKey(p.scope) === modelScopeKey(scope));
  await peer.connection.api.models.save({
    scope,
    revision: saved?.revision ?? 0,
    policy: { ...defaultModelPolicy(), deny: [{ type: "provider", provider: "stub" }] },
  });
  const toggle = modelSwitch("Show Stub One · stub/stub-1 in the model picker");
  await expect.element(toggle).not.toBeChecked();
  await expect.element(toggle).toBeDisabled();
});

test("a revision conflict while saving shows an error with Retry and applies on retry", async () => {
  const { client } = await openManager();
  const peer = newClient();
  await vi.waitFor(() => expect(peer.connection.state.getSnapshot().status).toBe("connected"));
  const saved = () =>
    client.modelPreferences
      .getSnapshot()
      .items.find((p) => modelScopeKey(p.scope) === modelScopeKey(scope));
  const baseRevision = saved()?.revision ?? 0;

  const { release } = holdNextSave(client);
  const toggle = modelSwitch("Show Stub Two · stub/stub-2 in the model picker");
  await toggle.click();
  await expect.element(toggle).not.toBeChecked();

  await peer.connection.api.models.save({
    scope,
    revision: baseRevision,
    policy: { ...defaultModelPolicy(), favorites: [{ provider: "stub", id: "stub-1" }] },
  });
  release();

  const alert = models().getByRole("alert").first();
  await expect.element(alert).toBeVisible();
  await expect.element(toggle).toBeChecked();
  await alert.getByRole("button", { name: "Retry", exact: true }).click();
  await expect.element(alert).not.toBeInTheDocument();
  await expect.element(toggle).not.toBeChecked();
  await vi.waitFor(() => {
    expect(saved()?.policy.favorites).toEqual([{ provider: "stub", id: "stub-1" }]);
    expect(saved()?.policy.deny).toEqual([{ type: "model", provider: "stub", id: "stub-2" }]);
  });
});

test("existing-chat discovery is scoped to the session's task", async () => {
  const client = newClient();
  await expect.poll(() => client.connection.state.getSnapshot().status).toBe("connected");
  const repo = await createGitRepo("picker-scope");
  const project = await client.connection.api.projects.add({ path: repo });
  const task = await client.connection.api.tasks.create({
    title: "Picker scope",
    projectId: project.id,
    workspace: { type: "main-worktree" },
  });
  const session = await client.connection.api.sessions.start({
    taskId: task.id,
    kind: "pi",
    size: { cols: 80, rows: 24 },
  });
  const recorded: Array<{
    scope: { kind: string };
    context: { taskId?: string | undefined };
  }> = [];
  const catalog = client.connection.api.models.catalog.bind(client.connection.api.models);
  const api = new Proxy(client.connection.api, {
    get(target, property, receiver) {
      if (property !== "models") return Reflect.get(target, property, receiver);
      const modelsApi = Reflect.get(target, property, receiver) as object;
      return new Proxy(modelsApi, {
        get(modelTarget, modelProperty, modelReceiver) {
          if (modelProperty !== "catalog") {
            return Reflect.get(modelTarget, modelProperty, modelReceiver);
          }
          return async (input: Parameters<typeof catalog>[0]) => {
            recorded.push({ scope: input.scope, context: input.context });
            return catalog(input);
          };
        },
      });
    },
  });
  const scoped = { ...client, connection: { ...client.connection, api } };
  const screen = await render(<LiveChat client={scoped} session={session} />);
  try {
    await page.getByRole("button", { name: "Model Stub One", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Chat model", exact: true });
    await expect.element(dialog).toBeVisible();
    await dialog.getByRole("radio", { name: /^OpenCode/ }).click();
    await vi.waitFor(() =>
      expect(recorded.some((entry) => entry.scope.kind === "opencode")).toBe(true),
    );
    expect(recorded.find((entry) => entry.scope.kind === "opencode")?.context.taskId).toBe(task.id);
  } finally {
    await screen.unmount();
  }
});
