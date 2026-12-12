import { ConfigState } from "@corral/protocol/config";
import {
  accessTokenProtocols,
  PROTOCOL_MISMATCH_CLOSE_CODE,
  PROTOCOL_VERSION,
  ProtocolMismatchReason,
  protocolUrl,
} from "@corral/protocol/handshake";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { WebSocket as WsWebSocket } from "ws";
import { useFakeAgents } from "../../test/fake-agents.ts";
import { addTask } from "../../test/project-fixture.ts";
import { useServer, within } from "../../test/server-fixture.ts";
import { launchesOf, sessionsOf } from "../../test/session-helpers.ts";

const server = useServer();
const agents = useFakeAgents();
const SIZE = { cols: 80, rows: 24 };
const configFile = () => join(server.configDir, "settings.json");
const SENTINEL_TOKEN = "sk-profile-secret-sentinel-2f6d";
// Native frontend startup and the shared fixture deadline must fit the test's own budget.
vi.setConfig({ testTimeout: 20_000 });

afterEach(() => vi.restoreAllMocks());

async function writeConfig(
  value: unknown,
  until: (state: ConfigState) => boolean,
): Promise<ConfigState> {
  await mkdir(server.configDir, { recursive: true });
  await writeFile(configFile(), JSON.stringify(value));
  const api = await server.rpc();
  const updates = await api.config.watch();
  try {
    return await within(
      (async () => {
        for await (const raw of updates) {
          const state = ConfigState.parse(raw);
          if (until(state)) return state;
        }
        throw new Error("config.watch ended before the expected state");
      })(),
      "the config change",
    );
  } finally {
    await updates.return?.();
  }
}

function claudeProfile(model = "claude-sonnet-4-5", source = "LAUNCH_ANTHROPIC_TOKEN") {
  return {
    profiles: {
      "claude-gateway": {
        name: "Claude gateway",
        agent: "claude",
        model,
        env: [{ targetName: "ANTHROPIC_AUTH_TOKEN", fromEnv: source }],
      },
    },
  };
}

function databaseContents(): string {
  const db = new DatabaseSync(join(server.dataDir, "corral.db"));
  try {
    return JSON.stringify(db.prepare("SELECT * FROM sessions").all());
  } finally {
    db.close();
  }
}

test("a Claude profile puts its model and referenced token into the launch, and nowhere public", async () => {
  vi.stubEnv("FAKE_AGENT_LOG_ENV", "ANTHROPIC_AUTH_TOKEN");
  vi.stubEnv("LAUNCH_ANTHROPIC_TOKEN", SENTINEL_TOKEN);
  const consoleCalls: unknown[][] = [];
  vi.spyOn(console, "log").mockImplementation((...args) => consoleCalls.push(args));
  vi.spyOn(console, "warn").mockImplementation((...args) => consoleCalls.push(args));
  vi.spyOn(console, "error").mockImplementation((...args) => consoleCalls.push(args));
  const state = await writeConfig(claudeProfile(), (config) => config.profiles.length === 1);
  expect(state.profiles[0]).toMatchObject({
    id: "claude-gateway",
    env: [{ targetName: "ANTHROPIC_AUTH_TOKEN", fromEnv: "LAUNCH_ANTHROPIC_TOKEN" }],
  });
  expect(JSON.stringify(state)).not.toContain(SENTINEL_TOKEN);

  const { api, task } = await addTask(server, "Gateway");
  const session = await api.sessions.start({
    taskId: task.id,
    kind: "claude",
    size: SIZE,
    profileId: "claude-gateway",
  });
  const [launch] = await launchesOf(agents, "claude", 1);

  // The Claude Agent SDK spawns the CLI, so its argv is the SDK's; the profile's model reaches
  // it through the session, and the referenced token through the launch environment.
  expect(session.terminalId).toBeNull();
  expect(launch!.envSentinels).toEqual({ ANTHROPIC_AUTH_TOKEN: SENTINEL_TOKEN });
  expect(session.launch).toMatchObject({
    kind: "claude",
    profile: {
      id: "claude-gateway",
      name: "Claude gateway",
      revision: expect.stringMatching(/^[0-9a-f]{12}$/),
    },
    model: "claude-sonnet-4-5",
    provider: null,
    env: [{ targetName: "ANTHROPIC_AUTH_TOKEN", fromEnv: "LAUNCH_ANTHROPIC_TOKEN" }],
  });
  expect(session.launchError).toBeNull();
  expect(JSON.stringify(session)).not.toContain(SENTINEL_TOKEN);

  expect(launch!.argv.join("\n")).not.toContain(SENTINEL_TOKEN);
  expect(databaseContents()).not.toContain(SENTINEL_TOKEN);
  expect(await readFile(join(server.dataDir, "corral.db"), "utf8").catch(() => "")).not.toContain(
    SENTINEL_TOKEN,
  );
  expect(JSON.stringify(consoleCalls)).not.toContain(SENTINEL_TOKEN);
});

test("a pi profile passes provider and model together, and a restart keeps them", async () => {
  await writeConfig(
    {
      profiles: {
        "pi-work": {
          name: "pi work",
          agent: "pi",
          model: "anthropic/claude-sonnet-4:high",
          provider: "anthropic",
        },
      },
    },
    (config) => config.profiles.length === 1,
  );
  const { api, task } = await addTask(server, "pi choice");
  const session = await api.sessions.start({
    taskId: task.id,
    kind: "pi",
    size: SIZE,
    profileId: "pi-work",
  });
  const first = (await launchesOf(agents, "pi", 1))[0]!;
  expect(first.argv).toEqual([
    "--mode",
    "rpc",
    "--provider",
    "anthropic",
    "--model",
    "anthropic/claude-sonnet-4:high",
    "--session-id",
    session.agentSessionId,
  ]);

  await api.sessions.stop({ id: session.id });
  await api.sessions.restart({ id: session.id, size: SIZE });
  expect((await sessionsOf(api))[0]).toMatchObject({ id: session.id, state: "running" });
  // A resume names the conversation, not the launch flags: the conversation keeps the model.
  expect((await launchesOf(agents, "pi", 2))[1]!.argv).toEqual([
    "--mode",
    "rpc",
    "--session-id",
    session.agentSessionId,
  ]);
});

test("an OpenCode profile is env-only, and its chat runs against the run's server", async () => {
  vi.stubEnv("FAKE_AGENT_LOG_ENV", "OPENCODE_TEST_TOKEN");
  vi.stubEnv("LAUNCH_OPENCODE_TOKEN", SENTINEL_TOKEN);
  await writeConfig(
    {
      profiles: {
        oc: {
          name: "OpenCode",
          agent: "opencode",
          env: [{ targetName: "OPENCODE_TEST_TOKEN", fromEnv: "LAUNCH_OPENCODE_TOKEN" }],
        },
      },
    },
    (config) => config.profiles.length === 1,
  );
  const { api, project, task } = await addTask(server, "OpenCode choice");
  const second = await api.tasks.create({
    projectId: project.id,
    title: "OpenCode model check",
    workspace: { type: "main-worktree" },
  });
  const session = await api.sessions.start({
    taskId: task.id,
    kind: "opencode",
    size: SIZE,
    profileId: "oc",
  });
  // The run's one OpenCode server is the only process Corral launches for a chat session.
  await expect
    .poll(
      async () => (await agents.launches()).filter((entry) => entry.agent === "opencode").length,
    )
    .toBe(1);
  const launch = (await agents.launches()).find((entry) => entry.agent === "opencode")!;
  expect(launch.argv[0]).toBe("serve");
  expect(launch.envSentinels).toEqual({ OPENCODE_TEST_TOKEN: SENTINEL_TOKEN });
  expect(session.terminalId).toBeNull();

  await expect(
    api.sessions.start({
      taskId: second.id,
      kind: "opencode",
      size: SIZE,
      profileId: "oc",
      model: "gpt-5",
    }),
  ).rejects.toMatchObject({ code: "LAUNCH_MODEL_UNSUPPORTED", data: { kind: "opencode" } });
  expect((await agents.launches()).filter((entry) => entry.agent === "opencode")).toHaveLength(1);
});

test("a model can be chosen without a profile; a shell or opencode refuses it", async () => {
  const { api, project, task } = await addTask(server, "Model only");
  const second = await api.tasks.create({
    projectId: project.id,
    title: "Model validation",
    workspace: { type: "main-worktree" },
  });
  const session = await api.sessions.start({
    taskId: task.id,
    kind: "claude",
    size: SIZE,
    model: "claude-opus-4-1",
  });
  await launchesOf(agents, "claude", 1);
  // The Claude SDK applies the model to the conversation; the snapshot is what Corral promises.
  expect(session.launch).toMatchObject({
    kind: "claude",
    profile: null,
    model: "claude-opus-4-1",
    provider: null,
    env: [],
  });

  await expect(
    api.sessions.start({ taskId: second.id, kind: "shell", size: SIZE, model: "any" }),
  ).rejects.toMatchObject({ code: "LAUNCH_MODEL_UNSUPPORTED", data: { kind: "shell" } });
  await expect(
    api.sessions.start({ taskId: second.id, kind: "claude", size: SIZE, model: "bad model" }),
  ).rejects.toMatchObject({ code: "LAUNCH_MODEL_INVALID", data: { kind: "claude" } });
  expect(await agents.launches()).toHaveLength(1);
});

test("a session with no profile or model keeps the unchanged default launch", async () => {
  const { api, task } = await addTask(server, "Default");
  const session = await api.sessions.start({ taskId: task.id, kind: "claude", size: SIZE });

  await launchesOf(agents, "claude", 1);
  expect(session.launch).toBeNull();
  expect(session.launchError).toBeNull();
});

test("an invalid whole profile is not selectable, a model/provider mismatch is refused", async () => {
  await writeConfig(
    {
      profiles: {
        broken: {
          name: "Broken",
          agent: "claude",
          model: "not a model",
          env: [{ targetName: "TOKEN", fromEnv: "SERVER" }],
        },
        ok: { name: "OK", agent: "pi" },
      },
    },
    (config) => config.profiles.some((profile) => profile.id === "ok"),
  );
  const { api, task } = await addTask(server, "Invalid profile");

  await expect(
    api.sessions.start({ taskId: task.id, kind: "claude", size: SIZE, profileId: "broken" }),
  ).rejects.toMatchObject({ code: "LAUNCH_PROFILE_UNKNOWN", data: { id: "broken" } });
  await expect(
    api.sessions.start({ taskId: task.id, kind: "claude", size: SIZE, profileId: "ok" }),
  ).rejects.toMatchObject({
    code: "LAUNCH_PROFILE_KIND_MISMATCH",
    data: { id: "ok", kind: "claude" },
  });
  expect(await agents.launches()).toEqual([]);
});

test("a missing environment reference fails visibly and spawns nothing", async () => {
  await writeConfig(claudeProfile("claude-sonnet-4-5", "LAUNCH_ABSENT_TOKEN"), (config) =>
    config.profiles.some((profile) => profile.id === "claude-gateway"),
  );
  const { api, task } = await addTask(server, "Missing token");

  await expect(
    api.sessions.start({
      taskId: task.id,
      kind: "claude",
      size: SIZE,
      profileId: "claude-gateway",
    }),
  ).rejects.toMatchObject({
    code: "LAUNCH_ENV_MISSING",
    data: { profileId: "claude-gateway", name: "LAUNCH_ABSENT_TOKEN" },
  });
  expect(await agents.launches()).toEqual([]);
  expect(await sessionsOf(api)).toEqual([]);
});

test("a restore that loses a reference becomes stopped with a visible, valueless reason", async () => {
  const variable = "LAUNCH_RESTORE_TOKEN";
  const previous = process.env[variable];
  process.env[variable] = SENTINEL_TOKEN;
  try {
    await writeConfig(claudeProfile("claude-sonnet-4-5", variable), (config) =>
      config.profiles.some((profile) => profile.id === "claude-gateway"),
    );
    const { api, task } = await addTask(server, "Lost ref");
    const session = await api.sessions.start({
      taskId: task.id,
      kind: "claude",
      size: SIZE,
      profileId: "claude-gateway",
    });
    await launchesOf(agents, "claude", 1);

    delete process.env[variable];
    await server.restart();

    const restored = (await sessionsOf(await server.rpc()))[0]!;
    expect(restored).toMatchObject({ id: session.id, state: "stopped", terminalId: null });
    expect(restored.launchError).toContain(variable);
    expect(restored.launchError).not.toContain(SENTINEL_TOKEN);
    expect(await launchesOf(agents, "claude", 1)).toHaveLength(1);
  } finally {
    if (previous === undefined) delete process.env[variable];
    else process.env[variable] = previous;
  }
});

test("editing or deleting a profile and restarting keeps the snapshot and re-resolves values", async () => {
  const variable = "LAUNCH_IMMUTABLE_TOKEN";
  const previous = process.env[variable];
  process.env[variable] = "value-one";
  try {
    vi.stubEnv("FAKE_AGENT_LOG_ENV", "ANTHROPIC_AUTH_TOKEN");
    await writeConfig(claudeProfile("claude-sonnet-4-5", variable), (config) =>
      config.profiles.some((profile) => profile.id === "claude-gateway"),
    );
    const { api, task } = await addTask(server, "Immutable");
    const session = await api.sessions.start({
      taskId: task.id,
      kind: "claude",
      size: SIZE,
      profileId: "claude-gateway",
    });
    await launchesOf(agents, "claude", 1);

    // The file now describes another model; the running conversation must not change.
    await writeConfig(claudeProfile("claude-other-model", variable), (config) =>
      config.profiles.some((profile) => profile.model === "claude-other-model"),
    );
    process.env[variable] = "value-two";
    await server.restart();

    const restored = (await sessionsOf(await server.rpc()))[0]!;
    expect(restored.launch).toEqual(session.launch);
    const second = (await launchesOf(agents, "claude", 2))[1]!;
    // The snapshot keeps the model it started with, while the referenced value resolves again.
    expect(second.envSentinels).toEqual({ ANTHROPIC_AUTH_TOKEN: "value-two" });

    // Deleting the profile does not make the session unlaunchable either.
    await rm(configFile());
    await server.restart();
    await launchesOf(agents, "claude", 3);
    expect((await sessionsOf(await server.rpc()))[0]!.launch).toEqual(session.launch);
  } finally {
    if (previous === undefined) delete process.env[variable];
    else process.env[variable] = previous;
  }
});

test("a failed manual restart returns the typed error and leaves a visible reason", async () => {
  const variable = "LAUNCH_MANUAL_TOKEN";
  const previous = process.env[variable];
  process.env[variable] = SENTINEL_TOKEN;
  try {
    await writeConfig(claudeProfile("claude-sonnet-4-5", variable), (config) =>
      config.profiles.some((profile) => profile.id === "claude-gateway"),
    );
    const { api, task } = await addTask(server, "Manual restart");
    const session = await api.sessions.start({
      taskId: task.id,
      kind: "claude",
      size: SIZE,
      profileId: "claude-gateway",
    });
    await launchesOf(agents, "claude", 1);
    await api.sessions.stop({ id: session.id });
    delete process.env[variable];

    await expect(api.sessions.restart({ id: session.id, size: SIZE })).rejects.toMatchObject({
      code: "LAUNCH_ENV_MISSING",
      data: { profileId: "claude-gateway", name: variable },
    });
    const stopped = (await sessionsOf(api))[0]!;
    expect(stopped).toMatchObject({ id: session.id, state: "stopped", terminalId: null });
    expect(stopped.launchError).toContain(variable);
    expect(stopped.launchError).not.toContain(SENTINEL_TOKEN);
    expect(await launchesOf(agents, "claude", 1)).toHaveLength(1);
  } finally {
    if (previous === undefined) delete process.env[variable];
    else process.env[variable] = previous;
  }
});

test("profileId plus a model override keeps the profile identity, provider and environment", async () => {
  vi.stubEnv("FAKE_AGENT_LOG_ENV", "OPENAI_API_KEY");
  vi.stubEnv("LAUNCH_OPENAI_KEY", "test-openai-key");
  const state = await writeConfig(
    {
      profiles: {
        "pi-work": {
          name: "pi work",
          agent: "pi",
          model: "anthropic/claude-sonnet-4",
          provider: "work",
          env: [{ targetName: "OPENAI_API_KEY", fromEnv: "LAUNCH_OPENAI_KEY" }],
        },
      },
    },
    (config) => config.profiles.some((profile) => profile.id === "pi-work"),
  );
  const profile = state.profiles[0]!;
  const { api, task } = await addTask(server, "Override");
  const session = await api.sessions.start({
    taskId: task.id,
    kind: "pi",
    size: SIZE,
    profileId: "pi-work",
    model: "claude-opus-4-1",
  });
  const [launch] = await launchesOf(agents, "pi", 1);

  expect(launch!.argv).toEqual([
    "--mode",
    "rpc",
    "--provider",
    "work",
    "--model",
    "claude-opus-4-1",
    "--session-id",
    session.agentSessionId,
  ]);
  expect(launch!.envSentinels).toEqual({ OPENAI_API_KEY: "test-openai-key" });
  expect(session.launch).toEqual({
    kind: "pi",
    profile: { id: "pi-work", name: "pi work", revision: profile.revision },
    model: "claude-opus-4-1",
    provider: "work",
    env: [{ targetName: "OPENAI_API_KEY", fromEnv: "LAUNCH_OPENAI_KEY" }],
  });
});

test("a reserved target in a saved snapshot is refused at spawn, not trusted", async () => {
  const variable = "LAUNCH_PI_SESSION_DIR";
  process.env[variable] = "/tmp/corral-pi-sessions";
  try {
    await writeConfig(
      {
        profiles: {
          claude: { name: "Claude", agent: "claude", model: "claude-sonnet-4-5" },
        },
      },
      (config) => config.profiles.some((profile) => profile.id === "claude"),
    );
    const { api, task } = await addTask(server, "Reserved snapshot");
    const session = await api.sessions.start({
      taskId: task.id,
      kind: "claude",
      size: SIZE,
      profileId: "claude",
    });
    await launchesOf(agents, "claude", 1);

    const tampered = {
      ...session.launch!,
      env: [{ targetName: "PI_CODING_AGENT_SESSION_DIR", fromEnv: variable }],
    };
    const db = new DatabaseSync(join(server.dataDir, "corral.db"));
    try {
      db.prepare("UPDATE sessions SET launch_spec = ? WHERE id = ?").run(
        JSON.stringify(tampered),
        session.id,
      );
    } finally {
      db.close();
    }
    await server.restart();

    const restored = (await sessionsOf(await server.rpc()))[0]!;
    expect(restored).toMatchObject({ id: session.id, state: "stopped", terminalId: null });
    expect(restored.launchError).toBe("the saved launch sets a reserved environment variable");
    expect(await launchesOf(agents, "claude", 1)).toHaveLength(1);

    const after = await server.rpc();
    await expect(after.sessions.restart({ id: session.id, size: SIZE })).rejects.toMatchObject({
      code: "LAUNCH_ENV_RESERVED",
      data: { name: "PI_CODING_AGENT_SESSION_DIR" },
    });
    expect((await sessionsOf(after))[0]!.launchError).toBe(
      "the saved launch sets a reserved environment variable",
    );
  } finally {
    delete process.env[variable];
  }
});

test("a profile revision pins the definition the caller saw; a changed profile spawns nothing", async () => {
  vi.stubEnv("FAKE_AGENT_LOG_ENV", "OPENAI_API_KEY");
  vi.stubEnv("LAUNCH_OPENAI_KEY_A", "key-a");
  vi.stubEnv("LAUNCH_OPENAI_KEY_B", "key-b");
  const before = await writeConfig(
    {
      profiles: {
        "pi-work": {
          name: "pi work",
          agent: "pi",
          model: "anthropic/claude-sonnet-4",
          provider: "work-a",
          env: [{ targetName: "OPENAI_API_KEY", fromEnv: "LAUNCH_OPENAI_KEY_A" }],
        },
      },
    },
    (config) => config.profiles.some((profile) => profile.id === "pi-work"),
  );
  const revisionA = before.profiles[0]!.revision;
  const changed = await writeConfig(
    {
      profiles: {
        "pi-work": {
          name: "pi work",
          agent: "pi",
          model: "anthropic/claude-opus-4-1",
          provider: "work-b",
          env: [{ targetName: "OPENAI_API_KEY", fromEnv: "LAUNCH_OPENAI_KEY_B" }],
        },
      },
    },
    (config) => config.profiles.some((profile) => profile.revision !== revisionA),
  );
  const profileB = changed.profiles[0]!;
  const { api, project, task } = await addTask(server, "Pinned revision");
  const second = await api.tasks.create({
    projectId: project.id,
    title: "Pinned revision errors",
    workspace: { type: "main-worktree" },
  });

  await expect(
    api.sessions.start({
      taskId: task.id,
      kind: "pi",
      size: SIZE,
      profileId: "pi-work",
      expectedProfileRevision: revisionA,
    }),
  ).rejects.toMatchObject({
    code: "LAUNCH_PROFILE_CHANGED",
    data: { id: "pi-work" },
  });
  expect(await agents.launches()).toEqual([]);
  expect(await sessionsOf(api)).toEqual([]);

  const session = await api.sessions.start({
    taskId: task.id,
    kind: "pi",
    size: SIZE,
    profileId: "pi-work",
    expectedProfileRevision: profileB.revision,
  });
  const [launch] = await launchesOf(agents, "pi", 1);
  expect(launch!.argv).toEqual([
    "--mode",
    "rpc",
    "--provider",
    "work-b",
    "--model",
    "anthropic/claude-opus-4-1",
    "--session-id",
    session.agentSessionId,
  ]);
  expect(launch!.envSentinels).toEqual({ OPENAI_API_KEY: "key-b" });
  expect(session.launch).toEqual({
    kind: "pi",
    profile: { id: "pi-work", name: "pi work", revision: profileB.revision },
    model: "anthropic/claude-opus-4-1",
    provider: "work-b",
    env: [{ targetName: "OPENAI_API_KEY", fromEnv: "LAUNCH_OPENAI_KEY_B" }],
  });

  await expect(
    api.sessions.start({
      taskId: second.id,
      kind: "pi",
      size: SIZE,
      profileId: "gone",
      expectedProfileRevision: profileB.revision,
    }),
  ).rejects.toMatchObject({ code: "LAUNCH_PROFILE_UNKNOWN", data: { id: "gone" } });
  await expect(
    api.sessions.start({
      taskId: second.id,
      kind: "claude",
      size: SIZE,
      expectedProfileRevision: profileB.revision,
    }),
  ).rejects.toMatchObject({ code: "LAUNCH_PROFILE_REVISION_UNSUPPORTED" });
  expect(await launchesOf(agents, "pi", 1)).toHaveLength(1);
});

test("an old protocol 4 client is refused before any profiled session or spawn", async () => {
  await writeConfig(claudeProfile(), (config) =>
    config.profiles.some((profile) => profile.id === "claude-gateway"),
  );
  const { api, task } = await addTask(server, "Old client");
  void task;

  const old = new WsWebSocket(
    `${server.url}/rpc?protocol=4`,
    accessTokenProtocols(server.accessToken),
  );
  const closed = await within(
    new Promise<{ code: number; reason: string }>((resolve) =>
      old.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") })),
    ),
    "the protocol 4 close",
  );
  expect(closed.code).toBe(PROTOCOL_MISMATCH_CLOSE_CODE);
  expect(ProtocolMismatchReason.parse(JSON.parse(closed.reason))).toEqual({
    serverProtocolVersion: PROTOCOL_VERSION,
  });
  expect(await agents.launches()).toEqual([]);
  expect(await sessionsOf(api)).toEqual([]);

  const current = new WsWebSocket(
    protocolUrl(server.url, "/rpc"),
    accessTokenProtocols(server.accessToken),
  );
  try {
    await within(
      new Promise<void>((resolve, reject) => {
        current.once("open", () => resolve());
        current.once("error", reject);
      }),
      "the current protocol handshake",
    );
  } finally {
    current.close();
  }
});
