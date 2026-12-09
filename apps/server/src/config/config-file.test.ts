import { ClientConfig, ConfigProblem, defaultClientConfig } from "@corral/protocol/config";
import * as fc from "fast-check";
import { expect, test } from "vite-plus/test";
import { parseConfigFile } from "./config-file.ts";

const DATA_DIR = "/data";
const defaults = defaultClientConfig(DATA_DIR);
const parseText = (text: string) => parseConfigFile(text, DATA_DIR);
const parseJson = (value: unknown) => parseText(JSON.stringify(value));

test("an empty object is the defaults, without problems", () => {
  expect(parseJson({})).toEqual({
    config: defaults,
    profiles: [],
    problems: [],
    editorCommand: "",
  });
});

test("a missing section leaves its defaults alone", () => {
  expect(parseJson({ profiles: {} })).toEqual({
    config: defaults,
    profiles: [],
    problems: [],
    editorCommand: "",
  });
});

test("an invalid JSON document is one problem on the whole file", () => {
  const { config, problems } = parseText('{"keys": ');

  expect(config).toEqual(defaults);
  expect(problems).toEqual([{ severity: "error", path: "", message: "invalid JSON" }]);
});

test("a non-object root is one problem on the whole file", () => {
  for (const text of ["[]", "null", "3", '"x"']) {
    const { config, problems } = parseText(text);
    expect(config).toEqual(defaults);
    expect(problems).toEqual([
      { severity: "error", path: "", message: "the file is not a JSON object" },
    ]);
  }
});

test("an unknown section is reported and the rest applies", () => {
  const { config, problems } = parseJson({ other: 1, tasks: { workspace: "new-worktree" } });

  expect(problems).toEqual([
    { severity: "error", path: "other", message: 'unknown section "other"' },
  ]);
  expect(config.tasks.workspace).toEqual({ value: "new-worktree", source: "global" });
});

test("keys are raw overrides, applied without defaults or action checks", () => {
  const { config, problems } = parseJson({
    keys: {
      prefix: "ctrl+a",
      bindings: { "toggle-sidebar": "b", "close-tab": null, "not-an-action": "z" },
      direct: { "new-task": "mod+n" },
    },
  });

  expect(problems).toEqual([]);
  expect(config.keys).toEqual({
    prefix: "ctrl+a",
    bindings: { "toggle-sidebar": "b", "close-tab": null, "not-an-action": "z" },
    direct: { "new-task": "mod+n" },
  });
});

test("an empty chord is an explicit unbind", () => {
  const { config, problems } = parseJson({
    keys: { bindings: { "new-task": "" }, direct: { "new-task": "" } },
  });

  expect(problems).toEqual([]);
  expect(config.keys.bindings).toEqual({ "new-task": null });
  expect(config.keys.direct).toEqual({ "new-task": null });
});

test("a key outside prefix, bindings and direct is reported", () => {
  const { problems } = parseJson({ keys: { other: "x" } });

  expect(problems).toEqual([
    { severity: "error", path: "keys.other", message: 'unknown key "other"' },
  ]);
});

const rejectedKeys: [value: unknown, path: string, message: string][] = [
  [{ keys: 5 }, "keys", "expected an object, got a number"],
  [{ keys: { prefix: 5 } }, "keys.prefix", "expected a string, got a number"],
  [{ keys: { prefix: null } }, "keys.prefix", "expected a string, got null"],
  [{ keys: { prefix: "" } }, "keys.prefix", "the prefix may not be empty"],
  [{ keys: { bindings: 5 } }, "keys.bindings", "expected an object, got a number"],
  [{ keys: { direct: [] } }, "keys.direct", "expected an object, got an array"],
  [
    { keys: { bindings: { "new-task": true } } },
    "keys.bindings.new-task",
    "expected a string, got a boolean",
  ],
  [
    { keys: { direct: { "new-task": 7 } } },
    "keys.direct.new-task",
    "expected a string, got a number",
  ],
];
test.for(rejectedKeys)("%j is rejected at %s", ([value, path, message]) => {
  const parsed = parseJson(value);

  expect(parsed.problems).toHaveLength(1);
  expect(parsed.problems[0]).toMatchObject({ severity: "error", path });
  expect(parsed.problems[0]?.message).toContain(message);
});

test("an invalid binding drops only that entry", () => {
  const { config, problems } = parseJson({
    keys: { bindings: { "toggle-sidebar": "z", "new-task": 4 } },
  });

  expect(config.keys.bindings).toEqual({ "toggle-sidebar": "z" });
  expect(problems.map((problem) => problem.path)).toEqual(["keys.bindings.new-task"]);
});

test("a __proto__ key binding is reported instead of silently dropped", () => {
  const { config, problems } = parseText(
    '{"keys": {"bindings": {"__proto__": "x"}, "direct": {"__proto__": "mod+x"}}}',
  );

  expect(problems).toEqual([
    {
      severity: "error",
      path: "keys.bindings.__proto__",
      message: '"__proto__" is not a valid key binding name',
    },
    {
      severity: "error",
      path: "keys.direct.__proto__",
      message: '"__proto__" is not a valid key binding name',
    },
  ]);
  expect(config.keys.bindings).toEqual({});
  expect(config.keys.direct).toEqual({});
});

test("editor.command is parsed and validated on the server, never in the client config", () => {
  const parsed = parseJson({ editor: { command: "code --goto {file}:{line}:{column}" } });

  expect(parsed.problems).toEqual([]);
  expect(parsed.editorCommand).toBe("code --goto {file}:{line}:{column}");
  expect("editor" in parsed.config).toBe(false);
});

test("an editor command with an unknown placeholder is a problem", () => {
  const { problems, editorCommand } = parseJson({ editor: { command: "code {lineno}" } });

  expect(editorCommand).toBe("");
  expect(problems).toEqual([
    {
      severity: "error",
      path: "editor.command",
      message: "unknown placeholder {lineno}; use {file}, {line} or {column}",
    },
  ]);
});

test("arbitrary text never throws and always yields a valid state", () => {
  fc.assert(
    fc.property(fc.string(), (text) => {
      const { config, problems } = parseText(text);
      expect(ClientConfig.safeParse(config).success).toBe(true);
      for (const problem of problems) ConfigProblem.parse(problem);
    }),
  );
});
