import { expect, test } from "vite-plus/test";
import {
  AcpAgentDefinition,
  AcpAgentId,
  ClientConfig,
  ConfigPatch,
  ConfigState,
  EMPTY_CONFIG_REVISION,
  EnvEntry,
  ProfileEnvInput,
  RawKeysConfig,
  defaultClientConfig,
  defaultWorktreeRoot,
  namingConfigured,
} from "./config.ts";

test("naming counts as configured only when it names a profile or an agent", () => {
  const naming = defaultClientConfig("").naming;
  expect(namingConfigured(naming)).toBe(false);
  expect(namingConfigured({ ...naming, profile: { value: "gateway", source: "global" } })).toBe(
    true,
  );
  expect(namingConfigured({ ...naming, agent: { value: "pi", source: "global" } })).toBe(true);
  expect(
    namingConfigured({
      ...naming,
      model: { value: "claude-haiku-4-5", source: "global" },
    }),
  ).toBe(false);
});

test("the built-in worktree root sits below the data directory", () => {
  expect(defaultWorktreeRoot("/data/corral")).toBe("/data/corral/worktrees");
  expect(defaultWorktreeRoot("/data/corral/")).toBe("/data/corral/worktrees");
  expect(defaultClientConfig("/data/corral").tasks.worktreeRoot).toEqual({
    value: "/data/corral/worktrees",
    source: "default",
  });
});

test("raw key overrides keep open action names and explicit null unbinds", () => {
  const raw = {
    prefix: "ctrl+space",
    bindings: { "toggle-sidebar": null, "not-an-action-yet": "b" },
    direct: { "new-task": "mod+n" },
  };
  expect(RawKeysConfig.parse(raw)).toEqual(raw);
  expect(RawKeysConfig.parse({ bindings: {}, direct: {} })).toEqual({ bindings: {}, direct: {} });
  // The server has no key defaults: an untouched file yields only empty override maps.
  expect(defaultClientConfig("").keys).toEqual({ bindings: {}, direct: {} });
});

test("an env entry is a fromEnv reference or a secret reference, never a literal value", () => {
  expect(EnvEntry.parse({ targetName: "TOKEN", fromEnv: "GATEWAY_TOKEN" })).toEqual({
    targetName: "TOKEN",
    fromEnv: "GATEWAY_TOKEN",
  });
  expect(EnvEntry.parse({ targetName: "TOKEN", secretRef: "gateway-token" })).toEqual({
    targetName: "TOKEN",
    secretRef: "gateway-token",
  });
  expect(EnvEntry.safeParse({ targetName: "TOKEN", value: "literal-secret" }).success).toBe(false);
});

test("profile env input keeps extra keys so the validator, not Zod, refuses a literal value", () => {
  const entry = { targetName: "TOKEN", value: "literal-secret" };
  expect(ProfileEnvInput.parse(entry)).toEqual(entry);
});

test("a config patch expresses set, unbind, reset and whole-section deletion", () => {
  const patch = {
    keys: {
      bindings: {
        "toggle-sidebar": { set: "b" },
        "close-tab": { unbind: true },
        "new-terminal": { reset: true },
      },
      prefix: null,
    },
    profiles: {
      work: null,
      next: {
        name: "Next",
        agent: "claude",
        env: [{ targetName: "TOKEN", secretRef: "next-token" }],
      },
    },
    tasks: { workspace: null },
    projects: null,
  };
  expect(ConfigPatch.parse(patch)).toEqual(patch);
  // An empty chord is a value the server validator refuses with a problem, not a Zod error.
  expect(ConfigPatch.safeParse({ keys: { bindings: { a: { set: "" } } } }).success).toBe(true);
  expect(ConfigPatch.safeParse({ keys: { bindings: { a: { other: true } } } }).success).toBe(false);
  expect(ConfigPatch.safeParse({ keys: null }).success).toBe(true);
});

test("config state always names the empty-bytes revision of a missing settings file", () => {
  expect(EMPTY_CONFIG_REVISION).toHaveLength(64);
  const state = {
    path: "/c/corral/settings.json",
    exists: false,
    revision: EMPTY_CONFIG_REVISION,
    config: defaultClientConfig(""),
    profiles: [],
    agents: [],
    problems: [],
  };
  expect(ConfigState.parse(state).revision).toBe(EMPTY_CONFIG_REVISION);
  expect(ConfigState.safeParse({ ...state, exists: undefined }).success).toBe(false);
  expect(ConfigState.safeParse({ ...state, revision: undefined }).success).toBe(false);
});

test("the wire config no longer carries the server-only editor command", () => {
  expect(defaultClientConfig("")).not.toHaveProperty("editor");
});

test("a configured ACP agent is part of the client config with name-only environment references", () => {
  const agent = {
    label: "My ACP Agent",
    command: "/usr/local/bin/my-acp",
    args: ["--acp"],
    env: [{ targetName: "API_KEY", secretRef: "my-acp-key" }],
    enabled: true,
  };
  const config = { ...defaultClientConfig(""), acpAgents: { "my-acp": agent } };
  expect(ClientConfig.parse(config).acpAgents).toEqual({ "my-acp": agent });
  expect(
    AcpAgentDefinition.safeParse({
      ...agent,
      env: [{ targetName: "API_KEY", value: "literal-secret" }],
    }).success,
  ).toBe(false);
  expect(AcpAgentId.safeParse("claude").success).toBe(true);
  expect(AcpAgentId.safeParse("My Agent").success).toBe(false);
});
