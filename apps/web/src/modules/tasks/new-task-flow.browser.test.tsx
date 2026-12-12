import { expect, test, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { writeConfig } from "../../../test/config-command.ts";
import { agentLaunches } from "../../../test/fake-agents.ts";
import { realServerClients, screenText } from "../../../test/real-client.ts";
import {
  appWithProject,
  focusedIsTerminal,
  openTaskDraftForProject,
  promptField,
  sessionTab,
  shellTabs,
  taskWithShell,
} from "../../../test/task-flows.tsx";

const { newClient } = realServerClients();

const composer = () => page.getByRole("form", { name: "New task" });
const card = (title: string) => page.getByRole("button", { name: new RegExp(title) });
const picker = (name: RegExp) => composer().getByRole("button", { name });

async function openDraft(projectName: string) {
  await openTaskDraftForProject(projectName);
  await expect.element(promptField()).toHaveFocus();
}

async function pickAgent(name: string) {
  await picker(/^Agent /).click();
  const dialog = page.getByRole("dialog", { name: "Agent and model" });
  await dialog.getByRole("radio", { name, exact: true }).click();
  // The rail only filters the catalog; the center column commits the choice.
  const model = dialog.getByRole("option").first();
  await expect.element(model).toBeVisible();
  await model.click();
  await expect.element(dialog).not.toBeInTheDocument();
}

function dropFile(file: File) {
  const transfer = new DataTransfer();
  transfer.items.add(file);
  composer()
    .element()
    .dispatchEvent(
      new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }),
    );
}

test("a prompt typed into the composer creates the task and its agent works on it", async () => {
  const { client, project } = await appWithProject(newClient());
  await openDraft(project.name);

  await pickAgent("Pi");
  await promptField().click();
  // The prompt, then Enter. Shift+Enter would have added a newline instead.
  await userEvent.keyboard("Explain the build{Enter}");

  // The task is there at once under the server's seed title, its primary agent already working.
  await expect.element(card("Explain the build")).toHaveAttribute("aria-current", "true");
  await expect.element(sessionTab("pi")).toHaveAttribute("aria-selected", "true");
  // No shell starts on its own.
  await expect.element(shellTabs()).toHaveLength(0);
  const task = client.tasks.getSnapshot().tasks[0]!;
  expect(task).toMatchObject({ prompt: "Explain the build", titleSource: "seed" });
  expect(task.primarySessionId).not.toBeNull();
  const session = client.sessions
    .getSnapshot()
    .sessions.find((candidate) => candidate.id === task.primarySessionId);
  expect(session).toMatchObject({ kind: "pi", view: "chat", terminalId: null });
  await expect
    .element(page.getByRole("log", { name: "Chat transcript" }))
    .toMatchTextContent("Explain the build");
});

test("the first pi chat message uses the model and thinking selected before creation", async () => {
  const { client, project } = await appWithProject(newClient());
  await openDraft(project.name);
  await picker(/^Agent /).click();
  const models = page.getByRole("dialog", { name: "Agent and model" });
  await models.getByRole("radio", { name: "Pi", exact: true }).click();
  await vi.waitFor(() => expect(models.element().textContent).toContain("Stub Two"));
  await models.getByRole("option", { name: /Stub Two/ }).click();
  await expect.element(models).not.toBeInTheDocument();
  await composer()
    .getByRole("button", { name: /^Reasoning/ })
    .click();
  await models.getByRole("button", { name: "high", exact: true }).click();
  await expect.element(models).not.toBeInTheDocument();
  await expect.element(composer().getByRole("button", { name: "Reasoning high" })).toBeVisible();
  const sessionsBefore = client.sessions.getSnapshot().sessions.length;
  await picker(/^Agent /).click();
  await models.getByRole("option", { name: /Stub One/ }).click();
  await expect.element(composer().getByRole("button", { name: /^Reasoning/ })).toBeVisible();
  await picker(/^Agent /).click();
  await models.getByRole("option", { name: /Stub Two/ }).click();
  // The level was a draft choice, not shared memory: switching models before the launch starts
  // clears it instead of reading a preference this picker never wrote.
  await expect.element(composer().getByRole("button", { name: /^Reasoning/ })).toBeVisible();
  await composer()
    .getByRole("button", { name: /^Reasoning/ })
    .click();
  await models.getByRole("button", { name: "high", exact: true }).click();
  await expect.element(composer().getByRole("button", { name: "Reasoning high" })).toBeVisible();
  expect(client.sessions.getSnapshot().sessions).toHaveLength(sessionsBefore);
  await promptField().fill("First selected turn");
  await userEvent.keyboard("{Enter}");
  await expect
    .element(page.getByRole("log", { name: "Chat transcript" }))
    .toMatchTextContent("First selected turn");
  await expect.element(page.getByRole("button", { name: "Model Stub Two" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Reasoning high" })).toBeVisible();
  const task = client.tasks
    .getSnapshot()
    .tasks.find((entry) => entry.title === "First selected turn");
  expect(task?.primarySessionId).not.toBeNull();
  await openDraft(project.name);
  await picker(/^Agent /).click();
  await models.getByRole("radio", { name: "Pi", exact: true }).click();
  await models.getByRole("option", { name: /Stub Two/ }).click();
  await expect.element(composer().getByRole("button", { name: "Reasoning high" })).toBeVisible();
});

test("a new Claude task offers its discovered model and effort before the first message", async () => {
  const { client, project } = await appWithProject(newClient());
  const sessionsBefore = client.sessions.getSnapshot().sessions.length;
  await openDraft(project.name);
  await picker(/^Agent /).click();
  const models = page.getByRole("dialog", { name: "Agent and model" });
  await models.getByRole("radio", { name: "Claude", exact: true }).click();
  await vi.waitFor(() => expect(models.element().textContent).toContain("Sonnet"));
  await models.getByRole("option", { name: /Sonnet/ }).click();
  await expect.element(models).not.toBeInTheDocument();
  await composer()
    .getByRole("button", { name: /^Reasoning/ })
    .click();
  await models.getByRole("button", { name: "high", exact: true }).click();
  await expect.element(composer().getByRole("button", { name: "Reasoning high" })).toBeVisible();
  expect(client.sessions.getSnapshot().sessions).toHaveLength(sessionsBefore);
});

test("the structured chat picker excludes a terminal-only agent", async () => {
  const { client, project } = await appWithProject(newClient());
  await vi.waitFor(() => expect(client.chatCapabilities.getSnapshot().loaded).toBe(true));
  await openDraft(project.name);
  await picker(/^Agent /).click();
  const models = page.getByRole("dialog", { name: "Agent and model" });
  await expect.element(models.getByRole("radio", { name: "Pi", exact: true })).toBeVisible();
  // Codex runs only in the terminal; its separate creation surface owns that choice.
  expect(models.getByRole("radio", { name: "Codex", exact: true }).elements()).toHaveLength(0);
  expect(models.getByText("Terminal only").elements()).toHaveLength(0);
});

test("each project's own defaults prefill the composer and name the agent the task starts", async () => {
  const { client, repo, project } = await appWithProject(newClient());

  // A global default and an override for this project: the composer renders what A0 resolved.
  await writeConfig({
    tasks: { view: "chat", agent: "codex", workspace: "new-worktree" },
    projects: { [repo]: { agent: "pi" } },
  });
  await vi.waitFor(() =>
    expect(client.config.getSnapshot().config.projects[repo]?.agent.value).toBe("pi"),
  );

  await openDraft(project.name);
  await userEvent.keyboard("Prefilled work");
  await expect.element(picker(/^Agent /)).toHaveAccessibleName("Agent Pi");
  // The draft pins its launch when it opens, so a project switch would not re-resolve the agent.
  await expect.element(promptField()).toHaveValue("Prefilled work");
  await userEvent.click(promptField());
  await userEvent.keyboard("{Enter}");

  await expect.element(card("Prefilled work")).toHaveAttribute("aria-current", "true");
  const task = client.tasks.getSnapshot().tasks.find((each) => each.projectId === project.id)!;
  expect(task.ownsWorktree).toBe(true);
  expect(task.prompt).toBe("Prefilled work");
  expect(
    client.sessions
      .getSnapshot()
      .sessions.find((candidate) => candidate.id === task.primarySessionId)?.kind,
  ).toBe("pi");
  await expect.element(shellTabs()).toHaveLength(0);

  // The config file is the server's for the whole suite: leave the other files their defaults.
  await writeConfig(null);
  await vi.waitFor(() => expect(client.config.getSnapshot().config.tasks.agent.value).toBeNull());
});

test("a project's chat view default opens the new task as chat", async () => {
  const { client, repo, project } = await appWithProject(newClient());
  const before = (await agentLaunches()).length;
  await writeConfig({ projects: { [repo]: { view: "chat" } } });
  await vi.waitFor(() =>
    expect(client.config.getSnapshot().config.projects[repo]?.view.value).toBe("chat"),
  );

  await openDraft(project.name);
  await pickAgent("Pi");

  await userEvent.click(promptField());
  await userEvent.keyboard("Chat from the composer{Enter}");

  // The primary session opens as chat: pi's tab, the chat lane, and no terminal for it.
  await expect.element(sessionTab(/^pi/)).toHaveAttribute("aria-selected", "true");
  await expect.element(page.getByRole("log", { name: "Chat transcript" })).toBeVisible();
  await expect.element(page.getByRole("textbox", { name: "Message" })).toBeVisible();
  await vi.waitFor(async () => {
    // Catalog probes are separate metadata processes; only a real session carries Corral's id.
    const fresh = (await agentLaunches())
      .slice(before)
      .filter((launch) => launch.env["CORRAL_SESSION_ID"] !== undefined);
    expect(fresh).toHaveLength(1);
    expect(fresh[0]?.agent).toBe("pi");
    expect(fresh[0]?.argv).toContain("rpc");
  });

  // The config file is the server's for the whole suite: leave the other files their defaults.
  await writeConfig(null);
  await vi.waitFor(() => expect(client.config.getSnapshot().config.projects[repo]).toBeUndefined());
});

test("a disabled agent disappears from the pickers and the task starts one still enabled", async () => {
  const { client, project } = await appWithProject(newClient());
  const before = (await agentLaunches()).length;
  await writeConfig({ agents: { claude: { enabled: false } } });
  await vi.waitFor(() =>
    expect(client.config.getSnapshot().config.agents.claude.enabled.value).toBe(false),
  );
  await vi.waitFor(() => expect(client.chatCapabilities.getSnapshot().loaded).toBe(true));

  await openDraft(project.name);
  await userEvent.click(picker(/^Agent /));
  // The disabled agent is not in the rail at all.
  await expect.element(page.getByRole("radio", { name: /^Claude/ })).not.toBeInTheDocument();
  // A PTY-only default is refused in place; pick an enabled structured-chat agent explicitly.
  await page
    .getByRole("dialog", { name: "Agent and model" })
    .getByRole("radio", {
      name: "Pi",
      exact: true,
    })
    .click();
  const model = page.getByRole("dialog", { name: "Agent and model" }).getByRole("option").first();
  await expect.element(model).toBeVisible();
  await model.click();
  await userEvent.click(promptField());
  await userEvent.keyboard("Enabled agent only{Enter}");
  await expect.element(card("Enabled agent only")).toHaveAttribute("aria-current", "true");

  await vi.waitFor(async () => {
    const fresh = (await agentLaunches())
      .slice(before)
      .filter((launch) => launch.env["CORRAL_SESSION_ID"] !== undefined);
    expect(fresh.map((launch) => launch.agent)).toEqual(["pi"]);
  });

  await writeConfig(null);
  await vi.waitFor(() =>
    expect(client.config.getSnapshot().config.agents.claude.enabled.value).toBe(true),
  );
});

test("Escape leaves the composer and returns the keyboard to the task that was selected", async () => {
  const { client, project } = await appWithProject(newClient());
  await taskWithShell(client, project.id, "Back here");

  await openDraft(project.name);
  await userEvent.keyboard("Not this one{Escape}");

  await expect.element(composer()).not.toBeInTheDocument();
  await expect.element(card("Back here")).toHaveAttribute("aria-current", "true");
  await userEvent.click(page.getByRole("region", { name: "active terminal" }));
  await vi.waitFor(() => expect(focusedIsTerminal()).toBe(true));
  await userEvent.keyboard("echo back-$((2+2)){Enter}");
  await expect.poll(screenText).toContain("back-4");
});

test("choosing the draft's project with prefix t refocuses its prompt", async () => {
  const { client, project } = await appWithProject(newClient());
  await taskWithShell(client, project.id, "Focus me");

  await openDraft(project.name);
  // The keyboard is somewhere else while the composer stays open over the task.
  card("Focus me").element().focus();
  await expect.element(promptField()).not.toHaveFocus();

  await openDraft(project.name);
  await userEvent.keyboard("typedafterthekey");
  await expect.element(promptField()).toHaveValue("typedafterthekey");
});

test("a configured local ACP agent is offered by its label in the agent picker", async () => {
  const { client, project } = await appWithProject(newClient());
  await writeConfig({
    acpAgents: { "my-acp": { label: "My ACP Agent", command: "agy" } },
  });
  await vi.waitFor(() =>
    expect(client.config.getSnapshot().config.acpAgents["my-acp"]).toBeDefined(),
  );

  await openDraft(project.name);
  await picker(/^Agent /).click();
  const models = page.getByRole("dialog", { name: "Agent and model" });
  const radio = models.getByRole("radio", { name: "My ACP Agent", exact: true });
  await expect.element(radio).toBeVisible();
  await radio.click();
  // The ACP catalog may not enumerate models; its explicit native launch is a center row.
  const nativeChoice = models.getByRole("option", { name: /^Configured default/ });
  await expect.element(nativeChoice).toBeVisible();
  await nativeChoice.click();
  await expect.element(models).not.toBeInTheDocument();
  await expect.element(picker(/^Agent My ACP Agent/)).toBeVisible();

  await writeConfig(null);
  await vi.waitFor(() =>
    expect(client.config.getSnapshot().config.acpAgents["my-acp"]).toBeUndefined(),
  );
});

test("the rail, arrows and 1-9 only browse the catalog; the draft changes on a model commit", async () => {
  const { client, project } = await appWithProject(newClient());
  await openDraft(project.name);
  const label = () => composer().getByRole("button", { name: /^Agent / });
  const initial = label().element().textContent;
  await picker(/^Agent /).click();
  const dialog = page.getByRole("dialog", { name: "Agent and model" });
  const claude = dialog.getByRole("radio", { name: "Claude", exact: true });
  await expect.element(claude).toBeVisible();
  await claude.click();
  await userEvent.keyboard("{ArrowDown}{ArrowUp}");
  claude.element().focus();
  await userEvent.keyboard("{Enter}");
  await userEvent.keyboard("Space");
  expect(dialog.getByRole("radio", { name: "Claude", exact: true })).toBeChecked();
  expect(dialog.getByRole("radio", { name: "Pi", exact: true })).not.toBeChecked();
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
  // Dismissal discarded only the browse; the committed draft is exactly what it was.
  expect(label().element().textContent).toBe(initial);
  expect(client.tasks.getSnapshot().tasks).toEqual([]);

  // The numeric shortcut is a browse too, not a commit.
  await picker(/^Agent /).click();
  const reopened = page.getByRole("dialog", { name: "Agent and model" });
  reopened
    .getByRole("radiogroup")
    .element()
    .dispatchEvent(new KeyboardEvent("keydown", { key: "3", bubbles: true }));
  await expect
    .element(reopened.getByRole("radio", { name: "OpenCode", exact: true }))
    .toBeChecked();
  await userEvent.keyboard("{Escape}");
  expect(label().element().textContent).toBe(initial);

  // A center-column model commits the browsed instance and closes.
  await picker(/^Agent /).click();
  const committed = page.getByRole("dialog", { name: "Agent and model" });
  await committed.getByRole("radio", { name: "Claude", exact: true }).click();
  const model = committed.getByRole("option").first();
  await expect.element(model).toBeVisible();
  await model.click();
  await expect.element(committed).not.toBeInTheDocument();
  expect(label().element().textContent).toContain("Claude");
});

type Catalog = ReturnType<typeof newClient>["connection"]["api"]["models"]["catalog"];
function withCatalog(
  intercept: (input: Parameters<Catalog>[0], catalog: Catalog) => ReturnType<Catalog>,
) {
  const real = newClient();
  const catalog = real.connection.api.models.catalog.bind(real.connection.api.models);
  const api = new Proxy(real.connection.api, {
    get(target, property, receiver) {
      if (property !== "models") return Reflect.get(target, property, receiver);
      const models = Reflect.get(target, property, receiver) as object;
      return new Proxy(models, {
        get(modelTarget, modelProperty, modelReceiver) {
          if (modelProperty !== "catalog") {
            return Reflect.get(modelTarget, modelProperty, modelReceiver);
          }
          return (input: Parameters<typeof catalog>[0]) => intercept(input, catalog);
        },
      });
    },
  });
  return { ...real, connection: { ...real.connection, api } };
}

test("warm rail visits and reopening keep the inventory and options while RPCs are blocked", async () => {
  const gate = Promise.withResolvers<void>();
  const manual = Promise.withResolvers<void>();
  const reads: string[] = [];
  const client = withCatalog(async (input, catalog) => {
    const kind = input.scope.kind;
    if (kind !== "pi" && kind !== "opencode") return catalog(input);
    const warm = reads.includes(kind);
    reads.push(input.refresh ? `${kind}:refresh` : kind);
    if (input.refresh) await manual.promise;
    else if (warm) await gate.promise;
    const partial = kind === "opencode";
    return {
      status: partial ? "partial" : "ready",
      fetchedAt: 1,
      message: partial ? "Incomplete startup snapshot." : null,
      models: Array.from({ length: 40 }, (_, index) => ({
        id: `${kind}-${index}`,
        provider: "stub",
        name: `${kind} model ${index}`,
        ...(partial ? { variants: [`variant-${index}`] } : { reasoningLevels: [`level-${index}`] }),
      })),
    };
  });
  await writeConfig({ tasks: { agent: "pi", view: "chat" } });
  const { project } = await appWithProject(client);
  await openDraft(project.name);
  await picker(/^Agent /).click();
  const dialog = page.getByRole("dialog", { name: "Agent and model" });
  const rail = (name: string) => dialog.getByRole("radio", { name, exact: true });
  const option = (name: string) => dialog.getByRole("button", { name, exact: true });
  const list = () => dialog.getByRole("listbox", { name: "Models" }).element();
  const search = dialog.getByRole("combobox", { name: "Search models" });
  const refresh = option("Refresh");
  await expect.element(option("level-0")).toBeVisible();
  await rail("opencode").click();
  await expect.element(option("variant-0")).toBeVisible();
  const flashes: string[] = [];
  const observer = new MutationObserver(() => {
    const body = document.querySelector(".model-picker-body");
    if (!body) return;
    const text = body.textContent ?? "";
    if (
      /Loading models|not confirmed|not been confirmed|unavailable|Incomplete startup|Refresh/.test(
        text,
      ) ||
      !body.querySelector(".model-picker-level") ||
      !body.querySelector('[role="option"]')
    )
      flashes.push(text);
  });
  // Tooltips render in a body portal; only the dialog's own columns are under test.
  observer.observe(dialog.element(), { subtree: true, childList: true, characterData: true });
  try {
    await search.fill("model");
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(option("variant-1")).toBeVisible();
    list().scrollTop = 140;
    list().dispatchEvent(new Event("scroll"));
    await userEvent.keyboard("{Tab}");
    await expect.element(refresh).toHaveFocus();
    const height = list().clientHeight;
    const top = list().scrollTop;
    expect(top).toBeGreaterThan(0);
    await userEvent.keyboard("{Enter}");
    await expect.element(refresh).toHaveAttribute("aria-busy", "true");
    await userEvent.keyboard("{Enter}");
    expect(list().clientHeight).toBe(height);
    expect(list().scrollTop).toBe(top);
    expect(search.element()).toHaveValue("model");
    expect(option("variant-1").element()).toBeVisible();
    expect(refresh.element()).toHaveFocus();
    manual.resolve();
    await expect.element(refresh).not.toHaveAttribute("aria-busy");
    expect(list().clientHeight).toBe(height);
    expect(list().scrollTop).toBe(top);
    expect(option("variant-1").element()).toBeVisible();
    await rail("pi").click();
    expect(option("level-0").element()).toBeVisible();
    await rail("opencode").click();
    expect(option("variant-0").element()).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
    await picker(/^Agent /).click();
    expect(option("level-0").element()).toBeVisible();
    expect(list().textContent).toContain("pi model");
    expect(reads).toEqual(["pi", "opencode", "opencode:refresh", "pi", "opencode"]);
    expect(flashes).toEqual([]);
  } finally {
    observer.disconnect();
    manual.resolve();
    gate.resolve();
  }
});

test("a failed check locks the saved rows through Retry and releases them on success", async () => {
  const failed = Promise.withResolvers<void>();
  const recovered = Promise.withResolvers<void>();
  const calls: boolean[] = [];
  const gated = withCatalog(async (input, catalog) => {
    if (input.scope.kind !== "pi") return catalog(input);
    calls.push(!!input.refresh);
    const saved = await catalog({ ...input, refresh: false, interim: false });
    if (calls.length === 1) return { ...saved, checking: true };
    if (calls.length === 2) await failed.promise;
    if (calls.length <= 3)
      return { ...saved, status: "stale", message: "Refresh failed.", checking: !!input.interim };
    await recovered.promise;
    return saved;
  });
  const { project } = await appWithProject(gated);
  await openDraft(project.name);
  await picker(/^Agent /).click();
  const dialog = page.getByRole("dialog", { name: "Agent and model" });
  await dialog.getByRole("radio", { name: "pi", exact: true }).click();
  const search = dialog.getByRole("combobox", { name: "Search models" });
  await search.fill("Stub Two");
  const row = dialog.getByRole("option", { name: /Stub Two/ });
  await expect.element(row).toBeVisible();
  failed.resolve();
  const retry = dialog.getByRole("button", { name: "Retry" });
  await expect.element(retry).toBeEnabled();
  await expect.element(row).toHaveAttribute("aria-disabled", "true");
  await retry.click();
  await expect.element(retry).toBeDisabled();
  await expect.element(search).toHaveValue("Stub Two");
  await expect.element(search).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(row).toHaveAttribute("aria-disabled", "true");
  recovered.resolve();
  await expect.element(retry).not.toBeInTheDocument();
  await userEvent.keyboard("{Enter}");
  await expect.element(dialog).not.toBeInTheDocument();
  expect(calls).toEqual([false, false, true, false]);
});

test("a candidate's thinking option launches its model and level while the saved list updates", async () => {
  const final = Promise.withResolvers<Awaited<ReturnType<Catalog>>>();
  const gated = withCatalog(async (input, catalog) => {
    if (input.scope.kind !== "pi") return catalog(input);
    if (!input.interim) return final.promise;
    return { ...(await catalog(input)), checking: true };
  });
  const { client, project } = await appWithProject(gated);
  await openDraft(project.name);
  await picker(/^Agent /).click();
  const dialog = page.getByRole("dialog", { name: "Agent and model" });
  await dialog.getByRole("radio", { name: "Pi", exact: true }).click();
  const candidate = dialog.getByRole("option", { name: /Stub Two/ });
  await expect.element(candidate).toBeVisible();
  await expect
    .element(dialog.getByRole("button", { name: "Refresh" }))
    .toHaveAttribute("aria-busy", "true");
  expect(dialog.element()).not.toHaveTextContent("Loading models…");
  await candidate.hover();
  const high = dialog.getByRole("button", { name: /^high/ });
  await expect.element(high).toBeVisible();
  // No prior model click: the option is the whole choice.
  await high.click();
  await expect.element(dialog).not.toBeInTheDocument();
  await expect
    .element(composer().getByRole("button", { name: "Agent Pi · stub/stub-2" }))
    .toBeVisible();
  await expect.element(composer().getByRole("button", { name: "Reasoning high" })).toBeVisible();
  expect(client.tasks.getSnapshot().tasks).toEqual([]);

  // The draft must carry the model as its launch value, not only as a display label.
  await promptField().fill("Candidate option launch");
  await userEvent.keyboard("{Enter}");
  const task = await vi.waitFor(() => {
    const found = client.tasks
      .getSnapshot()
      .tasks.find((entry) => entry.prompt === "Candidate option launch");
    if (found === undefined) throw new Error("the task is not in the store yet");
    return found;
  });
  const session = client.sessions
    .getSnapshot()
    .sessions.find((candidate) => candidate.id === task.primarySessionId);
  expect(session?.launch).toMatchObject({ model: "stub/stub-2" });
  final.resolve({ models: [], status: "ready", fetchedAt: 2, message: null });
});

test("a pinned profile's catalog row is shown once and marked Default", async () => {
  const { client, project } = await appWithProject(newClient());
  await writeConfig({
    profiles: { "pi-work": { name: "pi work", agent: "pi", model: "stub-1" } },
  });
  await vi.waitFor(() =>
    expect(
      client.config.getSnapshot().profiles.find((each) => each.id === "pi-work"),
    ).toBeDefined(),
  );
  await openDraft(project.name);
  await picker(/^Agent /).click();
  const dialog = page.getByRole("dialog", { name: "Agent and model" });
  await dialog.getByRole("radio", { name: /pi work/ }).click();
  const configured = dialog.getByRole("option", { name: /^Stub One · stub · Default$/ });
  await expect.element(configured).toBeVisible();
  // No second raw-ID row, and the ID is not rendered beside the label.
  expect(dialog.getByRole("option", { name: /stub-1/ }).elements()).toHaveLength(0);
  expect(configured.element().textContent).not.toContain("stub-1");
  expect(dialog.getByRole("option", { name: /^Stub One/ }).elements()).toHaveLength(1);
  await writeConfig(null);
});

test("a pinned profile with no catalog row offers it without a Native defaults row", async () => {
  const { client, project } = await appWithProject(newClient());
  await writeConfig({
    profiles: { "pi-work": { name: "pi work", agent: "pi", model: "native-only" } },
  });
  await vi.waitFor(() =>
    expect(
      client.config.getSnapshot().profiles.find((each) => each.id === "pi-work"),
    ).toBeDefined(),
  );
  await openDraft(project.name);
  await picker(/^Agent /).click();
  const dialog = page.getByRole("dialog", { name: "Agent and model" });
  await dialog.getByRole("radio", { name: /pi work/ }).click();
  await expect
    .element(dialog.getByRole("option", { name: /^native-only · Configured default/ }))
    .toBeVisible();
  expect(dialog.getByRole("option", { name: /Native defaults/ }).elements()).toHaveLength(0);
  await writeConfig(null);
});

test("a pinned profile with a ready-but-empty catalog offers no Native defaults row", async () => {
  const client = withCatalog((input, catalog) =>
    input.scope.profileId === "pi-work"
      ? Promise.resolve({ models: [], status: "ready", fetchedAt: null, message: null })
      : catalog(input),
  );
  await writeConfig({
    profiles: { "pi-work": { name: "pi work", agent: "pi", model: "stub-1" } },
  });
  const { project } = await appWithProject(client);
  await vi.waitFor(() =>
    expect(
      client.config.getSnapshot().profiles.find((each) => each.id === "pi-work"),
    ).toBeDefined(),
  );
  await openDraft(project.name);
  await picker(/^Agent /).click();
  const dialog = page.getByRole("dialog", { name: "Agent and model" });
  await dialog.getByRole("radio", { name: /pi work/ }).click();
  await expect
    .element(dialog.getByRole("option", { name: /^stub-1 · Configured default/ }))
    .toBeVisible();
  // A pinned profile can never reach the Native defaults row, which would launch its own model.
  expect(dialog.getByRole("option", { name: /Native defaults/ }).elements()).toHaveLength(0);
  await writeConfig(null);
});

test("a file alone creates a structured chat task named by the file", async () => {
  const { client, project } = await appWithProject(newClient());
  await openDraft(project.name);
  await pickAgent("Pi");
  await expect.element(composer().getByRole("button", { name: "Attach files" })).toBeEnabled();

  dropFile(new File(["hello"], "notes.txt", { type: "text/plain" }));
  await expect
    .element(composer().getByRole("group", { name: "Attached files" }))
    .toMatchTextContent("notes.txt");
  await composer().getByRole("button", { name: "Create task" }).click();

  await expect.element(card("notes.txt")).toHaveAttribute("aria-current", "true");
  const task = client.tasks
    .getSnapshot()
    .tasks.find((candidate) => candidate.title === "notes.txt");
  expect(task).toMatchObject({ title: "notes.txt", titleSource: "seed", prompt: null });
  expect(task?.primarySessionId).not.toBeNull();
  const session = client.sessions
    .getSnapshot()
    .sessions.find((candidate) => candidate.id === task?.primarySessionId);
  expect(session).toMatchObject({ kind: "pi", view: "chat" });
});

test("a first launch that fails before dispatch keeps the file and offers Retry first message", async () => {
  const { client, project } = await appWithProject(newClient());
  await openDraft(project.name);
  await pickAgent("Pi");
  dropFile(new File(["hello"], "notes.txt", { type: "text/plain" }));
  await writeConfig({ agents: { pi: { command: "/nonexistent/pi" } } });
  await vi.waitFor(() =>
    expect(client.config.getSnapshot().config.agents.pi.command.value).toBe("/nonexistent/pi"),
  );

  try {
    await composer().getByRole("button", { name: "Create task" }).click();
    await expect.element(card("notes.txt")).toHaveAttribute("aria-current", "true");
    const session = await vi.waitFor(() => {
      const task = client.tasks
        .getSnapshot()
        .tasks.find((candidate) => candidate.title === "notes.txt");
      const found = client.sessions
        .getSnapshot()
        .sessions.find((candidate) => candidate.id === task?.primarySessionId);
      if (found?.pendingFirstTurn == null) throw new Error("the pending first turn is not visible");
      return found;
    });
    expect(session).toMatchObject({
      state: "stopped",
      pendingFirstTurn: {
        text: "",
        error: expect.stringContaining("/nonexistent/pi"),
        target: { kind: "pi" },
      },
    });
    expect(
      client.tasks.getSnapshot().tasks.filter((candidate) => candidate.title === "notes.txt"),
    ).toHaveLength(1);
    await expect.element(page.getByRole("button", { name: "Retry first message" })).toBeVisible();
    sessionTab(/^pi/)
      .element()
      .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
    const menu = page.getByRole("menu", { name: /Session actions for pi/ });
    await expect.element(menu.getByRole("menuitem", { name: /^Rename/ })).toBeVisible();
    await expect
      .element(menu.getByRole("menuitem", { name: /Restart pi/ }))
      .not.toBeInTheDocument();
    await expect
      .element(menu.getByRole("menuitem", { name: "Reload agent" }))
      .not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");

    await writeConfig(null);
    await vi.waitFor(() =>
      expect(client.config.getSnapshot().config.agents.pi.command.value).toBe("pi"),
    );
    await page.getByRole("button", { name: "Retry first message" }).click();
    await expect
      .element(page.getByRole("log", { name: "Chat transcript" }))
      .toMatchTextContent("notes.txt");
    await expect.element(page.getByRole("textbox", { name: "Message", exact: true })).toHaveFocus();
    await expect
      .element(page.getByRole("button", { name: "Retry first message" }))
      .not.toBeInTheDocument();
  } finally {
    await writeConfig(null);
  }
});

test("a kept first turn can retry on a switched target", async () => {
  // The picker needs the restored executable to list the new model.
  const { client, project } = await appWithProject(newClient());
  await openDraft(project.name);
  await pickAgent("Pi");
  dropFile(new File(["hello"], "notes.txt", { type: "text/plain" }));
  await writeConfig({ agents: { pi: { command: "/nonexistent/pi" } } });
  await vi.waitFor(() =>
    expect(client.config.getSnapshot().config.agents.pi.command.value).toBe("/nonexistent/pi"),
  );

  try {
    await composer().getByRole("button", { name: "Create task" }).click();
    await expect.element(card("notes.txt")).toHaveAttribute("aria-current", "true");
    await vi.waitFor(() => {
      const task = client.tasks
        .getSnapshot()
        .tasks.find((candidate) => candidate.title === "notes.txt");
      const session = client.sessions
        .getSnapshot()
        .sessions.find((candidate) => candidate.id === task?.primarySessionId);
      if (session?.pendingFirstTurn == null)
        throw new Error("the pending first turn is not visible");
    });

    await writeConfig(null);
    await vi.waitFor(() =>
      expect(client.config.getSnapshot().config.agents.pi.command.value).toBe("pi"),
    );
    await page.getByRole("button", { name: "Change target" }).click();
    const dialog = page.getByRole("dialog", { name: "Agent and model" });
    const model = dialog.getByRole("option", { name: /Stub Two/ });
    await expect.element(model).toBeVisible();
    await model.click();
    await expect.element(dialog).not.toBeInTheDocument();
    const session = await vi.waitFor(
      () => {
        const task = client.tasks
          .getSnapshot()
          .tasks.find((candidate) => candidate.title === "notes.txt");
        const found = client.sessions
          .getSnapshot()
          .sessions.find((candidate) => candidate.id === task?.primarySessionId);
        if (found?.kind !== "pi" || found.state !== "running" || found.launch?.model !== "stub-2")
          throw new Error("the first turn did not run on the switched target");
        return found;
      },
      { timeout: 10_000 },
    );
    expect(session.pendingFirstTurn ?? null).toBeNull();
    await vi.waitFor(
      () => {
        const log = page.getByRole("log", { name: "Chat transcript" }).element();
        expect(log.textContent).toContain("notes.txt");
      },
      { timeout: 10_000 },
    );
    await expect.element(page.getByRole("textbox", { name: "Message", exact: true })).toHaveFocus();
  } finally {
    await writeConfig(null);
  }
});

test("removing the only attached file leaves the composer without a submittable first turn", async () => {
  const { project } = await appWithProject(newClient());
  await openDraft(project.name);
  await pickAgent("Pi");
  await expect.element(composer().getByRole("button", { name: "Attach files" })).toBeEnabled();

  dropFile(new File(["hello"], "notes.txt", { type: "text/plain" }));
  await expect.element(composer().getByRole("button", { name: "Create task" })).toBeEnabled();
  await composer().getByRole("button", { name: "Remove notes.txt" }).click();

  await expect
    .element(composer().getByRole("group", { name: "Attached files" }))
    .not.toBeInTheDocument();
  await expect.element(composer().getByRole("button", { name: "Create task" })).toBeDisabled();
});

test("the New Task picker and paste paths add attachment chips", async () => {
  const { project } = await appWithProject(newClient());
  await openDraft(project.name);
  await pickAgent("Pi");
  await expect.element(composer().getByRole("button", { name: "Attach files" })).toBeEnabled();

  const form = composer().element();
  const input = form.querySelector<HTMLInputElement>('input[type="file"]');
  if (input === null) throw new Error("the attachment input is missing");
  const picked = new DataTransfer();
  picked.items.add(new File(["picked"], "picked.txt", { type: "text/plain" }));
  input.files = picked.files;
  input.dispatchEvent(new Event("change", { bubbles: true }));
  await expect
    .element(composer().getByRole("group", { name: "Attached files" }))
    .toMatchTextContent("picked.txt");

  const pasted = new DataTransfer();
  pasted.items.add(new File(["pasted"], "pasted.txt", { type: "text/plain" }));
  promptField()
    .element()
    .dispatchEvent(
      new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: pasted,
      }),
    );
  await expect
    .element(composer().getByRole("group", { name: "Attached files" }))
    .toMatchTextContent("pasted.txt");
});

test("chips disable Send when the server stops advertising attachment support", async () => {
  const { client, project } = await appWithProject(newClient());
  await openDraft(project.name);
  await pickAgent("Pi");
  await expect.element(composer().getByRole("button", { name: "Attach files" })).toBeEnabled();
  dropFile(new File(["hello"], "blocked.txt", { type: "text/plain" }));
  await expect.element(composer().getByRole("button", { name: "Create task" })).toBeEnabled();

  const info = await client.connection.api.server.info();
  const original = client.connection.api;
  const withoutFeature = new Proxy(original, {
    get(target, property, receiver) {
      if (property !== "server") return Reflect.get(target, property, receiver);
      const server: object = Reflect.get(target, property, receiver);
      return new Proxy(server, {
        get(serverTarget, serverProperty, serverReceiver) {
          if (serverProperty === "info")
            return async () => ({
              ...info,
              features: info.features.filter((feature) => feature !== "tasks.attachments.v1"),
            });
          return Reflect.get(serverTarget, serverProperty, serverReceiver);
        },
      });
    },
  });
  Object.defineProperty(client.connection, "api", {
    value: withoutFeature,
    configurable: true,
  });
  client.forceReconnect();
  await expect.element(composer().getByRole("button", { name: "Create task" })).toBeDisabled();

  await promptField().fill("must not send attachment ids");
  await userEvent.keyboard("{Enter}");
  expect(
    client.tasks
      .getSnapshot()
      .tasks.filter((task) => task.title === "must not send attachment ids"),
  ).toHaveLength(0);
});
