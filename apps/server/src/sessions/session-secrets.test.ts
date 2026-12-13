/* oxlint-disable typescript/no-unsafe-type-assertion -- these doubles implement only the members each launch path calls */
import { defaultClientConfig, type ConfigState, type LaunchProfile } from "@corral/protocol/config";
import type { CreateTerminalInput } from "@corral/protocol/rpc";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { MissingSecretRefError } from "../agents/launch-env.ts";
import type { ChatService } from "../chat/chat-service.ts";
import type { ConfigWatcher, ResolvedInstance } from "../config/config-watcher.ts";
import type { SecretReader } from "../secrets/secret-store.ts";
import type { TaskStore } from "../tasks/task-store.ts";
import type { TerminalRegistry } from "../terminals/terminal-registry.ts";
import { LaunchSpawnError } from "./errors.ts";
import type { PrivateLaunchSpec } from "./private-launch.ts";
import { SessionService } from "./session-service.ts";
import type { SessionStore, StoredSession } from "./session-store.ts";

const SIZE = { cols: 80, rows: 24 };
const SECRET = "sk-session-secret-5e21";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "corral-session-secret-"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

function secrets(values: Record<string, string>): SecretReader {
  return {
    get: (name) => values[name],
    sha256: () => undefined,
  };
}

function launchState(profiles: LaunchProfile[]): ConfigState {
  return {
    path: "",
    exists: false,
    revision: "rev",
    config: defaultClientConfig(""),
    profiles,
    agents: [],
    problems: [],
  };
}

const profile: LaunchProfile = {
  id: "work",
  name: "Work",
  agent: "pi",
  model: null,
  provider: null,
  env: [{ targetName: "TOKEN", secretRef: "token" }],
  revision: "rev",
};

const instance: ResolvedInstance = {
  id: "work",
  agent: "pi",
  args: [],
  enabled: true,
  command: process.execPath,
  env: {},
  sensitiveValues: [],
};

class FakeSessionStore {
  readonly sessions = new Map<string, StoredSession>();
  readonly specs = new Map<string, PrivateLaunchSpec>();

  get(id: string): StoredSession | undefined {
    return this.sessions.get(id);
  }
  agentSessionForTask(taskId: string): StoredSession | undefined {
    return [...this.sessions.values()].find((s) => s.taskId === taskId && s.kind !== "shell");
  }
  list(): StoredSession[] {
    return [...this.sessions.values()];
  }
  insert(session: StoredSession, spec?: PrivateLaunchSpec | null): void {
    this.sessions.set(session.id, session);
    if (spec != null) this.specs.set(session.id, spec);
  }
  delete(id: string): void {
    this.sessions.delete(id);
    this.specs.delete(id);
  }
  setState(id: string, state: StoredSession["state"]): void {
    const session = this.sessions.get(id);
    if (session !== undefined) this.sessions.set(id, { ...session, state });
  }
  setLabel(id: string, label: string | null): void {
    const session = this.sessions.get(id);
    if (session !== undefined) this.sessions.set(id, { ...session, label });
  }
  setAgentSessionId(id: string, agentSessionId: string | null): void {
    const session = this.sessions.get(id);
    if (session !== undefined) this.sessions.set(id, { ...session, agentSessionId });
  }
  privateLaunch(id: string): PrivateLaunchSpec | undefined {
    return this.specs.get(id);
  }
  agentSessionIds(): Set<string> {
    return new Set();
  }
}

function taskStore(): TaskStore {
  const task = {
    id: "t",
    workspacePath: dir,
    state: "active",
    primarySessionId: null,
    prompt: null,
  };
  return { get: (id: string) => (id === "t" ? task : undefined) } as unknown as TaskStore;
}

function terminalRegistry(options: { fail?: Error } = {}) {
  const created: CreateTerminalInput[] = [];
  const terminals = {
    create: (input: CreateTerminalInput) => {
      if (options.fail !== undefined) throw options.fail;
      created.push(input);
      return { id: "term" };
    },
    get: () => undefined,
    close: async () => undefined,
    list: () => [],
  };
  return { terminals: terminals as unknown as TerminalRegistry, created };
}

function service(options: {
  profiles?: LaunchProfile[];
  instances?: Record<string, ResolvedInstance>;
  store?: FakeSessionStore;
  secrets?: SecretReader;
  failSpawn?: Error;
}) {
  const store = options.store ?? new FakeSessionStore();
  const instances = options.instances ?? {};
  const resolveInstance = vi.fn<(id: string) => ResolvedInstance | undefined>(
    (id) => instances[id],
  );
  const config: Pick<ConfigWatcher, "state" | "resolveInstance"> = {
    state: () => launchState(options.profiles ?? [profile]),
    resolveInstance,
  };
  const { terminals, created } = terminalRegistry();
  const launched: { env: Record<string, string>; sessionId: string }[] = [];
  const chat = {
    subagentHost: () => undefined,
    hasDriver: () => true,
    cancelInitialSelection: () => undefined,
    capabilities: () => [],
    rememberedChoice: () => undefined,
    claimStagedAttachments: () => undefined,
    initializeSelection: () => undefined,
    runs: {
      active: () => undefined,
      ensureInitialRun: () => ({ id: "run" }),
      updateAgentSessionId: () => undefined,
    },
    launch: async (facts: { env: Record<string, string>; sessionId: string }) => {
      if (options.failSpawn !== undefined) throw options.failSpawn;
      launched.push({ env: facts.env, sessionId: facts.sessionId });
    },
  } as unknown as ChatService;
  const sessions = new SessionService({
    store: store as unknown as SessionStore,
    tasks: taskStore(),
    terminals,
    chat,
    openCodeServers: { release: async () => undefined } as never,
    config,
    secrets: options.secrets ?? secrets({}),
    home: "/home/tester",
    taskEvents: {
      primarySessionRemoved: () => undefined,
      taskForked: () => undefined,
      taskActivated: () => undefined,
    },
  });
  return { sessions, store, created, launched, resolveInstance };
}

test("a new launch resolves a saved secretRef into the child environment", async () => {
  const { sessions, launched } = service({
    instances: { work: instance },
    secrets: secrets({ token: SECRET }),
  });

  const session = await sessions.start("t", "pi", SIZE, { profileId: "work" });

  expect(launched).toHaveLength(1);
  expect(launched[0]?.env?.["TOKEN"]).toBe(SECRET);
  expect(launched[0]?.env?.["CORRAL_SESSION_ID"]).toBe(session.id);
});

test("a restart resolves the stored snapshot's secretRef after its profile was deleted", async () => {
  const store = new FakeSessionStore();
  store.sessions.set("s", {
    id: "s",
    taskId: "t",
    launchCwd: dir,
    kind: "pi",
    acpAgentId: null,
    agentSessionId: null,
    state: "stopped",
    label: null,
    createdAt: 1,
    launch: {
      kind: "pi",
      profile: { id: "gone", name: "Gone", revision: "rev" },
      model: null,
      provider: null,
      env: [{ targetName: "TOKEN", secretRef: "token" }],
    },
  });
  store.specs.set("s", { instanceId: "gone", command: process.execPath, args: [] });
  const { sessions, launched, resolveInstance } = service({
    profiles: [],
    store,
    secrets: secrets({ token: SECRET }),
  });

  const session = await sessions.restart("s", SIZE);

  expect(session.state).toBe("running");
  expect(launched).toHaveLength(1);
  expect(launched[0]?.env?.["TOKEN"]).toBe(SECRET);
  expect(resolveInstance).not.toHaveBeenCalled();
});

test("a missing stored secret refuses the launch with no ambient fallback", async () => {
  vi.stubEnv("TOKEN", "ambient");
  const { sessions, launched, store } = service({
    instances: { work: instance },
    secrets: secrets({}),
  });

  await expect(sessions.start("t", "pi", SIZE, { profileId: "work" })).rejects.toBeInstanceOf(
    MissingSecretRefError,
  );

  expect(launched).toHaveLength(0);
  expect(store.sessions.size).toBe(0);
});

test("a spawn error never shows a resolved secret value", async () => {
  const { sessions } = service({
    instances: { work: instance },
    secrets: secrets({ token: SECRET }),
    failSpawn: new Error(`spawn failed while holding ${SECRET}`),
  });

  const error = await sessions.start("t", "pi", SIZE, { profileId: "work" }).catch((e) => e);

  expect(error).toBeInstanceOf(LaunchSpawnError);
  expect((error as LaunchSpawnError).summary).toContain("[redacted]");
  expect((error as LaunchSpawnError).summary).not.toContain(SECRET);
});
