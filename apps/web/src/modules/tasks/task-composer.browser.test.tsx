import type { ConnectionState } from "@corral/client/connection-state";
import type { CorralClient } from "@corral/client/corral-client";
import { Store } from "@corral/client/store";
import type { ChatDriverCapabilities } from "@corral/protocol/chat";
import { defaultClientConfig, type LaunchProfile } from "@corral/protocol/config";
import { COMPOSER_COMMANDS, type CommandsCatalog } from "@corral/protocol/models";
import type { Project } from "@corral/protocol/rpc";
import { useState } from "react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { cleanup, render } from "vitest-browser-react";
import { expectPromptValue } from "../../../test/prompt-value.ts";
import { ToastProvider, TooltipProvider } from "../../common/ui/index.ts";
import { CorralClientProvider } from "../connection/index.ts";
import { TaskComposer } from "./task-composer.tsx";
import type { TaskComposerDraft } from "./task-composer-draft.ts";

afterEach(async () => {
  await cleanup();
});

const PROJECT: Project = {
  id: "proj-1",
  name: "Corral",
  path: "/tmp/corral",
  defaultBaseBranch: "main",
  pinnedAt: null,
};

const PI_PROFILE: LaunchProfile = {
  id: "pi-work",
  name: "Pi Work",
  agent: "pi",
  model: "stub-1",
  provider: "stub",
  env: [],
  revision: "rev-pi",
  enabled: true,
};

const CLAUDE_PROFILE: LaunchProfile = {
  id: "claude-work",
  name: "Claude Work",
  agent: "claude",
  model: "claude-sonnet-4-5",
  provider: "anthropic",
  env: [],
  revision: "rev-claude",
  enabled: true,
};

const PI_CAPS: ChatDriverCapabilities = {
  kind: "pi",
  steer: true,
  followUp: true,
  approvals: true,
  modelSwitch: true,
  reasoningLevels: true,
  slashCommands: true,
  skills: true,
};

const CLAUDE_CAPS: ChatDriverCapabilities = {
  kind: "claude",
  steer: true,
  followUp: true,
  approvals: true,
  modelSwitch: true,
  reasoningLevels: true,
  slashCommands: true,
  skills: true,
};

const ACP_CAPS: ChatDriverCapabilities = {
  kind: "acp",
  steer: true,
  followUp: true,
  approvals: true,
  modelSwitch: true,
  reasoningLevels: true,
  slashCommands: true,
  skills: false,
};

function makeClient(options: { features?: readonly string[] } = {}) {
  const connection = new Store<ConnectionState>({ status: "connected" });
  const capabilities = new Store({
    loaded: true,
    failed: false,
    drivers: [PI_CAPS, CLAUDE_CAPS, ACP_CAPS],
  });
  const info = vi.fn<
    () => Promise<{ serverId: string; protocolVersion: number; features: readonly string[] }>
  >(async () => ({
    serverId: "test",
    protocolVersion: 1,
    features: options.features ?? ["files.search.v1", COMPOSER_COMMANDS],
  }));
  const search = vi.fn<
    () => Promise<{
      entries: Array<{ path: string; name: string; kind: "file" }>;
      truncated: boolean;
    }>
  >(async () => ({
    entries: [{ path: "src/app.ts", name: "app.ts", kind: "file" as const }],
    truncated: false,
  }));
  const commandsCatalog = vi.fn<
    (input: {
      scope: { kind: string; profileId: string | null };
      context: { projectId?: string };
      interim?: boolean;
    }) => Promise<CommandsCatalog>
  >(async (input): Promise<CommandsCatalog> => {
    if (input.scope.kind === "claude") {
      return {
        status: "ready",
        fetchedAt: Date.now(),
        message: null,
        commands: [{ name: "claude-cmd", description: "Claude command" }],
        skills: [{ name: "claude-skill", description: "Claude skill", scope: "user" }],
      };
    }
    return {
      status: "ready",
      fetchedAt: Date.now(),
      message: null,
      commands: [{ name: "pi-cmd", description: "Pi command", argumentHint: "[arg]" }],
      skills: [{ name: "pi-skill", description: "Pi skill", scope: "project" }],
    };
  });
  const emptyPrefs = new Store({ loaded: true, items: [] });
  const emptyFailure = new Store<unknown>(undefined);
  const emptyTasks = new Store({ loaded: true, tasks: [] });
  const projectsStore = new Store({ loaded: true, projects: [PROJECT] });
  const configStore = new Store({
    loaded: true,
    profiles: [PI_PROFILE, CLAUDE_PROFILE],
    config: defaultClientConfig("/tmp/corral"),
  });
  const modelCatalog = vi.fn<
    () => Promise<{ models: []; status: "ready"; fetchedAt: null; message: null }>
  >(async () => ({ models: [], status: "ready", fetchedAt: null, message: null }));
  const client = {
    chatCapabilities: capabilities,
    modelPreferences: {
      subscribe: emptyPrefs.subscribe,
      getSnapshot: emptyPrefs.getSnapshot,
      failure: { subscribe: emptyFailure.subscribe, getSnapshot: emptyFailure.getSnapshot },
      retry: () => undefined,
    },
    tasks: { subscribe: emptyTasks.subscribe, getSnapshot: emptyTasks.getSnapshot },
    projects: { subscribe: projectsStore.subscribe, getSnapshot: projectsStore.getSnapshot },
    config: { subscribe: configStore.subscribe, getSnapshot: configStore.getSnapshot },
    connection: {
      state: connection,
      api: {
        server: { info },
        files: { search },
        models: { catalog: modelCatalog },
        chat: { commandsCatalog },
      },
    },
  } as unknown as CorralClient;
  return { client, info, search, commandsCatalog };
}

function Harness({
  client,
  initialDraft,
  onCancel = () => undefined,
}: {
  client: CorralClient;
  initialDraft: TaskComposerDraft;
  onCancel?: () => void;
}) {
  const [draft, setDraft] = useState(initialDraft);
  return (
    <CorralClientProvider client={client}>
      <TooltipProvider>
        <ToastProvider>
          <TaskComposer
            draftId="draft-1"
            attachmentsSupported={false}
            uploadAttachment={async () => {
              throw new Error("unused");
            }}
            projects={[PROJECT]}
            projectRecency={new Map()}
            config={defaultClientConfig("/tmp/corral")}
            configProblems={[]}
            profiles={[PI_PROFILE, CLAUDE_PROFILE]}
            chatDrivers={["pi", "claude", "acp"]}
            capabilitiesReady
            capabilitiesFailed={false}
            onRetryCapabilities={() => undefined}
            agentAvailability={[
              { kind: "pi", found: true, chatDriver: true },
              { kind: "claude", found: true, chatDriver: true },
              { kind: "acp", found: true, chatDriver: true },
            ]}
            draft={draft}
            onDraftChange={setDraft}
            onCreate={() => undefined}
            onCancel={onCancel}
            onSetPinned={async () => undefined}
            loadBaseRefs={async () => ({ local: ["main"], remote: [], currentBranch: "main" })}
            focusRequest={0}
            onModalChange={() => undefined}
            creating={false}
            failure={undefined}
          />
        </ToastProvider>
      </TooltipProvider>
    </CorralClientProvider>
  );
}

const prompt = () => page.getByRole("textbox", { name: "Prompt" });
const commandsMenu = () => page.getByRole("listbox", { name: "Commands" });
const skillsMenu = () => page.getByRole("listbox", { name: "Skills" });
const filesMenu = () => page.getByRole("listbox", { name: "Files" });

test("TaskComposer serves / and $ for selected agent/profile and updates when switching", async () => {
  const { client, commandsCatalog } = makeClient();
  const initialDraft: TaskComposerDraft = {
    projectId: PROJECT.id,
    prompt: "",
    agent: {
      kind: "pi",
      profile: PI_PROFILE,
      model: "stub-1",
    },
    workspaceKey: undefined,
    baseBranch: undefined,
  };
  const screen = await render(<Harness client={client} initialDraft={initialDraft} />);

  await vi.waitFor(() =>
    expect(commandsCatalog).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: { kind: "pi", profileId: "pi-work" },
        context: { projectId: PROJECT.id },
        expectedProfileRevision: "rev-pi",
        interim: true,
      }),
    ),
  );

  const field = prompt();
  await field.click();
  await userEvent.keyboard("/pi");
  await expect.element(commandsMenu()).toBeVisible();
  await expect.element(commandsMenu().getByRole("option", { name: "/pi-cmd" })).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await expectPromptValue(field, "/pi-cmd ");

  await userEvent.keyboard("$pi");
  await expect.element(skillsMenu()).toBeVisible();
  await expect.element(skillsMenu().getByRole("option", { name: "$pi-skill" })).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await expectPromptValue(field, "/pi-cmd $pi-skill ");
  expect(field.element().querySelector('[data-prompt-chip="skill"]')?.textContent).toBe(
    "$pi-skill",
  );

  // Switch agent/profile to Claude: existing $pi-skill chip reconciles back to plain text.
  await screen.rerender(
    <Harness
      key="claude"
      client={client}
      initialDraft={{
        ...initialDraft,
        prompt: "Try $pi-skill and $claude-skill",
        agent: {
          kind: "claude",
          profile: CLAUDE_PROFILE,
          model: "claude-sonnet-4-5",
        },
      }}
    />,
  );

  await vi.waitFor(() =>
    expect(commandsCatalog).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: { kind: "claude", profileId: "claude-work" },
        context: { projectId: PROJECT.id },
        expectedProfileRevision: "rev-claude",
      }),
    ),
  );
  await vi.waitFor(() =>
    expect(
      Array.from(prompt().element().querySelectorAll('[data-prompt-chip="skill"]')).map(
        (node) => node.textContent,
      ),
    ).toEqual(["$claude-skill"]),
  );
});

test("scratch task disables @ file search while / and $ still work", async () => {
  const { client, search, commandsCatalog } = makeClient();
  const onCancel = vi.fn<() => void>();
  await render(
    <Harness
      client={client}
      onCancel={onCancel}
      initialDraft={{
        projectId: null,
        prompt: "",
        agent: { kind: "pi", profile: PI_PROFILE, model: "stub-1" },
        workspaceKey: undefined,
        baseBranch: undefined,
      }}
    />,
  );

  await vi.waitFor(() =>
    expect(commandsCatalog).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: { kind: "pi", profileId: "pi-work" },
        context: {},
      }),
    ),
  );

  const field = prompt();
  await field.click();
  await userEvent.keyboard("@app");
  await new Promise((resolve) => setTimeout(resolve, 180));
  await expect.element(filesMenu()).not.toBeInTheDocument();
  expect(search).not.toHaveBeenCalled();

  await field.fill("");
  await userEvent.keyboard("/pi");
  await expect.element(commandsMenu()).toBeVisible();
  // Escape closes only the autocomplete menu, never cancels the task composer.
  await userEvent.keyboard("{Escape}");
  await expect.element(commandsMenu()).not.toBeInTheDocument();
  expect(onCancel).not.toHaveBeenCalled();

  await field.fill("");
  await userEvent.keyboard("$pi");
  await expect.element(skillsMenu()).toBeVisible();
  await userEvent.keyboard("{Tab}");
  await expectPromptValue(field, "$pi-skill ");
  expect(field.element().querySelector('[data-prompt-chip="skill"]')?.textContent).toBe(
    "$pi-skill",
  );
});

test("TaskComposer degrades silently without composer.commands.v1", async () => {
  const { client, info, commandsCatalog } = makeClient({ features: ["files.search.v1"] });
  await render(
    <Harness
      client={client}
      initialDraft={{
        projectId: null,
        prompt: "",
        agent: { kind: "pi", profile: PI_PROFILE, model: "stub-1" },
        workspaceKey: undefined,
        baseBranch: undefined,
      }}
    />,
  );
  await vi.waitFor(() => expect(info).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 50));

  const field = prompt();
  await field.click();
  await userEvent.keyboard("/pi");
  await new Promise((resolve) => setTimeout(resolve, 150));
  await expect.element(commandsMenu()).not.toBeInTheDocument();
  expect(commandsCatalog).not.toHaveBeenCalled();
});
