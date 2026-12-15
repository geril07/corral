import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { TestProject } from "vite-plus/test/node";
// The one place web code reaches into the server: browser tests run against the real thing.
import { SERVER_TARGET_KEY } from "./server-url-key.ts";
import { startServer, type RunningServer } from "../../server/src/transport/server.ts";
import { DEFAULT_MODELS, FakeClaudeSdk } from "../../server/test/fake-agents/fake-claude-sdk.ts";
import { createTestRun, sweepStaleRuns, TEST_RUN_DIR_ENV } from "../../../test/temp-root.ts";
import { useFakeIssueClis } from "./issue-clis.ts";
import { useFakeAgents } from "./server-agents.ts";

/** Vitest global setup: one real server per run; tests clear its terminals between them. */
export default async function setup(project: TestProject) {
  // Terminals created without a command run $SHELL; a plain sh keeps prompts predictable.
  process.env.SHELL = "/bin/sh";
  sweepStaleRuns();
  const run = createTestRun("web");
  process.env[TEST_RUN_DIR_ENV] = run.dir;
  let server: RunningServer | undefined;
  try {
    const configDir = join(run.dir, "config");
    mkdirSync(configDir);
    // The server reads $CORRAL_CONFIG_DIR; never the developer's own ~/.config/corral.
    process.env["CORRAL_CONFIG_DIR"] = configDir;
    process.env["CORRAL_TEST_DATA_DIR"] = join(run.dir, "data");
    useFakeAgents();
    useFakeIssueClis();
    server = await startServer({
      host: "127.0.0.1",
      port: 0,
      dataDir: join(run.dir, "data"),
      // The app under test renders on Vitest's origin; attachment fetches are cross-origin there.
      attachmentCors: true,
      // Claude metadata discovery uses the SDK seam; the fake keeps browser tests off a real install.
      claudeSdk: new FakeClaudeSdk({ models: DEFAULT_MODELS }),
    });
    const running = server;
    // The provided-context interface can only be augmented through the vitest package, which
    // apps/web does not depend on directly, so its keys are typed `never` here.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above
    const key = SERVER_TARGET_KEY as never;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above
    project.provide(key, { url: running.url, accessToken: running.accessToken } as never);
    return async () => {
      try {
        await running.close();
      } finally {
        run.remove();
      }
    };
  } catch (error) {
    await server?.close().catch(() => undefined);
    run.remove();
    throw error;
  }
}
