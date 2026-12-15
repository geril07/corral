import { defaultClientConfig, type LaunchProfile } from "@corral/protocol/config";
import type { ModelMemory } from "@corral/protocol/models";
import { expect, test } from "vite-plus/test";
import {
  launchModelTarget,
  launchThinkingPreference,
  projectLaunchConfigured,
  rememberedLaunchSelection,
  resolveNewTaskLaunch,
} from "./model-memory.ts";
import type { LaunchSelection } from "./launch-choice.ts";

const config = defaultClientConfig("/data");
const piProfile: LaunchProfile = {
  id: "work",
  revision: "rev-1",
  name: "Work",
  agent: "pi",
  model: "stub-1",
  provider: "stub",
  env: [],
};
const model = { provider: "stub", id: "stub-2" };
const memory: ModelMemory = {
  target: {
    kind: "pi",
    profileId: null,
    profileRevision: null,
    model,
  },
  thinking: { level: "high", variant: null },
};

test("a project launch override outranks shared memory only when it names a launch field", () => {
  const project = { ...config.tasks };
  project.workspace = { value: "new-worktree", source: "project" };
  expect(projectLaunchConfigured(project, {})).toBe(false);
  const launch = { ...project, agent: { value: "pi" as const, source: "project" as const } };
  expect(projectLaunchConfigured(launch, {})).toBe(true);
  expect(projectLaunchConfigured(launch, undefined)).toBe(false);
});

test("new task launch follows draft/config, project override, last model, global default then native order", () => {
  const settings = {
    ...config.tasks,
    agent: { value: "claude" as const, source: "global" as const },
    model: { value: "claude-model", source: "global" as const },
  };
  const selected = resolveNewTaskLaunch({
    settings,
    projectTemplate: {},
    profiles: [piProfile],
    agents: config.agents,
    memory,
  });
  expect(selected).toMatchObject({
    kind: "pi",
    profile: null,
    model: "stub/stub-2",
    expectedModel: model,
    thinking: { model, level: "high", remembered: true },
  });

  const projectSettings = {
    ...settings,
    agent: { value: "pi" as const, source: "project" as const },
    model: { value: null, source: "default" as const },
  };
  const projectOverride = resolveNewTaskLaunch({
    settings: projectSettings,
    projectTemplate: {},
    profiles: [piProfile],
    agents: config.agents,
    memory,
  });
  expect(projectOverride).toMatchObject({ kind: "pi", model: "" });
  expect(projectOverride?.thinking).toBeUndefined();

  const configuredProfile = resolveNewTaskLaunch({
    settings: {
      ...projectSettings,
      profile: { value: "work", source: "project" as const },
    },
    projectTemplate: {},
    profiles: [piProfile],
    agents: config.agents,
    memory,
  });
  expect(configuredProfile).toMatchObject({ kind: "pi", profile: { id: "work" } });
  expect(configuredProfile?.thinking).toBeUndefined();

  const globalDefault = resolveNewTaskLaunch({
    settings,
    projectTemplate: {},
    profiles: [],
    agents: config.agents,
    memory: null,
  });
  expect(globalDefault).toMatchObject({ kind: "claude", model: "claude-model" });
});

test("a remembered selection keeps its profile revision, provider and variant semantics", () => {
  const variantMemory: ModelMemory = {
    target: {
      kind: "opencode",
      profileId: "work",
      profileRevision: "old-rev",
      model: { provider: "open", id: "gpt" },
    },
    thinking: { level: null, variant: { kind: "default" } },
  };
  const selection = rememberedLaunchSelection(
    variantMemory,
    [{ ...piProfile, id: "work", name: "Renamed", revision: "new-rev", agent: "opencode" }],
    {},
  );
  expect(selection).toMatchObject({
    kind: "opencode",
    profile: { id: "work", name: "Renamed", revision: "old-rev" },
    model: "",
    expectedModel: { provider: "open", id: "gpt" },
    thinking: {
      model: { provider: "open", id: "gpt" },
      variant: { kind: "default" },
      remembered: true,
    },
  });
  expect(launchModelTarget(selection)?.model).toEqual({ provider: "open", id: "gpt" });
});

test("model target and thinking preference carry the complete identity", () => {
  const selection: LaunchSelection = {
    kind: "pi",
    profile: {
      id: "work",
      name: "Work",
      revision: "rev-1",
      model: "stub-1",
      provider: "stub",
    },
    model: "stub/stub-2",
    expectedModel: model,
  };
  expect(launchModelTarget(selection)).toEqual({
    kind: "pi",
    profileId: "work",
    profileRevision: "rev-1",
    model,
  });
  expect(launchThinkingPreference(selection, { model, level: "max" })).toEqual({
    scope: { kind: "pi", profileId: "work" },
    model,
    choice: { level: "max", variant: null },
  });
});
