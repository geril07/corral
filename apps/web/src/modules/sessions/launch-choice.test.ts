import {
  AGENT_LAUNCH_CAPABILITY,
  defaultClientConfig,
  type LaunchProfile,
} from "@corral/protocol/config";
import type { ChatModel } from "@corral/protocol/chat";
import { AgentKind } from "@corral/protocol/rpc";
import { expect, test } from "vite-plus/test";
import { modelKey } from "@corral/protocol/models";
import {
  CONFIGURED_DEFAULT,
  CURRENT_ROW_KEY,
  chatSupportFor,
  configuredDefaultRow,
  defaultLaunch,
  launchCurrentModelRow,
  launchCatalogRow,
  launchChoice,
  launchKey,
  launchModel,
  launchModelLabel,
  launchName,
  launchOptions,
  launchProblem,
  modelOverride,
  modelProblem,
  supportsModel,
} from "./launch-choice.ts";

const config = defaultClientConfig("/data");
const gateway: LaunchProfile = {
  id: "gateway",
  revision: "3",
  name: "Gateway",
  agent: "claude",
  model: "claude-sonnet-4-5",
  provider: null,
  env: [],
};
const stubOne: ChatModel = { provider: "stub", id: "stub-1", name: "Stub One" };
const stubTwo: ChatModel = { provider: "stub", id: "stub-2", name: "Stub Two" };
const piStub: LaunchProfile = {
  ...gateway,
  id: "pi-stub",
  name: "Pi Stub",
  agent: "pi",
  model: "stub-1",
};

test("the picker hides a model field exactly where the shared capability table does", () => {
  for (const kind of AgentKind.options)
    expect(supportsModel(kind)).toBe(AGENT_LAUNCH_CAPABILITY[kind].model);
  expect(supportsModel("opencode")).toBe(false);
});

test("an empty field is no override; spaces alone are not a model", () => {
  expect(modelOverride("")).toBeUndefined();
  expect(modelOverride("   ")).toBeUndefined();
  expect(modelOverride("  gpt-5-codex ")).toBe("gpt-5-codex");
});

test("the documented native model shape is accepted and a chat name is not", () => {
  for (const valid of ["claude-sonnet-4-5", "anthropic/claude-sonnet-4:high", "gpt-5-codex", "a"])
    expect(modelProblem("pi", valid)).toBeUndefined();
  expect(modelProblem("claude", "claude sonnet")).toContain("native model id");
  expect(modelProblem("claude", "/leading")).toContain("native model id");
  expect(modelProblem("opencode", "anything")).toBeUndefined();
});

test("configured profiles win, model overrides stay explicit and payloads pin the displayed revision", () => {
  const settings = {
    ...config.tasks,
    agent: { value: "codex" as const, source: "global" as const },
    profile: { value: "gateway", source: "global" as const },
  };
  const selection = defaultLaunch(settings, [gateway], config.agents)!;
  expect(launchChoice(selection)).toEqual({
    kind: "claude",
    profileId: "gateway",
    expectedProfileRevision: "3",
  });
  expect(
    launchChoice(
      defaultLaunch(
        { ...settings, model: { value: "  other-model  ", source: "global" } },
        [gateway],
        config.agents,
      )!,
    ),
  ).toEqual({
    kind: "claude",
    profileId: "gateway",
    expectedProfileRevision: "3",
    model: "other-model",
  });
  expect(launchProblem(selection, [{ ...gateway, revision: "4" }], config.agents)).toBe(
    'The profile "Gateway" changed on the server. Review it and choose it again.',
  );
  expect(launchProblem(selection, [], config.agents)).toBe(
    'The profile "Gateway" is no longer in the config file. Choose an agent or another profile.',
  );
  expect(launchChoice(selection).expectedProfileRevision).toBe("3");
});

test("chat support is the detailed answer, else the config fact, and unlisted stays unknown", () => {
  const availability = [
    { kind: "pi", found: true, chatDriver: true },
    { kind: "claude", found: true, chatDriver: false },
  ] as const;
  // Before the detailed answer, or after its failure, the config's build fact still confirms.
  expect(chatSupportFor("pi", [], availability, false)).toBe("supported");
  expect(chatSupportFor("claude", [], availability, false)).toBe("unsupported");
  // No entry is not "terminal only": a failed lookup must keep the choice open.
  expect(chatSupportFor("codex", [], availability, false)).toBe("unknown");
  // An answered `chat.capabilities` is authoritative over the snapshot's own copy.
  expect(chatSupportFor("pi", [], availability, true)).toBe("unsupported");
  expect(chatSupportFor("pi", ["pi"], availability, true)).toBe("supported");
  expect(chatSupportFor(undefined, [], availability, false)).toBe("unknown");
});

test("without a usable default profile the configured agent wins, then the first enabled native agent", () => {
  const settings = {
    ...config.tasks,
    agent: { value: "pi" as const, source: "global" as const },
    profile: { value: "gone", source: "global" as const },
    model: { value: "pi-large", source: "global" as const },
  };
  expect(launchChoice(defaultLaunch(settings, [gateway], config.agents)!)).toEqual({
    kind: "pi",
    model: "pi-large",
  });
  expect(defaultLaunch(config.tasks, [], config.agents)?.kind).toBe("claude");
  const disabled = structuredClone(config.agents);
  for (const kind of AgentKind.options) disabled[kind].enabled = { value: false, source: "global" };
  expect(defaultLaunch(config.tasks, [gateway], disabled)).toBeUndefined();
  expect(launchProblem({ kind: "pi", profile: null, model: "" }, [], disabled)).toBe(
    "The pi agent is disabled in the config file. Choose another agent.",
  );
});

test("native agents precede profiles, and disabled tools cannot be selected through a profile", () => {
  expect(launchOptions([gateway], config.agents).map(launchKey)).toEqual([
    "native:claude",
    "native:codex",
    "native:pi",
    "native:opencode",
    "native:antigravity",
    "profile:gateway:3",
  ]);
  const agents = {
    ...config.agents,
    claude: { ...config.agents.claude, enabled: { value: false, source: "global" as const } },
  };
  expect(launchOptions([gateway], agents).some((option) => option.kind === "claude")).toBe(false);
});

test("a disabled instance is not offered and a retained selection is refused", () => {
  const disabled: LaunchProfile = { ...piStub, enabled: false };
  // The reviewer's regression: the agent was enabled, so the profile stayed selectable.
  expect(
    launchOptions([disabled], config.agents).some((option) => option.profile?.id === "pi-stub"),
  ).toBe(false);
  const retained = {
    kind: "pi" as const,
    profile: {
      id: disabled.id,
      name: disabled.name,
      revision: disabled.revision,
      model: disabled.model,
      provider: disabled.provider,
    },
    model: "",
  };
  expect(launchProblem(retained, [disabled], config.agents)).toBe(
    'The instance "Pi Stub" is disabled in the config file. Choose an agent or another instance.',
  );
  // Still readable for diagnostics: the launch payload keeps its pinned revision.
  expect(launchChoice(retained)).toMatchObject({
    profileId: "pi-stub",
    expectedProfileRevision: "3",
  });
});

test("the picker's selection maps to exactly one catalog row, including pi's provider-qualified id", () => {
  const native = { kind: "pi" as const, profile: null, model: "stub-1" };
  expect(launchCatalogRow(native, [stubOne, stubTwo])).toBe(stubOne);
  expect(launchCatalogRow({ ...native, model: "stub/stub-1" }, [stubOne, stubTwo])).toBe(stubOne);
  expect(
    launchCatalogRow({ kind: "pi", profile: { ...piStub, model: "stub/stub-1" }, model: "" }, [
      stubOne,
      stubTwo,
    ]),
  ).toBe(stubOne);
  expect(launchCatalogRow({ ...native, model: "" }, [stubOne, stubTwo])).toBeUndefined();
  expect(launchCatalogRow({ ...native, model: "missing" }, [stubOne, stubTwo])).toBeUndefined();
  expect(
    launchCatalogRow({ ...native, model: "stub-1" }, [stubOne, { ...stubOne, provider: "other" }]),
  ).toBeUndefined();
  // A provider pin must still choose the stub row when another provider reports the same id; without
  // the provider filter both rows match and the ambiguous two-candidate path would return undefined.
  expect(
    launchCatalogRow(
      { kind: "pi", profile: { ...piStub, provider: "stub", model: "stub-1" }, model: "" },
      [stubOne, { ...stubOne, provider: "other", name: "Other Stub One" }],
    ),
  ).toBe(stubOne);
  // Multi-provider raw-ID collision: Pi's qualified `deepseek/deepseek-v4-pro` must not be made
  // ambiguous by another provider reporting raw `id: "deepseek/deepseek-v4-pro"`.
  const deepseek: ChatModel = {
    provider: "deepseek",
    id: "deepseek-v4-pro",
    name: "DeepSeek V4 Pro",
  };
  const openrouterCollision: ChatModel = {
    provider: "openrouter",
    id: "deepseek/deepseek-v4-pro",
    name: "OpenRouter DeepSeek V4 Pro",
  };
  expect(
    launchCatalogRow({ kind: "pi", profile: null, model: "deepseek/deepseek-v4-pro" }, [
      deepseek,
      openrouterCollision,
    ]),
  ).toBe(deepseek);
  // Exact `expectedModel` resolves directly even when raw ids collide across providers.
  expect(
    launchCatalogRow(
      {
        kind: "pi",
        profile: null,
        model: "deepseek/deepseek-v4-pro",
        expectedModel: { provider: "deepseek", id: "deepseek-v4-pro" },
      },
      [deepseek, openrouterCollision],
    ),
  ).toBe(deepseek);
});

test("launchModelLabel prefers the catalog display name over raw wire ids", () => {
  const deepseek: ChatModel = {
    provider: "deepseek",
    id: "deepseek-v4-pro",
    name: "DeepSeek V4 Pro",
  };
  const selection = {
    kind: "pi" as const,
    profile: null,
    model: "deepseek/deepseek-v4-pro",
    expectedModel: { provider: "deepseek", id: "deepseek-v4-pro" },
  };
  expect(launchModelLabel(selection, [deepseek])).toBe("DeepSeek V4 Pro");
  expect(launchModelLabel(selection, [])).toBe("deepseek-v4-pro");
  expect(
    launchModelLabel({ kind: "pi", profile: null, model: "deepseek/deepseek-v4-pro" }, []),
  ).toBe("deepseek/deepseek-v4-pro");
});

test("the configured default is one row in the edited scope and is skipped when it cannot launch", () => {
  const settings = {
    ...config.tasks,
    agent: { value: "pi" as const, source: "global" as const },
    model: { value: "stub-1", source: "global" as const },
  };
  expect(
    configuredDefaultRow({ kind: "pi", profileId: null }, settings, [], config.agents, [
      stubOne,
      stubTwo,
    ]),
  ).toBe(stubOne);
  expect(
    configuredDefaultRow({ kind: "claude", profileId: null }, settings, [], config.agents, [
      stubOne,
      stubTwo,
    ]),
  ).toBeUndefined();
  expect(
    configuredDefaultRow(
      { kind: "pi", profileId: piStub.id },
      {
        ...settings,
        profile: { value: piStub.id, source: "global" as const },
        model: { value: null, source: "global" as const },
      },
      [piStub],
      config.agents,
      [stubOne, stubTwo],
    ),
  ).toBe(stubOne);
  expect(
    configuredDefaultRow(
      { kind: "pi", profileId: null },
      { ...settings, model: { value: "bad model", source: "global" as const } },
      [],
      config.agents,
      [stubOne, stubTwo],
    ),
  ).toBeUndefined();
  expect(CONFIGURED_DEFAULT).toBe("Configured default");
});

test("a launch names no model where nothing is configured or supported", () => {
  expect(launchModel({ kind: "pi", profile: null, model: "" })).toBeUndefined();
  expect(launchModel({ kind: "pi", profile: null, model: "  stub-1 " })).toBe("stub-1");
  expect(launchModel({ kind: "pi", profile: piStub, model: "" })).toBe("stub-1");
  expect(launchModel({ kind: "opencode", profile: null, model: "" })).toBeUndefined();
});

test("the current launch model is its own row only when the visible catalog does not name it", () => {
  const selection = { kind: "pi" as const, profile: null, model: "stub-1" };
  expect(launchCurrentModelRow(selection, [stubOne], [modelKey(stubOne)])).toBeUndefined();
  expect(launchCurrentModelRow(selection, [stubOne], [])).toMatchObject({
    key: CURRENT_ROW_KEY,
    name: "Stub One",
    detail: "Current · hidden by filter",
    current: true,
  });
  expect(launchCurrentModelRow({ ...selection, model: "native-x" }, [stubOne], [])).toMatchObject({
    name: "native-x",
    detail: CONFIGURED_DEFAULT,
  });
  expect(launchCurrentModelRow({ ...selection, model: "" }, [], [])).toBeUndefined();
});

test("a configured ACP agent is its own option, named by its label", () => {
  const acpAgent = {
    label: "My ACP Agent",
    command: "/usr/local/bin/my-acp",
    args: ["--acp"],
    env: [],
    enabled: true,
  };
  const acpAgents = {
    "my-acp": acpAgent,
    off: { ...acpAgent, label: "Off", enabled: false },
  };
  const options = launchOptions([gateway], config.agents, acpAgents);

  expect(options.map(launchKey)).toEqual([
    "native:claude",
    "native:codex",
    "native:pi",
    "native:opencode",
    "native:antigravity",
    "acp:my-acp",
    "profile:gateway:3",
  ]);
  const acp = options.find((option) => option.acpAgent !== undefined)!;
  expect(launchName(acp)).toBe("My ACP Agent");
  expect(launchChoice(acp)).toEqual({ kind: "acp", acpAgentId: "my-acp" });
  expect(launchProblem(acp, [gateway], config.agents, acpAgents)).toBeUndefined();
  expect(launchProblem(acp, [gateway], config.agents, {})).toContain(
    "no longer in the config file",
  );
  expect(
    launchProblem(acp, [gateway], config.agents, { "my-acp": { ...acpAgent, enabled: false } }),
  ).toContain("disabled in the config file");
  expect(supportsModel("acp")).toBe(false);
});

test("a native launch is named by its brand, not the protocol kind", () => {
  const options = launchOptions([gateway], config.agents, {});
  expect(options.map(launchName)).toEqual([
    "Claude",
    "Codex",
    "Pi",
    "OpenCode",
    "Antigravity",
    "Gateway",
  ]);
});
