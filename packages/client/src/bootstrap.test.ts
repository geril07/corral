import type { ServerTarget } from "@corral/protocol/server-target";
import { describe, expect, test } from "vite-plus/test";
import {
  resolveServerTarget,
  SERVER_TARGET_STORAGE_KEY,
  serverTargetFailure,
  type ServerTargetStorage,
} from "./bootstrap.ts";

function memoryStorage(initial?: ServerTarget): ServerTargetStorage & {
  value: ServerTarget | undefined;
} {
  const store = {
    value: initial,
    read: () => store.value,
    write: (target: ServerTarget) => {
      store.value = target;
    },
  };
  return store;
}

const page = { search: "", protocol: "http:", host: "127.0.0.1:5173", hash: "#/" };
const sameServer = { url: "ws://127.0.0.1:5173", accessToken: "stored" };

describe("desktop bridge", () => {
  test("takes the endpoint from the shell and never from the page URL", async () => {
    const target: ServerTarget = { url: "ws://127.0.0.1:4100", accessToken: "from-endpoint" };
    const storage = memoryStorage();

    const resolved = await resolveServerTarget({
      location: { ...page, search: "?server=ws%3A%2F%2Fevil", hash: "#/board" },
      bridge: { server: async () => target, openExternal: async () => undefined },
      storage,
    });

    expect(resolved).toEqual(target);
    expect(storage.value).toBeUndefined();
  });

  test("a bridge without a server fails instead of falling back to an unauthenticated URL", async () => {
    await expect(
      resolveServerTarget({
        location: page,
        bridge: { server: async () => null, openExternal: async () => undefined },
        storage: memoryStorage(sameServer),
      }),
    ).rejects.toThrow("did not provide");
  });
});

describe("browser bootstrap", () => {
  test("takes the access token from the hash route, keeps the route and strips only the access token", async () => {
    const storage = memoryStorage();
    let applied = "";

    const resolved = await resolveServerTarget({
      location: { ...page, hash: "#/tasks/abc?entry=e1&accessToken=from-hash" },
      storage,
      applyHash: (hash) => {
        applied = hash;
      },
    });

    expect(resolved).toEqual({
      url: "ws://127.0.0.1:5173",
      accessToken: "from-hash",
    });
    expect(storage.value).toEqual(resolved);
    expect(applied).toBe("#/tasks/abc?entry=e1");
  });

  test("a reload with a normal hash route reuses the stored URL and access token", async () => {
    const storage = memoryStorage(sameServer);
    let applied = "";

    const resolved = await resolveServerTarget({
      location: { ...page, hash: "#/board?task=t1" },
      storage,
      applyHash: (hash) => {
        applied = hash;
      },
    });

    expect(resolved).toEqual(sameServer);
    expect(applied).toBe("");
    expect(storage.value).toEqual(sameServer);
  });

  test("a stored access token is never offered to a different ?server= URL", async () => {
    const storage = memoryStorage(sameServer);

    await expect(
      resolveServerTarget({
        location: {
          ...page,
          search: "?server=ws%3A%2F%2Fevil.example",
          hash: "#/board",
        },
        storage,
      }),
    ).rejects.toThrow("belongs to ws://127.0.0.1:5173, not ws://evil.example");
    expect(storage.value).toEqual(sameServer);
  });

  test("an explicit hash bootstrap can switch servers and replaces the stored pair", async () => {
    const storage = memoryStorage(sameServer);
    let applied = "";

    const resolved = await resolveServerTarget({
      location: {
        ...page,
        search: "?server=ws%3A%2F%2F127.0.0.1%3A4200",
        hash: "#/tasks/abc?accessToken=new-server",
      },
      storage,
      applyHash: (hash) => {
        applied = hash;
      },
    });

    expect(resolved).toEqual({ url: "ws://127.0.0.1:4200", accessToken: "new-server" });
    expect(storage.value).toEqual(resolved);
    expect(applied).toBe("#/tasks/abc");
  });

  test("no access token anywhere fails clearly instead of opening an unauthenticated socket", async () => {
    await expect(resolveServerTarget({ location: page, storage: memoryStorage() })).rejects.toThrow(
      "No server access token",
    );
  });

  test("an empty access token in the hash is refused instead of falling back", async () => {
    await expect(
      resolveServerTarget({
        location: { ...page, hash: "#/?accessToken=" },
        storage: memoryStorage(sameServer),
      }),
    ).rejects.toThrow("access token in the URL is empty");
  });

  test("a failure names its kind without changing the sentence the error carries", async () => {
    const failure = await resolveServerTarget({ location: page, storage: memoryStorage() }).catch(
      (error: unknown) => error,
    );
    expect(serverTargetFailure(failure)).toEqual({ kind: "no-access-token" });
    expect(failure).toBeInstanceOf(Error);
    if (!(failure instanceof Error)) throw new Error("expected a bootstrap error");
    expect(failure.message).toContain("No server access token");

    const wrongServer = await resolveServerTarget({
      location: { ...page, search: "?server=ws%3A%2F%2Fevil.example" },
      storage: memoryStorage(sameServer),
    }).catch((error: unknown) => error);
    expect(serverTargetFailure(wrongServer)).toEqual({
      kind: "other-server",
      storedUrl: sameServer.url,
      url: "ws://evil.example",
    });
    if (!(wrongServer instanceof Error)) throw new Error("expected a bootstrap error");
    expect(wrongServer.message).toContain("belongs to ws://127.0.0.1:5173");
  });

  test.for([
    {
      kind: "invalid-url",
      location: { ...page, search: "?server=not-a-url" },
      bridge: undefined,
      expected: { kind: "invalid-url", given: "not-a-url" },
      message: "server URL must be ws:// or wss://",
    },
    {
      kind: "empty-access-token",
      location: { ...page, hash: "#/?accessToken=" },
      bridge: undefined,
      expected: { kind: "empty-access-token" },
      message: "access token in the URL is empty",
    },
    {
      kind: "invalid-access-token",
      location: { ...page, hash: "#/?accessToken=bad%20token" },
      bridge: undefined,
      expected: { kind: "invalid-access-token" },
      message: "not a valid token",
    },
    {
      kind: "desktop-endpoint",
      location: page,
      bridge: { server: async () => null, openExternal: async () => undefined },
      expected: { kind: "desktop-endpoint" },
      message: "did not provide",
    },
  ])(
    "$kind reaches the surface as a typed failure",
    async ({ location, bridge, expected, message }) => {
      const error = await resolveServerTarget({
        location,
        storage: memoryStorage(sameServer),
        ...(bridge === undefined ? {} : { bridge }),
      }).catch((each: unknown) => each);

      expect(serverTargetFailure(error)).toEqual(expected);
      if (!(error instanceof Error)) throw new Error("expected a bootstrap error");
      expect(error.message).toContain(message);
    },
  );

  test("an invalid access token is not stored and keeps the previous target", async () => {
    const storage = memoryStorage(sameServer);
    let applied: string | undefined;

    await expect(
      resolveServerTarget({
        location: { ...page, hash: "#/?accessToken=bad%20token" },
        storage,
        applyHash: (hash) => {
          applied = hash;
        },
      }),
    ).rejects.toThrow("not a valid token");

    expect(storage.value).toEqual(sameServer);
    expect(applied).toBeUndefined();
  });

  test("the storage key is stable and holds a target pair, not a bare token", () => {
    expect(SERVER_TARGET_STORAGE_KEY).toBe("corral.server-target");
  });
});
