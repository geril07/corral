import { defaultClientConfig } from "@corral/protocol/config";
import { expect, test } from "vite-plus/test";
import type { SecretReader } from "../secrets/secret-store.ts";
import { parseConfigFile } from "./config-file.ts";

const DATA_DIR = "/data";
const defaults = defaultClientConfig(DATA_DIR);
const parseText = (value: unknown, secrets?: SecretReader) =>
  parseConfigFile(JSON.stringify(value), DATA_DIR, undefined, [], secrets);

function onlyProfile(value: unknown, secrets?: SecretReader) {
  const parsed = parseText(value, secrets);
  expect(parsed.problems).toEqual([]);
  expect(parsed.profiles).toHaveLength(1);
  return parsed.profiles[0]!;
}

const profile = (body: Record<string, unknown>) => ({ profiles: { p: body } });

test("a Claude profile with a model and environment references is a safe descriptor", () => {
  const parsed = onlyProfile({
    profiles: {
      "claude-gateway": {
        name: "Claude on gateway",
        agent: "claude",
        model: "claude-sonnet-4-5",
        env: [
          { targetName: "ANTHROPIC_AUTH_TOKEN", fromEnv: "CORRAL_CLAUDE_TOKEN" },
          { targetName: "ANTHROPIC_BASE_URL", fromEnv: "CORRAL_CLAUDE_URL" },
        ],
      },
    },
  });

  expect(parsed).toMatchObject({
    id: "claude-gateway",
    name: "Claude on gateway",
    agent: "claude",
    model: "claude-sonnet-4-5",
    provider: null,
    env: [
      { targetName: "ANTHROPIC_AUTH_TOKEN", fromEnv: "CORRAL_CLAUDE_TOKEN" },
      { targetName: "ANTHROPIC_BASE_URL", fromEnv: "CORRAL_CLAUDE_URL" },
    ],
  });
  expect(parsed.revision).toMatch(/^[0-9a-f]{12}$/);
});

test("each supported model/provider pair is accepted; opencode is env-only", () => {
  const codex = onlyProfile(
    profile({ name: "Codex", agent: "codex", model: "gpt-5-codex", provider: "openai" }),
  );
  expect(codex).toMatchObject({ model: "gpt-5-codex", provider: "openai" });

  const pi = onlyProfile(
    profile({
      name: "pi",
      agent: "pi",
      model: "anthropic/claude-sonnet-4:high",
      provider: "anthropic",
    }),
  );
  expect(pi).toMatchObject({ model: "anthropic/claude-sonnet-4:high", provider: "anthropic" });

  const opencode = onlyProfile(
    profile({
      name: "OpenCode",
      agent: "opencode",
      env: [{ targetName: "OPENAI_API_KEY", fromEnv: "OPENAI_KEY" }],
    }),
  );
  expect(opencode).toMatchObject({
    model: null,
    provider: null,
    env: [{ targetName: "OPENAI_API_KEY", fromEnv: "OPENAI_KEY" }],
  });

  const antigravity = onlyProfile(
    profile({
      name: "Antigravity",
      agent: "antigravity",
      env: [{ targetName: "GEMINI_API_KEY", secretRef: "gemini" }],
    }),
  );
  expect(antigravity).toMatchObject({
    model: null,
    provider: null,
    env: [{ targetName: "GEMINI_API_KEY", secretRef: "gemini" }],
  });
});

test("a revision follows the launch-relevant content", () => {
  const first = onlyProfile(profile({ name: "A", agent: "claude", model: "one" })).revision;
  const same = onlyProfile(profile({ name: "A", agent: "claude", model: "one" })).revision;
  const model = onlyProfile(profile({ name: "A", agent: "claude", model: "two" })).revision;
  const env = onlyProfile(
    profile({
      name: "A",
      agent: "claude",
      model: "one",
      env: [{ targetName: "TOKEN", fromEnv: "SERVER_TOKEN" }],
    }),
  ).revision;

  expect(same).toBe(first);
  expect(model).not.toBe(first);
  expect(env).not.toBe(first);
});

test("a referenced secret's digest moves the revision without appearing in it", () => {
  const values = new Map([["token", "first-secret"]]);
  const secrets: SecretReader = {
    get: (name) => values.get(name),
    sha256: (name) => (values.has(name) ? `digest-${values.get(name)}` : undefined),
  };
  const withSecret = () =>
    onlyProfile(
      profile({
        name: "P",
        agent: "claude",
        env: [{ targetName: "TOKEN", secretRef: "token" }],
      }),
      secrets,
    ).revision;

  const first = withSecret();
  expect(withSecret()).toBe(first);
  values.set("token", "second-secret");
  expect(withSecret()).not.toBe(first);
  // A missing secret is its own sentinel, so deleting it also changes the revision.
  values.delete("token");
  expect(withSecret()).not.toBe(first);
  expect(withSecret()).toBe(withSecret());
});

test("profiles sit beside keys; an invalid key entry still drops only itself", () => {
  const parsed = parseText({
    keys: { prefix: "ctrl+b", bindings: { "toggle-sidebar": "z" } },
    profiles: { p: { name: "P", agent: "pi" } },
  });

  expect(parsed.problems).toEqual([]);
  expect(parsed.config.keys.prefix).toBe("ctrl+b");
  expect(parsed.config.keys.bindings["toggle-sidebar"]).toBe("z");
  expect(parsed.profiles).toHaveLength(1);

  const broken = parseText({
    keys: { bindings: { "toggle-sidebar": true } },
    profiles: { p: { name: "P", agent: "pi" } },
  });
  expect(broken.profiles).toHaveLength(1);
  expect(broken.problems).toHaveLength(1);
  expect(broken.config.keys.bindings).toEqual({});
});

const wholeProfileFailures: [name: string, body: Record<string, unknown>, message: string][] = [
  ["an unknown key", { name: "P", agent: "claude", favourite: "x" }, "unknown key"],
  ["a missing name", { agent: "claude" }, "non-empty name"],
  ["a non-string name", { name: 3, agent: "claude" }, "non-empty name"],
  ["an unknown agent", { name: "P", agent: "grok" }, "agent must be one of"],
  ["a bad model", { name: "P", agent: "claude", model: "bad model" }, "valid native model id"],
  [
    "a provider on claude",
    { name: "P", agent: "claude", provider: "gateway" },
    "claude has no provider flag",
  ],
  [
    "a model on opencode",
    { name: "P", agent: "opencode", model: "gpt" },
    "opencode has no model flag",
  ],
  [
    "a provider on opencode",
    { name: "P", agent: "opencode", provider: "openai" },
    "opencode has no provider flag",
  ],
  [
    "a model on antigravity",
    { name: "P", agent: "antigravity", model: "gemini-3" },
    "antigravity has no model flag",
  ],
  [
    "a provider on antigravity",
    { name: "P", agent: "antigravity", provider: "google" },
    "antigravity has no provider flag",
  ],
  [
    "a pi provider without a model",
    { name: "P", agent: "pi", provider: "anthropic" },
    "pi needs a model",
  ],
  [
    "a bad provider",
    { name: "P", agent: "codex", provider: "not a provider" },
    "valid native provider id",
  ],
  ["a non-array env", { name: "P", agent: "claude", env: "TOKEN" }, "env must be an array"],
  [
    "a malformed env target",
    { name: "P", agent: "claude", env: [{ targetName: "BAD NAME", fromEnv: "SERVER" }] },
    "targetName must be",
  ],
  [
    "a malformed env source",
    { name: "P", agent: "claude", env: [{ targetName: "TOKEN", fromEnv: "BAD NAME" }] },
    "fromEnv must be",
  ],
  [
    "a malformed secret reference",
    { name: "P", agent: "claude", env: [{ targetName: "TOKEN", secretRef: "../token" }] },
    "secretRef must be",
  ],
  [
    "a duplicate env target",
    {
      name: "P",
      agent: "claude",
      env: [
        { targetName: "TOKEN", fromEnv: "A" },
        { targetName: "TOKEN", fromEnv: "B" },
      ],
    },
    "same variable twice",
  ],
];

test.for(wholeProfileFailures)("%s drops the whole profile", ([, body, message]) => {
  const parsed = parseText(profile(body));
  expect(parsed.profiles).toEqual([]);
  expect(parsed.problems.length).toBeGreaterThan(0);
  expect(parsed.problems[0]).toMatchObject({ severity: "error" });
  expect(parsed.problems[0]?.message).toContain(message);
  expect(parsed.config).toEqual(defaults);
});

test("a literal env value is refused at the env entry without quoting it", () => {
  const secret = "sk-live-should-never-appear";
  for (const env of [
    [{ targetName: "TOKEN", value: secret }],
    [{ targetName: "TOKEN", fromEnv: "SERVER", value: secret }],
    [{ targetName: "TOKEN", secretRef: "token", value: secret }],
  ]) {
    const parsed = parseText(profile({ name: "P", agent: "claude", env }));
    expect(parsed.profiles).toEqual([]);
    expect(parsed.problems).toEqual([
      {
        severity: "error",
        path: "profiles.p.env",
        message: "literal env values are not allowed in settings.json; use secretRef or fromEnv",
      },
    ]);
    expect(JSON.stringify(parsed)).not.toContain(secret);
  }
});

test("an unknown env key that is not value is refused without echoing it", () => {
  const parsed = parseText(
    profile({
      name: "P",
      agent: "claude",
      env: [{ targetName: "TOKEN", fromEnv: "A", extra: "x" }],
    }),
  );

  expect(parsed.profiles).toEqual([]);
  expect(parsed.problems).toEqual([
    {
      severity: "error",
      path: "profiles.p.env",
      message: "an env entry holds only targetName and one source",
    },
  ]);
});

const reserved: string[] = [
  "CORRAL_SESSION_ID",
  "CORRAL_STATUS_TOKEN",
  "TERM",
  "PATH",
  "SHELL",
  "HOME",
  "XDG_CONFIG_HOME",
  "NODE_OPTIONS",
  "LD_PRELOAD",
  "DYLD_INSERT_LIBRARIES",
  "BASH_ENV",
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_CONFIG_CONTENT",
  "PI_CODING_AGENT_SESSION_DIR",
  "PI_PACKAGE_DIR",
  "MY_HOME",
  "SOME_CONFIG_THING",
];
test.for(reserved)("a profile may not set %s", (name) => {
  const parsed = parseText(
    profile({
      name: "P",
      agent: "claude",
      env: [{ targetName: name, fromEnv: "SERVER_VALUE" }],
    }),
  );
  expect(parsed.profiles).toEqual([]);
  expect(parsed.problems[0]?.message).toBe("env may not set a reserved variable");
});

test("config problems never echo values or keys from the file", () => {
  const secret = "sk-live-should-never-appear";
  const parsed = parseText({
    profiles: {
      ["x".repeat(70)]: {
        name: secret,
        agent: "claude",
        env: [{ targetName: "TOKEN", fromEnv: secret }],
      },
    },
  });
  expect(parsed.profiles).toEqual([]);
  expect(JSON.stringify(parsed)).not.toContain(secret);
  expect(parsed.problems).toEqual([
    expect.objectContaining({ path: "profiles", message: expect.not.stringContaining(secret) }),
  ]);
});

test("an invalid profile id is reported at the section, not by echoing the key", () => {
  const parsed = parseText({ profiles: { "profile with spaces": { name: "P", agent: "claude" } } });
  expect(parsed.profiles).toEqual([]);
  expect(parsed.problems).toEqual([
    {
      severity: "error",
      path: "profiles",
      message:
        "a profile id must be letters, digits, dot, underscore or dash, starting with a letter or digit",
    },
  ]);
});

test("an empty or missing profiles table leaves the defaults and the keys untouched", () => {
  expect(parseText({ profiles: {} })).toEqual({
    config: defaults,
    profiles: [],
    problems: [],
    editorCommand: "",
  });
  expect(parseText({ profiles: { p: 3 } }).profiles).toEqual([]);
  expect(parseText({ profiles: { p: 3 } }).problems[0]).toMatchObject({
    path: "profiles.p",
    message: "expected an object, got a number",
  });
});

test("a secretRef is checked for SECRET_NAME syntax only, never for existence", () => {
  const secrets: SecretReader = { get: () => undefined, sha256: () => undefined };
  const descriptor = onlyProfile(
    {
      profiles: {
        p: {
          name: "P",
          agent: "claude",
          env: [{ targetName: "TOKEN", secretRef: "never-stored" }],
        },
      },
    },
    secrets,
  );
  expect(descriptor.env).toEqual([{ targetName: "TOKEN", secretRef: "never-stored" }]);
});
