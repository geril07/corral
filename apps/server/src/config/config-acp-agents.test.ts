import { defaultClientConfig } from "@corral/protocol/config";
import { expect, test } from "vite-plus/test";
import { parseConfigFile } from "./config-file.ts";

const DATA_DIR = "/data";
const parse = (value: unknown) => parseConfigFile(JSON.stringify(value), DATA_DIR);

const VALID = {
  label: "My ACP Agent",
  command: "/usr/local/bin/my-acp",
  args: ["--acp"],
  env: [{ targetName: "API_KEY", secretRef: "my-acp-key" }],
  enabled: true,
};

test("a configured ACP agent keeps its label, argv, env references and enabled flag", () => {
  const { config, problems } = parse({ acpAgents: { "my-acp": VALID } });

  expect(problems).toEqual([]);
  expect(config.acpAgents).toEqual({ "my-acp": VALID });
  expect(defaultClientConfig(DATA_DIR).acpAgents).toEqual({});
});

test("an ACP agent defaults args to empty and enabled to true", () => {
  const { config, problems } = parse({
    acpAgents: { "my-acp": { label: "Mine", command: "my-acp" } },
  });

  expect(problems).toEqual([]);
  expect(config.acpAgents["my-acp"]).toEqual({
    label: "Mine",
    command: "my-acp",
    args: [],
    env: [],
    enabled: true,
  });
});

test("an id is a slug, and a built-in kind is not one", () => {
  const parseId = (id: string) => parse({ acpAgents: { [id]: VALID } });

  for (const id of ["My-acp", "-acp", "my/acp", "my acp", ""]) {
    const { config, problems } = parseId(id);
    expect(config.acpAgents).toEqual({});
    expect(problems).toEqual([
      {
        severity: "error",
        path: "acpAgents",
        message: expect.stringContaining("ACP agent id"),
      },
    ]);
  }
  const numeric = parseId("1");
  expect(numeric.problems).toEqual([]);
  expect(Object.keys(numeric.config.acpAgents)).toEqual(["1"]);
  const builtin = parseId("claude");
  expect(builtin.config.acpAgents).toEqual({});
  expect(builtin.problems).toEqual([
    {
      severity: "error",
      path: "acpAgents",
      message: expect.stringContaining("built-in agent kind"),
    },
  ]);
});

test("a command is one executable, never a shell line", () => {
  for (const command of ["", "my-acp --acp", "/usr/bin/my acp", "my-acp; rm -rf /", "$(x)"]) {
    const { config, problems } = parse({ acpAgents: { "my-acp": { ...VALID, command } } });
    expect(config.acpAgents).toEqual({});
    expect(problems).toEqual([
      {
        severity: "error",
        path: "acpAgents.my-acp",
        message: expect.stringContaining("command"),
      },
    ]);
  }
  const relative = parse({ acpAgents: { "my-acp": { ...VALID, command: "bin/my-acp" } } });
  expect(relative.problems).toEqual([]);
  expect(relative.config.acpAgents["my-acp"]?.command).toBe("bin/my-acp");
});

test("args must be an array of strings, not a shell string", () => {
  const stringArgs = parse({ acpAgents: { "my-acp": { ...VALID, args: "--acp --verbose" } } });
  expect(stringArgs.config.acpAgents).toEqual({});
  expect(stringArgs.problems).toEqual([
    {
      severity: "error",
      path: "acpAgents.my-acp",
      message: expect.stringContaining("args"),
    },
  ]);

  const control = parse({ acpAgents: { "my-acp": { ...VALID, args: ["a\u0000b"] } } });
  expect(control.config.acpAgents).toEqual({});
  expect(control.problems[0]?.message).toContain("args");
});

test("env is name-only: a literal value drops the whole entry", () => {
  const { config, problems } = parse({
    acpAgents: {
      "my-acp": { ...VALID, env: [{ targetName: "API_KEY", value: "literal-secret" }] },
    },
  });

  expect(config.acpAgents).toEqual({});
  expect(problems).toEqual([
    {
      severity: "error",
      path: "acpAgents.my-acp.env",
      message: expect.stringContaining("literal env values"),
    },
  ]);
  expect(JSON.stringify(problems)).not.toContain("literal-secret");
});

test("a bad entry drops itself, not the agent beside it", () => {
  const { config, problems } = parse({
    acpAgents: {
      bad: { ...VALID, label: "" },
      good: { ...VALID, enabled: false },
    },
  });

  expect(Object.keys(config.acpAgents)).toEqual(["good"]);
  expect(config.acpAgents["good"]?.enabled).toBe(false);
  expect(problems).toHaveLength(1);
  expect(problems[0]).toMatchObject({ path: "acpAgents.bad" });
});

test("a profile, an agents row or a task default cannot name acp", () => {
  const profile = parse({
    profiles: { mine: { name: "Mine", agent: "acp" } },
    agents: { acp: { enabled: false } },
    tasks: { agent: "acp" },
  });

  expect(profile.profiles).toEqual([]);
  expect(profile.config.tasks.agent.value).toBeNull();
  expect(profile.problems.map((problem) => problem.path)).toEqual([
    "agents.acp",
    "profiles.mine",
    "tasks.agent",
  ]);
  expect(profile.problems[1]?.message).toContain("acpAgents");
});
