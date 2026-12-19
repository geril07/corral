import { defaultClientConfig, type ConfigState, type LaunchProfile } from "@corral/protocol/config";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { useFakeAgents } from "../../test/fake-agents.ts";
import {
  DEFAULT_MODELS,
  FakeClaudeQuery,
  FakeClaudeSdk,
} from "../../test/fake-agents/fake-claude-sdk.ts";
import type { ConfigWatcher } from "../config/config-watcher.ts";
import type { ProjectStore } from "../projects/project-store.ts";
import type { TaskStore } from "../tasks/task-store.ts";
import { ModelCatalogService } from "./model-catalog.ts";

useFakeAgents();

let dataDir: string;
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "corral-model-catalog-"));
  // `useFakeAgents` points HOME at a fresh path without creating it; default catalog cwd is homedir().
  if (process.env["HOME"]) await mkdir(process.env["HOME"], { recursive: true });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dataDir, { recursive: true, force: true });
});

function makeConfig(state: ConfigState): ConfigWatcher {
  return {
    state: () => state,
    editorCommand: () => "",
    resolveInstance: (id) => {
      const profile = state.profiles.find((entry) => entry.id === id);
      if (!profile) return undefined;
      return {
        ...profile,
        enabled: profile.enabled ?? true,
        command: state.config.agents[profile.agent].command.value,
        args: [],
        env: { ...process.env },
        sensitiveValues: [],
      };
    },
    watch: async function* () {},
    update: async () => state,
    refresh: () => undefined,
    close: () => undefined,
  };
}

const emptyStores = { get: () => undefined };

function makeState(options: {
  profiles?: LaunchProfile[];
  enabled?: Partial<Record<"claude" | "codex" | "pi" | "opencode" | "antigravity", boolean>>;
  found?: Partial<Record<"claude" | "codex" | "pi" | "opencode" | "antigravity", boolean>>;
}): ConfigState {
  const config = defaultClientConfig("");
  for (const kind of ["claude", "codex", "pi", "opencode", "antigravity"] as const) {
    const enabled = options.enabled?.[kind];
    if (enabled !== undefined) {
      config.agents[kind].enabled = {
        value: enabled,
        source: "global",
      };
    }
  }
  return {
    path: "",
    exists: false,
    revision: "rev",
    config,
    profiles: options.profiles ?? [],
    agents: (["claude", "codex", "pi", "opencode", "antigravity"] as const).map((kind) => ({
      kind,
      found: options.found?.[kind] ?? true,
      chatDriver: true,
    })),
    problems: [],
  };
}

test("hung probes for one agent kind do not block another kind", async () => {
  const sdk = new FakeClaudeSdk({ models: DEFAULT_MODELS });
  const gate = Promise.withResolvers<typeof DEFAULT_MODELS>();
  const started = Promise.withResolvers<void>();
  let activeClaude = 0;
  const spy = vi.spyOn(FakeClaudeQuery.prototype, "supportedModels").mockImplementation(() => {
    activeClaude += 1;
    if (activeClaude === 2) started.resolve();
    return gate.promise;
  });
  const profiles: LaunchProfile[] = ["a", "b", "c"].map((id) => ({
    id,
    name: id,
    agent: "claude",
    model: null,
    provider: null,
    env: [],
    revision: `rev-${id}`,
  }));
  const service = new ModelCatalogService({
    config: makeConfig(makeState({ profiles })),
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the catalog reads only `get`
    projects: emptyStores as unknown as ProjectStore,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the catalog reads only `get`
    tasks: emptyStores as unknown as TaskStore,
    dataDir,
    claudeSdk: sdk,
    timeoutMs: 5_000,
  });
  try {
    const claudeCalls = profiles.map((p) =>
      service.catalog({ scope: { kind: "claude", profileId: p.id }, context: {} }),
    );
    await started.promise;
    // Two Claude probes occupy Claude's per-kind limit; the third is queued behind them.
    expect(activeClaude).toBe(2);

    const piCatalog = await service.catalog({
      scope: { kind: "pi", profileId: null },
      context: {},
    });
    expect(piCatalog.status).toBe("ready");
    expect(piCatalog.models.map((m) => m.id)).toEqual(["stub-1", "stub-2"]);
    expect(activeClaude).toBe(2);

    gate.resolve(DEFAULT_MODELS);
    const results = await Promise.all(claudeCalls);
    expect(results.map((result) => result.status)).toEqual(["ready", "ready", "ready"]);
    expect(activeClaude).toBe(3);
  } finally {
    gate.resolve([]);
    spy.mockRestore();
    await service.close();
  }
});

test("failed probes back off automatic reads for 30s while manual refresh bypasses backoff", async () => {
  const sdk = new FakeClaudeSdk({ models: DEFAULT_MODELS });
  let now = 1_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const service = new ModelCatalogService({
    config: makeConfig(makeState({})),
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the catalog reads only `get`
    projects: emptyStores as unknown as ProjectStore,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the catalog reads only `get`
    tasks: emptyStores as unknown as TaskStore,
    dataDir,
    claudeSdk: sdk,
  });
  const input = { scope: { kind: "claude" as const, profileId: null }, context: {} };
  try {
    sdk.setModelsFails("not signed in");
    expect((await service.catalog(input)).status).toBe("error");
    expect(sdk.queries).toHaveLength(1);

    sdk.setModelsFails(undefined);
    now += 15_000;
    expect((await service.catalog(input)).status).toBe("error");
    expect(sdk.queries).toHaveLength(1);

    // Explicit refresh bypasses the error backoff immediately.
    expect((await service.catalog({ ...input, refresh: true })).status).toBe("ready");
    expect(sdk.queries).toHaveLength(2);

    // After the backoff window expires, automatic reads retry again.
    now += 6 * 60_000;
    sdk.setModelsFails("offline");
    const stale = await service.catalog(input);
    expect(stale.status).toBe("stale");
    expect(sdk.queries).toHaveLength(3);

    // Also verify a pure error retries automatically once 30s elapse.
    const freshInput = {
      scope: { kind: "claude" as const, profileId: "retry" },
      context: {},
    };
    const retryService = new ModelCatalogService({
      config: makeConfig(
        makeState({
          profiles: [
            {
              id: "retry",
              name: "Retry",
              agent: "claude",
              model: null,
              provider: null,
              env: [],
              revision: "rev-retry",
            },
          ],
        }),
      ),
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the catalog reads only `get`
      projects: emptyStores as unknown as ProjectStore,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the catalog reads only `get`
      tasks: emptyStores as unknown as TaskStore,
      dataDir,
      claudeSdk: sdk,
    });
    try {
      sdk.setModelsFails("offline");
      expect((await retryService.catalog(freshInput)).status).toBe("error");
      expect(sdk.queries).toHaveLength(4);
      sdk.setModelsFails(undefined);
      now += 30_000;
      expect((await retryService.catalog(freshInput)).status).toBe("ready");
      expect(sdk.queries).toHaveLength(5);
    } finally {
      await retryService.close();
    }
  } finally {
    await service.close();
  }
});

test("prewarm probes enabled and found default and profile scopes and shares cache across workspaces", async () => {
  const sdk = new FakeClaudeSdk({ models: DEFAULT_MODELS });
  const projectDir = join(dataDir, "project-a");
  const taskDir = join(dataDir, "task-b");
  await mkdir(projectDir, { recursive: true });
  await mkdir(taskDir, { recursive: true });
  const profiles: LaunchProfile[] = [
    {
      id: "work",
      name: "Work",
      agent: "claude",
      model: null,
      provider: null,
      env: [],
      revision: "rev-work",
    },
    {
      id: "disabled-profile",
      name: "Disabled",
      agent: "claude",
      enabled: false,
      model: null,
      provider: null,
      env: [],
      revision: "rev-disabled",
    },
    {
      id: "missing-agent-profile",
      name: "Missing",
      agent: "pi",
      model: null,
      provider: null,
      env: [],
      revision: "rev-missing",
    },
  ];
  const service = new ModelCatalogService({
    config: makeConfig(
      makeState({
        profiles,
        enabled: {
          claude: true,
          codex: false,
          pi: true,
          opencode: false,
          antigravity: false,
        },
        found: {
          claude: true,
          codex: true,
          pi: false,
          opencode: true,
          antigravity: true,
        },
      }),
    ),
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the catalog reads only `get`
    projects: {
      get: (id: string) => (id === "proj-1" ? { id: "proj-1", path: projectDir } : undefined),
    } as unknown as ProjectStore,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the catalog reads only `get`
    tasks: {
      get: (id: string) =>
        id === "task-1" ? { id: "task-1", projectId: "proj-1", workspacePath: taskDir } : undefined,
    } as unknown as TaskStore,
    dataDir,
    claudeSdk: sdk,
  });
  try {
    await service.prewarm();
    // Default Claude + enabled "work" profile; disabled and not-found scopes are skipped.
    expect(sdk.queries).toHaveLength(2);

    const projectCached = await service.catalog({
      scope: { kind: "claude", profileId: null },
      context: { projectId: "proj-1" },
    });
    expect(projectCached.status).toBe("ready");

    const taskCached = await service.catalog({
      scope: { kind: "claude", profileId: "work" },
      context: { taskId: "task-1" },
    });
    expect(taskCached.status).toBe("ready");

    // Neither project nor task workspace triggers another probe.
    expect(sdk.queries).toHaveLength(2);
  } finally {
    await service.close();
  }
});
