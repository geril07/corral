import { expect, test } from "vite-plus/test";
import { useServer } from "../../test/server-fixture.ts";
import { DEFAULT_MODELS, FakeClaudeSdk } from "../../test/fake-agents/fake-claude-sdk.ts";

const sdk = new FakeClaudeSdk({ models: DEFAULT_MODELS });
const server = useServer({ modelCatalogTimeoutMs: 2000, claudeSdk: sdk });
const input = { scope: { kind: "claude" as const, profileId: null }, context: {} };

test("Claude discovery fails without a launch and reuses its last successful list across restart", async () => {
  const api = await server.rpc();
  sdk.setModelsFails("not signed in");
  const failed = await api.models.catalog(input);
  expect(failed.status).toBe("error");
  expect(failed.models).toEqual([]);

  sdk.setModelsFails(undefined);
  const ready = await api.models.catalog({ ...input, refresh: true });
  expect(ready.status).toBe("ready");
  expect(ready.models.map((model) => model.id)).toEqual(["default", "sonnet"]);

  sdk.setModelsFails("offline");
  const stale = await api.models.catalog({ ...input, refresh: true });
  expect(stale.status).toBe("stale");
  expect(stale.models).toEqual(ready.models);

  await server.restart();
  sdk.setModelsFails("offline");
  const resumed = await server.rpc();
  const cached = await resumed.models.catalog({ ...input, refresh: true });
  expect(cached.status).toBe("stale");
  expect(cached.models).toEqual(ready.models);
});
