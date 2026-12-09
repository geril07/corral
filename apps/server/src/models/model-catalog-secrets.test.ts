import { defaultClientConfig, type ConfigState, type LaunchProfile } from "@corral/protocol/config";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { MissingSecretRefError } from "../agents/launch-env.ts";
import type { ConfigWatcher } from "../config/config-watcher.ts";
import type { ProjectStore } from "../projects/project-store.ts";
import type { TaskStore } from "../tasks/task-store.ts";
import { ModelCatalogService } from "./model-catalog.ts";

let dataDir: string;
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "corral-catalog-secrets-"));
});
afterEach(() => rm(dataDir, { recursive: true, force: true }));

const profile: LaunchProfile = {
  id: "work",
  name: "Work",
  agent: "claude",
  model: null,
  provider: null,
  env: [{ targetName: "ANTHROPIC_AUTH_TOKEN", secretRef: "gone-token" }],
  revision: "rev",
};

function config(
  state: ConfigState,
  resolveInstance: ConfigWatcher["resolveInstance"],
): ConfigWatcher {
  return {
    state: () => state,
    editorCommand: () => "",
    resolveInstance,
    watch: async function* () {},
    update: async () => state,
    refresh: () => undefined,
    close: () => undefined,
  };
}

const state: ConfigState = {
  path: "",
  exists: false,
  revision: "rev",
  config: defaultClientConfig(""),
  profiles: [profile],
  agents: [],
  problems: [],
};

const stores = {
  get: () => undefined,
};

test("a profile whose stored secret is gone answers a safe message, not a secret or a spawn", async () => {
  const service = new ModelCatalogService({
    config: config(state, () => {
      throw new MissingSecretRefError(profile.id, "gone-token");
    }),
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the catalog reads only `get`
    projects: stores as unknown as ProjectStore,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the catalog reads only `get`
    tasks: stores as unknown as TaskStore,
    dataDir,
  });

  const catalog = await service.catalog({
    scope: { kind: "claude", profileId: profile.id },
    context: {},
  });

  expect(catalog).toMatchObject({
    status: "error",
    models: [],
    message: "This profile's stored secret is no longer available. Choose it again.",
  });
  expect(JSON.stringify(catalog)).not.toContain("gone-token");
});
