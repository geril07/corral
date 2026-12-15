import { defaultModelPolicy, modelVisible, ModelPreferences } from "@corral/protocol/models";
import type { ChatModelRef } from "@corral/protocol/chat";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { useServer, within } from "../../test/server-fixture.ts";
import { useFakeAgents } from "../../test/fake-agents.ts";
import { DEFAULT_MODELS, FakeClaudeSdk } from "../../test/fake-agents/fake-claude-sdk.ts";
import { addProject } from "../../test/project-fixture.ts";
import { processExists, sessionsOf } from "../../test/session-helpers.ts";
import { SqliteChatChoices } from "../chat/sqlite-chat-choices.ts";
import type { ChatChoiceScope } from "../chat/chat-choices.ts";
import { openDatabase } from "../storage/database.ts";

const server = useServer({
  modelCatalogTimeoutMs: 2000,
  // The metadata probe is the driver's own SDK seam; no real Claude install or login is involved.
  claudeSdk: new FakeClaudeSdk({ models: DEFAULT_MODELS }),
});
const agents = useFakeAgents();
const scope = { kind: "pi" as const, profileId: null };
const codexScope = (profileId: string) => ({ kind: "codex" as const, profileId });

/** Seeds a row the way a live agent's read-back would, for tests about shared reads, not writes. */
function seedConfirmedMemory(
  dataDir: string,
  choiceScope: ChatChoiceScope,
  model: ChatModelRef,
  level: string,
): void {
  const db = openDatabase(dataDir);
  try {
    new SqliteChatChoices(db).rememberLevel(choiceScope, model, level);
  } finally {
    db.close();
  }
}

test("shared preferences watch/save conflict and survive restart without native launches", async () => {
  await mkdir(server.configDir, { recursive: true });
  const launchConfig = `${JSON.stringify({ keys: { prefix: "alt+b" } }, null, 2)}\n`;
  await writeFile(join(server.configDir, "settings.json"), launchConfig);
  const a = await server.rpc(),
    b = await server.rpc();
  const stream = await b.models.watch();
  const iterator = stream[Symbol.asyncIterator]();
  expect((await within(iterator.next(), "initial preferences")).value).toEqual([]);
  const policy = {
    ...defaultModelPolicy(),
    mode: "allow" as const,
    allow: [{ type: "provider" as const, provider: "work" }],
  };
  const saved = await a.models.save({ scope, revision: 0, policy });
  expect(saved.revision).toBeGreaterThan(0);
  const preferenceFile = join(server.configDir, "models.json");
  expect(JSON.parse(await readFile(preferenceFile, "utf8"))).toMatchObject({
    preferences: [{ scope: { kind: "pi" }, policy: { mode: "allow", allow: policy.allow } }],
  });
  expect(await readFile(join(server.configDir, "settings.json"), "utf8")).toBe(launchConfig);
  expect((await within(iterator.next(), "shared update")).value).toEqual([saved]);
  await expect(
    b.models.save({ scope, revision: 0, policy: defaultModelPolicy() }),
  ).rejects.toMatchObject({ code: "MODEL_PREFERENCES_CHANGED" });
  await a.models.save({
    scope: { kind: "pi", profileId: "personal" },
    revision: 0,
    policy: defaultModelPolicy(),
  });
  expect(await agents.launches()).toEqual([]);
  await server.restart();
  const api = await server.rpc();
  const restored = await api.models.watch();
  const records = (await restored[Symbol.asyncIterator]().next()).value;
  expect(records).toContainEqual(saved);
  expect(records).toHaveLength(2);
});

test("shared target order saves with revision checks and preserves model preferences", async () => {
  const api = await server.rpc();
  const order = [
    { kind: "opencode" as const, profileId: null },
    { kind: "claude" as const, profileId: null },
    { kind: "pi" as const, profileId: "work" },
  ];
  expect(await api.models.targetOrder()).toEqual({ revision: 0, order: [] });
  const first = await api.models.save({ scope, revision: 0, policy: defaultModelPolicy() });
  const saved = await api.models.saveTargetOrder({ revision: 0, order });
  expect(saved.order).toEqual(order);
  expect(saved.revision).toBeGreaterThan(0);
  await expect(
    api.models.saveTargetOrder({ revision: 0, order: order.slice(0, 1) }),
  ).rejects.toMatchObject({ code: "MODEL_PREFERENCES_CHANGED" });
  const file = join(server.configDir, "models.json");
  expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({
    preferences: [{ scope: { kind: "pi" }, policy: defaultModelPolicy() }],
    targetOrder: order,
  });
  const next = await api.models.save({
    ...first,
    policy: { ...defaultModelPolicy(), deny: [{ type: "provider", provider: "hidden" }] },
  });
  expect(next.revision).not.toBe(first.revision);
  expect((await api.models.targetOrder()).order).toEqual(order);
});

test("external model config replacement is watched and invalidates an outstanding editor", async () => {
  const api = await server.rpc();
  const first = await api.models.save({ scope, revision: 0, policy: defaultModelPolicy() });
  const stream = await api.models.watch();
  const iterator = stream[Symbol.asyncIterator]();
  expect((await within(iterator.next(), "initial config preferences")).value).toEqual([first]);

  const policy = {
    ...defaultModelPolicy(),
    favorites: [
      { provider: null, id: "native model" },
      { provider: "work", id: "second" },
    ],
    deny: [{ type: "provider" as const, provider: "hidden" }],
    providerOrder: ["work", "personal"],
    modelOrder: [{ provider: null, id: "native model" }],
  };
  const file = join(server.configDir, "models.json");
  const replacement = join(server.configDir, "edited-models.json");
  await writeFile(replacement, JSON.stringify({ preferences: [{ scope, policy }] }));
  await rename(replacement, file);
  const next = ModelPreferences.array().parse(
    (await within(iterator.next(), "external config edit")).value,
  );
  expect(next).toEqual([{ scope, policy, revision: expect.any(Number) }]);
  expect(next[0]!.revision).not.toBe(first.revision);
  await expect(api.models.save(first)).rejects.toMatchObject({ code: "MODEL_PREFERENCES_CHANGED" });
  expect(JSON.parse(await readFile(file, "utf8")).preferences[0].policy.favorites[0].id).toBe(
    "native model",
  );
  const saved = await api.models.save({ ...next[0]!, policy: defaultModelPolicy() });
  expect(saved.policy).toEqual(defaultModelPolicy());
  await iterator.return?.();
  expect(await agents.launches()).toEqual([]);
});

test("a malformed or duplicate model config is never overwritten by Settings", async () => {
  const api = await server.rpc();
  const first = await api.models.save({ scope, revision: 0, policy: defaultModelPolicy() });
  const file = join(server.configDir, "models.json");
  const refuse = async (contents: string) => {
    await writeFile(file, contents);
    const failure = await api.models.save(first).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "MODEL_PREFERENCES_CONFIG_INVALID" });
    expect(JSON.stringify(failure)).not.toContain("private-config-sentinel");
    expect(await readFile(file, "utf8")).toBe(contents);
  };
  await refuse('{"preferences": ["private-config-sentinel"');
  await refuse(
    JSON.stringify({
      preferences: [
        { scope, policy: first.policy },
        { scope, policy: first.policy },
      ],
    }),
  );
});

test.skipIf(process.platform === "win32")(
  "the model preference file is private to its user",
  async () => {
    const api = await server.rpc();
    await api.models.save({ scope, revision: 0, policy: defaultModelPolicy() });
    expect((await stat(join(server.configDir, "models.json"))).mode & 0o777).toBe(0o600);
  },
);

test("pi discovery is deduplicated, scoped to the workspace and leaves no task/session/native process", async () => {
  const { project } = await addProject(server, "catalog");
  const api = await server.rpc();
  const input = { scope, context: { projectId: project.id } };
  const [a, b] = await Promise.all([api.models.catalog(input), api.models.catalog(input)]);
  expect(a).toEqual(b);
  expect(a.status).toBe("ready");
  expect(a.models.map((m) => m.id)).toEqual(["stub-1", "stub-2"]);
  expect(await api.models.catalog(input)).toEqual(a);
  const launches = (await agents.launches()).filter((l) => l.argv.includes("--no-session"));
  expect(launches).toHaveLength(1);
  expect(launches[0]).toMatchObject({ cwd: project.path, env: {} });
  expect(launches[0]!.argv).toEqual(["--mode", "rpc", "--no-session"]);
  expect(processExists(launches[0]!.pid)).toBe(false);
  const tasks = await api.tasks.watch();
  expect((await tasks[Symbol.asyncIterator]().next()).value).toEqual([]);
  const sessions = await api.sessions.watch();
  expect((await sessions[Symbol.asyncIterator]().next()).value).toEqual([]);
});

test("new discovery models obey saved provider rules; failed refresh keeps inventory and hides native diagnostics", async () => {
  const { project } = await addProject(server, "refresh");
  const api = await server.rpc();
  const input = { scope, context: { projectId: project.id } };
  const first = await api.models.catalog(input);
  const saved = await api.models.save({
    scope,
    revision: 0,
    policy: {
      ...defaultModelPolicy(),
      mode: "allow",
      allow: [{ type: "provider", provider: "stub" }],
    },
  });
  await mkdir(agents.piRpcHome, { recursive: true });
  await writeFile(join(agents.piRpcHome, "catalog-extra"), "");
  const next = await api.models.catalog({ ...input, refresh: true });
  expect(next.models).toHaveLength(first.models.length + 1);
  expect(modelVisible(saved.policy, next.models.at(-1)!)).toBe(true);
  await writeFile(join(agents.piRpcHome, "catalog-error"), "");
  const stale = await api.models.catalog({ ...input, refresh: true });
  expect(stale.status).toBe("stale");
  expect(stale.models).toEqual(next.models);
  expect(JSON.stringify(stale)).not.toContain("secret-native-diagnostic");
});

test("thinking memory is shared across clients only once confirmed and survives restart", async () => {
  const { project } = await addProject(server, "thinking-memory");
  const a = await server.rpc();
  const b = await server.rpc();
  const input = { scope, context: { projectId: project.id } };
  const model = { provider: "stub", id: "stub-2" };
  expect((await a.models.catalog(input)).status).toBe("ready");
  expect(await b.models.thinking({ scope, model })).toEqual({ level: null, variant: null });
  expect((await b.models.catalog(input)).rememberedThinking).toEqual([]);

  seedConfirmedMemory(server.dataDir, scope, model, "high");
  expect((await b.models.catalog(input)).rememberedThinking).toContainEqual({
    model,
    level: "high",
  });
  await expect(b.models.thinking({ scope, model })).resolves.toEqual({
    level: "high",
    variant: null,
  });
  await server.restart();
  const resumed = await server.rpc();
  await expect(resumed.models.thinking({ scope, model })).resolves.toEqual({
    level: "high",
    variant: null,
  });
  expect((await resumed.models.catalog(input)).rememberedThinking).toContainEqual({
    model,
    level: "high",
  });
});

test("the last explicitly selected model is shared, complete, remembers each model's thinking and survives restart", async () => {
  const a = await server.rpc();
  const b = await server.rpc();
  const readMemory = async (api: typeof a) => {
    const stream = await api.models.memory();
    const iterator = stream[Symbol.asyncIterator]();
    const first = await within(iterator.next(), "model memory snapshot");
    await iterator.return?.();
    return first.value;
  };
  expect(await readMemory(a)).toEqual([]);

  const stubOne = { provider: "stub", id: "stub-1" };
  const stubTwo = { provider: "stub", id: "stub-2" };
  const target = {
    kind: "pi" as const,
    profileId: "work",
    profileRevision: "rev-1",
    model: stubTwo,
  };
  await a.models.select({ target });
  expect(await readMemory(b)).toEqual([{ target, thinking: { level: null, variant: null } }]);

  const workScope = { kind: "pi" as const, profileId: "work" };
  await a.models.select({
    thinking: {
      scope: workScope,
      model: stubTwo,
      choice: { level: "high", variant: null },
    },
  });
  expect(await readMemory(b)).toEqual([{ target, thinking: { level: "high", variant: null } }]);
  // Another model or profile keeps its own preference and never changes the remembered model.
  await a.models.select({
    thinking: {
      scope: workScope,
      model: stubOne,
      choice: { level: "low", variant: null },
    },
  });
  await a.models.select({
    thinking: {
      scope: { kind: "pi", profileId: null },
      model: stubTwo,
      choice: { level: "off", variant: null },
    },
  });
  await a.models.select({
    thinking: {
      scope: { kind: "pi", profileId: null },
      model: stubOne,
      choice: { level: "low", variant: null },
    },
  });
  expect(await readMemory(b)).toEqual([{ target, thinking: { level: "high", variant: null } }]);
  expect(await a.models.thinking({ scope: workScope, model: stubTwo })).toEqual({
    level: "high",
    variant: null,
  });
  expect(await a.models.thinking({ scope: workScope, model: stubOne })).toEqual({
    level: "low",
    variant: null,
  });
  expect(
    await a.models.thinking({ scope: { kind: "pi", profileId: null }, model: stubTwo }),
  ).toEqual({ level: "off", variant: null });

  // Selecting another model restores that combination's own remembered thinking.
  await a.models.select({
    target: { ...target, profileId: null, profileRevision: null, model: stubOne },
  });
  expect(await readMemory(b)).toEqual([
    {
      target: {
        kind: "pi",
        profileId: null,
        profileRevision: null,
        model: stubOne,
      },
      thinking: { level: "low", variant: null },
    },
  ]);
  // Explicitly selecting Default replaces the model's remembered explicit level.
  await a.models.select({
    thinking: {
      scope: { kind: "pi", profileId: null },
      model: stubOne,
      choice: { level: null, variant: null },
    },
  });
  expect(await readMemory(b)).toEqual([
    {
      target: {
        kind: "pi",
        profileId: null,
        profileRevision: null,
        model: stubOne,
      },
      thinking: { level: null, variant: null },
    },
  ]);

  await server.restart();
  const resumed = await server.rpc();
  expect(await readMemory(resumed)).toEqual([
    {
      target: {
        kind: "pi",
        profileId: null,
        profileRevision: null,
        model: stubOne,
      },
      thinking: { level: null, variant: null },
    },
  ]);
  expect(await resumed.models.thinking({ scope: workScope, model: stubTwo })).toEqual({
    level: "high",
    variant: null,
  });
  expect(
    await resumed.models.thinking({ scope: { kind: "pi", profileId: null }, model: stubTwo }),
  ).toEqual({ level: "off", variant: null });
});

test("OpenCode probes its own server, gets enabled provider/model identities and never creates a conversation", async () => {
  const { project } = await addProject(server, "opencode-catalog");
  const api = await server.rpc();
  const catalog = await api.models.catalog({
    scope: { kind: "opencode", profileId: null },
    context: { projectId: project.id },
  });
  // Equal startup snapshots do not prove plugin loading finished, so the inventory is partial.
  expect(catalog.status).toBe("partial");
  expect(catalog.models).toEqual([
    {
      provider: "stub",
      providerName: "Stub Provider",
      id: "stub-model",
      name: "Stub Model",
      variants: ["balanced", "high", "custom", "Default"],
    },
    {
      provider: "other",
      providerName: "Other Provider",
      id: "other-model",
      name: "Other Model",
      variants: [],
    },
  ]);
  expect(JSON.stringify(catalog)).not.toContain("overlay-secret");
  const journal = await readFile(agents.openCodeLog, "utf8");
  expect(journal).toContain('"action":"model-list"');
  expect(journal).not.toContain('"action":"session-create"');
  for (const launch of await agents.launches()) expect(processExists(launch.pid)).toBe(false);
});

test("partial OpenCode refreshes retain useful models and saved rules, while growing catalogs settle", async () => {
  const { project } = await addProject(server, "partial");
  const api = await server.rpc();
  const input = {
    scope: { kind: "opencode" as const, profileId: null },
    context: { projectId: project.id },
  };
  await mkdir(agents.openCodeState, { recursive: true });
  await writeFile(join(agents.openCodeState, "catalog-mode"), "omits-after:1");
  const full = await api.models.catalog(input);
  expect(full.models.map((model) => model.id)).toContain("other-model");
  await writeFile(join(agents.openCodeState, "catalog-mode"), "partial-error");
  await server.restart();
  const resumed = await server.rpc();
  expect(await resumed.models.catalog({ ...input, interim: true })).toMatchObject({
    checking: true,
    status: "partial",
    models: full.models,
  });
  const partial = await resumed.models.catalog(input);
  expect(partial.status).toBe("partial");
  expect(partial.models).toEqual(full.models);
  await writeFile(join(agents.openCodeState, "catalog-mode"), "growing");
  const growing = await resumed.models.catalog({ ...input, refresh: true });
  expect(growing.status).toBe("partial");
  expect(growing.models).toEqual(full.models);
});

test("OpenCode discovery accepts a single named variant and treats malformed lists as failed refreshes", async () => {
  const { project } = await addProject(server, "opencode-variants");
  const api = await server.rpc();
  const input = {
    scope: { kind: "opencode" as const, profileId: null },
    context: { projectId: project.id },
  };
  await mkdir(agents.openCodeState, { recursive: true });
  await writeFile(join(agents.openCodeState, "catalog-mode"), "single-variant");
  const single = await api.models.catalog(input);
  expect(single.models[0]?.variants).toEqual(["solo"]);
  await writeFile(join(agents.openCodeState, "catalog-mode"), "malformed-variants");
  const failed = await api.models.catalog({ ...input, refresh: true });
  expect(failed.status).toBe("stale");
  expect(failed.models).toEqual(single.models);
});

test("separate profiles resolve their own references, reject stale revisions, and never expose values", async () => {
  const { project } = await addProject(server, "profiles");
  const api = await server.rpc();
  vi.stubEnv("CATALOG_PERSONAL", "personal-secret");
  vi.stubEnv("CATALOG_WORK", "work-secret");
  vi.stubEnv("FAKE_AGENT_LOG_ENV", "DISCOVERY_ACCOUNT");
  await mkdir(server.configDir, { recursive: true });
  await writeFile(
    join(server.configDir, "settings.json"),
    JSON.stringify({
      profiles: {
        personal: {
          name: "Personal",
          agent: "pi",
          env: [{ targetName: "DISCOVERY_ACCOUNT", fromEnv: "CATALOG_PERSONAL" }],
        },
        work: {
          name: "Work",
          agent: "pi",
          env: [{ targetName: "DISCOVERY_ACCOUNT", fromEnv: "CATALOG_WORK" }],
        },
      },
    }),
  );
  const config = await within(
    (async () => {
      for await (const state of await api.config.watch())
        if (state.profiles.length === 2) return state;
      throw new Error("config watch ended");
    })(),
    "profiles",
  );
  const input = (id: string) => ({
    scope: { kind: "pi" as const, profileId: id },
    context: { projectId: project.id },
    expectedProfileRevision: config.profiles.find((p) => p.id === id)!.revision,
  });
  const results = await Promise.all([
    api.models.catalog(input("personal")),
    api.models.catalog(input("work")),
  ]);
  expect(results.map((result) => result.status)).toEqual(["ready", "ready"]);
  const launches = await agents.launches();
  expect(
    launches
      .map((l) => l.envSentinels["DISCOVERY_ACCOUNT"])
      .toSorted((a, b) => (a ?? "").localeCompare(b ?? "")),
  ).toEqual(["personal-secret", "work-secret"]);
  expect(JSON.stringify(results)).not.toContain("-secret");
  const stale = await api.models.catalog({ ...input("work"), expectedProfileRevision: "stale" });
  expect(stale.status).toBe("error");
  expect(await agents.launches()).toHaveLength(2);
});

test("shutdown stops an unanswered metadata process and releases its native claim", async () => {
  const { project } = await addProject(server, "shutdown");
  const api = await server.rpc();
  vi.stubEnv("FAKE_PI_RPC", "silent");
  const pending = api.models
    .catalog({ scope, context: { projectId: project.id } })
    .catch(() => undefined);
  await expect.poll(async () => (await agents.launches()).length).toBe(1);
  const launch = (await agents.launches())[0]!;
  await server.restart();
  await pending;
  expect(processExists(launch.pid)).toBe(false);
});

test("Codex catalog discovery uses a separate metadata server without creating a session", async () => {
  const { project } = await addProject(server, "codex catalog");
  const api = await server.rpc();
  const catalog = await api.models.catalog({
    scope: { kind: "codex", profileId: null },
    context: { projectId: project.id },
  });
  expect(catalog.status).toBe("ready");
  expect(catalog.models).toContainEqual({
    provider: "stub",
    id: "stub-model",
    name: "Stub Model",
    reasoningLevels: ["low", "medium", "high"],
  });
  const launches = await agents.launches();
  expect(launches).toHaveLength(1);
  expect(launches[0]?.argv).toEqual(["app-server"]);
  expect(launches[0]?.cwd).toBe(project.path);
  expect(await sessionsOf(api)).toEqual([]);
});

test("Codex discovery names the implicit OpenAI provider when native config omits it", async () => {
  vi.stubEnv("FAKE_CODEX_DEFAULT_PROVIDER", "1");
  const { project } = await addProject(server, "codex default provider");
  const api = await server.rpc();
  const catalog = await api.models.catalog({
    scope: { kind: "codex", profileId: null },
    context: { projectId: project.id },
  });
  expect(catalog.status).toBe("ready");
  expect(catalog.models[0]?.provider).toBe("openai");
});

test("Codex discovery remains isolated by profile", async () => {
  const { project } = await addProject(server, "codex profiles");
  vi.stubEnv("CODEX_PROFILE_ONE", "codex-one-secret");
  vi.stubEnv("CODEX_PROFILE_TWO", "codex-two-secret");
  vi.stubEnv("FAKE_AGENT_LOG_ENV", "DISCOVERY_ACCOUNT");
  await mkdir(server.configDir, { recursive: true });
  await writeFile(
    join(server.configDir, "settings.json"),
    JSON.stringify({
      profiles: {
        one: {
          name: "One",
          agent: "codex",
          env: [{ targetName: "DISCOVERY_ACCOUNT", fromEnv: "CODEX_PROFILE_ONE" }],
        },
        two: {
          name: "Two",
          agent: "codex",
          env: [{ targetName: "DISCOVERY_ACCOUNT", fromEnv: "CODEX_PROFILE_TWO" }],
        },
      },
    }),
  );
  const api = await server.rpc();
  await within(
    (async () => {
      for await (const state of await api.config.watch()) if (state.profiles.length === 2) return;
      throw new Error("config watch ended");
    })(),
    "Codex profiles",
  );
  const input = (profileId: string) => ({
    scope: codexScope(profileId),
    context: { projectId: project.id },
  });
  const catalogs = await Promise.all([
    api.models.catalog(input("one")),
    api.models.catalog(input("two")),
  ]);
  expect(catalogs.map((catalog) => catalog.status)).toEqual(["ready", "ready"]);
  expect(JSON.stringify(catalogs)).not.toContain("-secret");
  expect(
    (await agents.launches())
      .map((launch) => launch.envSentinels["DISCOVERY_ACCOUNT"])
      .toSorted((a, b) => (a ?? "").localeCompare(b ?? "")),
  ).toEqual(["codex-one-secret", "codex-two-secret"]);
});

test("a Claude metadata read and removed-profile or missing-context reads never spawn a process", async () => {
  const api = await server.rpc();
  const claude = await api.models.catalog({
    scope: { kind: "claude", profileId: null },
    context: {},
  });
  expect(claude.status).toBe("ready");
  expect(claude.models).toEqual([
    {
      provider: null,
      id: "default",
      name: "Default (recommended)",
      reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
    },
    { provider: null, id: "sonnet", name: "Sonnet", reasoningLevels: ["low", "high"] },
  ]);
  expect(
    (await api.models.catalog({ scope: { kind: "pi", profileId: "gone" }, context: {} })).status,
  ).toBe("error");
  expect((await api.models.catalog({ scope, context: { taskId: "gone" } })).status).toBe("error");
  expect(await agents.launches()).toEqual([]);
});
