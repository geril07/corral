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

test("revalidate refreshes rememberedThinking without dropping the mounted catalog snapshot", async () => {
  let rememberedThinking: NonNullable<ModelCatalog["rememberedThinking"]> = [
    { model: { provider: "stub", id: "stub-1" }, level: "medium" },
  ];
  const catalog = (): ModelCatalog => ({
    models: [{ provider: "stub", id: "stub-1", name: "Stub 1" }],
    status: "ready",
    fetchedAt: 123,
    message: null,
    rememberedThinking,
  });
  const { client, connection, catalogSpy } = makeClient(async () => catalog());
  const view = catalogView(client, connection, "pi:revalidate");
  const close = view.open(input);
  await vi.waitFor(() => expect(view.getSnapshot().catalog?.status).toBe("ready"));
  expect(view.getSnapshot().catalog?.rememberedThinking).toEqual(rememberedThinking);

  const gate = Promise.withResolvers<ModelCatalog>();
  catalogSpy.mockImplementationOnce(() => gate.promise);
  rememberedThinking = [{ model: { provider: "stub", id: "stub-1" }, level: "high" }];
  const previous = view.getSnapshot().catalog;
  view.revalidate(input);
  // The mounted view keeps the model list while the live read is pending.
  expect(view.getSnapshot().catalog).toBe(previous);
  expect(view.getSnapshot().checking).toBe(false);
  await vi.waitFor(() => expect(catalogSpy).toHaveBeenCalledTimes(2));
  expect(view.getSnapshot().catalog).toBe(previous);

  gate.resolve(catalog());
  await vi.waitFor(() =>
    expect(view.getSnapshot().catalog?.rememberedThinking).toEqual(rememberedThinking),
  );
  expect(view.getSnapshot().catalog?.models).toEqual(previous?.models);
  close();
});

test("revalidate requested during a pending read runs once more after it settles", async () => {
  let rememberedThinking: NonNullable<ModelCatalog["rememberedThinking"]> = [
    { model: { provider: "stub", id: "stub-1" }, level: "low" },
  ];
  const catalog = (): ModelCatalog => ({
    models: [{ provider: "stub", id: "stub-1", name: "Stub 1" }],
    status: "ready",
    fetchedAt: 123,
    message: null,
    rememberedThinking,
  });
  const first = Promise.withResolvers<ModelCatalog>();
  const second = Promise.withResolvers<ModelCatalog>();
  const { client, connection, catalogSpy } = makeClient(() => first.promise);
  const view = catalogView(client, connection, "pi:recheck");
  const close = view.open(input);
  await vi.waitFor(() => expect(catalogSpy).toHaveBeenCalledTimes(1));

  catalogSpy.mockImplementationOnce(() => second.promise);
  view.revalidate(input);
  // The in-flight read owns the request; the revalidation waits for it instead of racing.
  expect(catalogSpy).toHaveBeenCalledTimes(1);
  first.resolve(catalog());
  await vi.waitFor(() => expect(catalogSpy).toHaveBeenCalledTimes(2));

  rememberedThinking = [{ model: { provider: "stub", id: "stub-1" }, level: "high" }];
  second.resolve(catalog());
  await vi.waitFor(() =>
    expect(view.getSnapshot().catalog?.rememberedThinking).toEqual(rememberedThinking),
  );
  close();
});
