import type { CorralClient } from "@corral/client/corral-client";
import type { ConnectionState } from "@corral/client/connection-state";
import { Store } from "@corral/client/store";
import type { ModelCatalog, ModelCatalogInput } from "@corral/protocol/models";
import { expect, test, vi } from "vite-plus/test";
import { catalogView } from "./model-catalog-cache.ts";

const input: ModelCatalogInput = {
  scope: { kind: "pi", profileId: null },
  context: {},
};

function makeClient(catalogImpl: (req: ModelCatalogInput) => Promise<ModelCatalog>) {
  const connection: ConnectionState = { status: "connected" };
  const state = new Store<ConnectionState>(connection);
  const client = {
    connection: {
      state,
      api: {
        server: {
          info: vi.fn<() => Promise<{ features: string[] }>>(async () => ({ features: [] })),
        },
        models: { catalog: vi.fn<(req: ModelCatalogInput) => Promise<ModelCatalog>>(catalogImpl) },
      },
    },
  };
  return {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- minimal fake for catalogView
    client: client as unknown as CorralClient,
    connection,
    catalogSpy: client.connection.api.models.catalog,
  };
}

test("cached snapshots preserve rememberedThinking across remount and stale fallback", async () => {
  const rememberedThinking = [{ model: { provider: "stub", id: "stub-1" }, level: "high" }];
  const ready: ModelCatalog = {
    models: [{ provider: "stub", id: "stub-1", name: "Stub 1" }],
    status: "ready",
    fetchedAt: 123,
    message: null,
    rememberedThinking,
  };
  const { client, connection, catalogSpy } = makeClient(async () => ready);

  const first = catalogView(client, connection, "pi:default");
  const closeFirst = first.open(input);
  await vi.waitFor(() => expect(first.getSnapshot().catalog?.status).toBe("ready"));
  expect(first.getSnapshot().catalog?.rememberedThinking).toEqual(rememberedThinking);
  closeFirst();

  // Remount reads the cached snapshot before its live read finishes.
  const gate = Promise.withResolvers<ModelCatalog>();
  catalogSpy.mockImplementationOnce(() => gate.promise);
  const second = catalogView(client, connection, "pi:default");
  const closeSecond = second.open(input);
  expect(second.getSnapshot().catalog?.rememberedThinking).toEqual(rememberedThinking);

  // If the live refresh fails, the stale fallback retains rememberedThinking.
  gate.reject(new Error("offline"));
  await vi.waitFor(() => expect(second.getSnapshot().catalog?.status).toBe("stale"));
  expect(second.getSnapshot().catalog?.rememberedThinking).toEqual(rememberedThinking);
  closeSecond();
});

test("cached snapshots omit rememberedThinking when the server omitted it", async () => {
  const ready: ModelCatalog = {
    models: [{ provider: "stub", id: "stub-1", name: "Stub 1" }],
    status: "ready",
    fetchedAt: 123,
    message: null,
  };
  const { client, connection } = makeClient(async () => ready);

  const view = catalogView(client, connection, "pi:plain");
  const close = view.open(input);
  await vi.waitFor(() => expect(view.getSnapshot().catalog?.status).toBe("ready"));
  expect("rememberedThinking" in view.getSnapshot().catalog!).toBe(false);
  close();
});
