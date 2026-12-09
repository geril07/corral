import {
  EMPTY_CONFIG_REVISION,
  type ConfigPatch,
  type ConfigProblem,
} from "@corral/protocol/config";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import {
  ConfigChangedError,
  ConfigInvalidError,
  ConfigValidationError,
  applyConfigUpdate,
  configRevision,
} from "./config-update.ts";

const DATA_DIR = "/data";
const REPO = "/repos/app";

function update(text: string | undefined, patch: ConfigPatch) {
  const bytes = text === undefined ? undefined : Buffer.from(text, "utf8");
  return applyConfigUpdate({
    bytes,
    expectedRevision: configRevision(bytes),
    patch,
    dataDir: DATA_DIR,
  });
}

function updatedDocument(text: string | undefined, patch: ConfigPatch): Record<string, unknown> {
  return JSON.parse(update(text, patch).text);
}

function rejects(text: string | undefined, patch: ConfigPatch): ConfigProblem[] {
  try {
    update(text, patch);
  } catch (error) {
    if (error instanceof ConfigValidationError) return error.problems;
    throw error;
  }
  throw new Error("the update was expected to fail validation");
}

test("a missing file is an empty object with the empty-bytes revision", () => {
  const result = update(undefined, { tasks: { workspace: "new-worktree" } });

  expect(configRevision(undefined)).toBe(EMPTY_CONFIG_REVISION);
  expect(result.revision).toBe(configRevision(Buffer.from(result.text, "utf8")));
  expect(JSON.parse(result.text)).toEqual({ tasks: { workspace: "new-worktree" } });
});

test("a stale revision is a CONFIG_CHANGED refusal", () => {
  expect(() =>
    applyConfigUpdate({
      bytes: Buffer.from("{}"),
      expectedRevision: EMPTY_CONFIG_REVISION,
      patch: {},
      dataDir: DATA_DIR,
    }),
  ).toThrow(ConfigChangedError);
});

test("invalid JSON and a non-object root are CONFIG_INVALID refusals", () => {
  expect(() => update('{"tasks": ', {})).toThrow(ConfigInvalidError);
  expect(() => update("[1, 2]", {})).toThrow(ConfigInvalidError);
  expect(() => update("null", {})).toThrow(ConfigInvalidError);
});

test("top-level fields equal to a built-in default are stripped", () => {
  const doc = updatedDocument(undefined, {
    tasks: {
      agent: null,
      workspace: "main-worktree",
      worktreeRoot: `${DATA_DIR}/worktrees`,
      branchPrefix: "",
      slugMode: "title",
      view: "chat",
    },
    naming: { profile: null, timeoutSeconds: 8 },
    snooze: { presets: ["1h", "3h", "today 18:00", "tomorrow 09:00", "monday 09:00"] },
    agents: { claude: { enabled: true } },
  });

  expect(doc).toEqual({});
});

test("a non-default value survives while its default neighbour is stripped", () => {
  const doc = updatedDocument(undefined, {
    tasks: { workspace: "new-worktree", branchPrefix: "", slugMode: "generated" },
  });

  expect(doc).toEqual({ tasks: { workspace: "new-worktree", slugMode: "generated" } });
});

test("a project's explicit value equal to a built-in default is preserved", () => {
  const doc = updatedDocument(undefined, {
    tasks: { workspace: "new-worktree" },
    projects: { [REPO]: { workspace: "main-worktree" } },
  });

  expect(doc).toEqual({
    tasks: { workspace: "new-worktree" },
    projects: { [REPO]: { workspace: "main-worktree" } },
  });
});

test("an empty section patch leaves a hand-written default-equal value intact", () => {
  const before = JSON.stringify({ tasks: { workspace: "main-worktree" } });

  const doc = updatedDocument(before, { tasks: {} });

  expect(doc).toEqual({ tasks: { workspace: "main-worktree" } });
});

test("tasks.worktreeRoot with a trailing separator equal to the default is stripped", () => {
  const doc = updatedDocument(undefined, {
    tasks: { worktreeRoot: `${DATA_DIR}/worktrees/` },
  });

  expect(doc).toEqual({});
});

test("keys keep explicit entries and null unbinds, dropping only empty maps", () => {
  const doc = updatedDocument(undefined, {
    keys: {
      prefix: "alt+a",
      bindings: { "new-task": { set: "z" }, "close-tab": { unbind: true } },
      direct: { other: { set: "mod+n" } },
    },
  });

  expect(doc).toEqual({
    keys: {
      prefix: "alt+a",
      bindings: { "new-task": "z", "close-tab": null },
      direct: { other: "mod+n" },
    },
  });
});

test("an empty chord in a key patch is a CONFIG_VALIDATION_FAILED problem", () => {
  expect(rejects(undefined, { keys: { direct: { "new-task": { set: "" } } } })).toEqual([
    {
      severity: "error",
      path: "keys.direct.new-task",
      message: "use unbind instead of an empty chord",
    },
  ]);
});

test("an omitted section is untouched and unknown hand-edited content survives", () => {
  const before = JSON.stringify({
    "x-custom": { keep: { me: true } },
    tasks: { branchPrefix: "keep/" },
  });

  const doc = updatedDocument(before, { naming: { timeoutSeconds: 2 } });

  expect(doc["x-custom"]).toEqual({ keep: { me: true } });
  expect(doc["tasks"]).toEqual({ branchPrefix: "keep/" });
  expect(doc["naming"]).toEqual({ timeoutSeconds: 2 });
});

test("a non-object section is replaced by the object patch", () => {
  const doc = updatedDocument('{"tasks": "bad", "agents": [], "profiles": 3}', {
    tasks: { workspace: "new-worktree" },
    agents: { pi: { enabled: false } },
    profiles: { p: { name: "P", agent: "claude" } },
  });

  expect(doc).toEqual({
    tasks: { workspace: "new-worktree" },
    agents: { pi: { enabled: false } },
    profiles: { p: { name: "P", agent: "claude" } },
  });
});

test("a section patched to null is deleted", () => {
  const doc = updatedDocument(
    '{"tasks": {"workspace": "new-worktree"}, "naming": {"agent": "pi"}}',
    {
      tasks: null,
    },
  );

  expect(doc).toEqual({ naming: { agent: "pi" } });
});

test("a profile object replaces the definition cleanly and omits null fields", () => {
  const doc = updatedDocument(
    '{"profiles": {"p": {"name": "Old", "agent": "pi", "args": ["x"]}}}',
    {
      profiles: {
        p: {
          name: "P",
          agent: "claude",
          model: null,
          provider: null,
          command: null,
          enabled: true,
          args: [],
          env: [],
        },
      },
    },
  );

  expect(doc).toEqual({ profiles: { p: { name: "P", agent: "claude" } } });
});

test("a profile patched to null is deleted", () => {
  const doc = updatedDocument('{"profiles": {"p": {"name": "P", "agent": "pi"}}}', {
    profiles: { p: null },
  });

  expect(doc).toEqual({});
});

test("an inline env value blocks the write with a problem at the env entry", () => {
  const problems = rejects(undefined, {
    profiles: {
      p: { name: "P", agent: "claude", env: [{ targetName: "TOKEN", value: "sk-inline-value" }] },
    },
  });

  expect(problems).toEqual([
    {
      severity: "error",
      path: "profiles.p.env",
      message: "literal env values are not allowed in settings.json; use secretRef or fromEnv",
    },
  ]);
  expect(JSON.stringify(problems)).not.toContain("sk-inline-value");
});

test("disabling an agent a profile uses is a new error and blocks the write", () => {
  const before = JSON.stringify({
    profiles: { p: { name: "P", agent: "claude" } },
  });

  const problems = rejects(before, { agents: { claude: { enabled: false } } });

  expect(problems).toEqual([
    {
      severity: "error",
      path: "profiles.p",
      message: "the claude agent is disabled in agents",
    },
  ]);
});

test("deleting a profile that tasks reference is a new error and blocks the write", () => {
  const before = JSON.stringify({
    profiles: { p: { name: "P", agent: "claude" } },
    tasks: { profile: "p" },
  });

  const problems = rejects(before, { profiles: { p: null } });

  expect(problems).toEqual([
    { severity: "error", path: "tasks.profile", message: 'there is no valid profile with id "p"' },
  ]);
});

test("a second parent-path profile-id error blocks the write", () => {
  const before = JSON.stringify({ profiles: { "bad id": { name: "A", agent: "claude" } } });

  const problems = rejects(before, {
    profiles: { "also bad": { name: "B", agent: "claude" } },
  });

  expect(problems).toHaveLength(1);
  expect(problems[0]).toMatchObject({ severity: "error", path: "profiles" });
});

test("rewriting an invalid snooze preset list is blocked even when the same index was invalid", () => {
  const before = JSON.stringify({ snooze: { presets: ["not-a-time", "1h"] } });

  const problems = rejects(before, { snooze: { presets: ["not-a-time", "2h"] } });

  expect(problems).toEqual([
    expect.objectContaining({ severity: "error", path: "snooze.presets.0" }),
  ]);
});

test("patching a field inside an unknown agent entry is blocked at the entry", () => {
  const before = JSON.stringify({ agents: { bogus: { enabled: true } } });

  const problems = rejects(before, { agents: { bogus: { enabled: false } } });

  expect(problems).toEqual([
    {
      severity: "error",
      path: "agents.bogus",
      message: expect.stringContaining('unknown agent "bogus"'),
    },
  ]);
});

test("patching a field inside an invalid relative project key is blocked at the entry", () => {
  const before = JSON.stringify({ projects: { "relative/repo": { branchPrefix: "a/" } } });

  const problems = rejects(before, { projects: { "relative/repo": { branchPrefix: "b/" } } });

  expect(problems).toEqual([
    {
      severity: "error",
      path: 'projects."relative/repo"',
      message: "a project key must be an absolute repository path",
    },
  ]);
});

test("an unrelated pre-existing error does not deadlock fixing another section", () => {
  const before = JSON.stringify({ tasks: { worktreeRoot: "relative/root" } });

  const result = update(before, { naming: { timeoutSeconds: 4 } });
  const doc = JSON.parse(result.text);

  expect(doc).toEqual({
    tasks: { worktreeRoot: "relative/root" },
    naming: { timeoutSeconds: 4 },
  });
  expect(result.parsed.problems).toContainEqual(
    expect.objectContaining({ path: "tasks.worktreeRoot" }),
  );
});

test("patching a field to a still-invalid value is blocked at the touched field", () => {
  const before = JSON.stringify({ tasks: { branchPrefix: "keep/" } });

  const problems = rejects(before, { tasks: { branchPrefix: "bad prefix" } });

  expect(problems).toEqual([
    {
      severity: "error",
      path: "tasks.branchPrefix",
      message: expect.stringContaining("may not hold whitespace"),
    },
  ]);
});

test("keys.prefix null deletes the override and bindings null clears the map", () => {
  const doc = updatedDocument(
    '{"keys": {"prefix": "alt+b", "bindings": {"new-task": "z"}, "direct": {"new-task": "mod+n"}}}',
    { keys: { prefix: null, bindings: null } },
  );

  expect(doc).toEqual({ keys: { direct: { "new-task": "mod+n" } } });
});

test("a key reset deletes the override and an empty map is pruned", () => {
  const doc = updatedDocument('{"keys": {"bindings": {"new-task": "z"}}}', {
    keys: { bindings: { "new-task": { reset: true } } },
  });

  expect(doc).toEqual({});
});

test("a symlinked project key is matched by its canonical path, kept on update and removed on null", () => {
  const root = mkdtempSync(join(tmpdir(), "config-update-link-"));
  try {
    const repo = join(root, "repo");
    const link = join(root, "link");
    mkdirSync(repo);
    symlinkSync(repo, link);

    const before = JSON.stringify({ projects: { [link]: { branchPrefix: "linked/" } } });
    const updated = updatedDocument(before, {
      projects: { [repo]: { workspace: "new-worktree" } },
    });
    expect(updated["projects"]).toEqual({
      [link]: { branchPrefix: "linked/", workspace: "new-worktree" },
    });

    const removed = updatedDocument(JSON.stringify(updated), { projects: { [repo]: null } });
    expect(removed).toEqual({});
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a project path that cannot be resolved is reported at its quoted raw key", () => {
  const root = mkdtempSync(join(tmpdir(), "config-update-loop-"));
  try {
    const loop = join(root, "loop");
    symlinkSync(join(root, "other"), loop);
    symlinkSync(loop, join(root, "other"));

    const problems = rejects('{"projects": {"keep": {}}}', {
      projects: { [loop]: { workspace: "new-worktree" } },
    });

    expect(problems).toEqual([
      expect.objectContaining({ severity: "error", path: `projects."${loop}"` }),
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the written text is pretty JSON with one trailing newline", () => {
  const result = update(undefined, { tasks: { branchPrefix: "corral/" } });

  expect(result.text).toBe(`${JSON.stringify({ tasks: { branchPrefix: "corral/" } }, null, 2)}\n`);
  expect(result.text.endsWith("\n")).toBe(true);
  expect(result.text.endsWith("\n\n")).toBe(false);
});
