import type { AuthScope, Principal } from "@corral/protocol/auth";
import { defaultClientConfig } from "@corral/protocol/config";
import { createRouterClient } from "@orpc/server";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import type { AdmissionService } from "../auth/admission.ts";
import { MissingSecretRefError } from "../agents/launch-env.ts";
import { SecretStore } from "../secrets/secret-store.ts";
import { createRpcRouter, type RpcServices } from "./rpc-router.ts";

const owner: Principal = {
  id: "owner",
  kind: "local-bootstrap",
  scopes: ["read", "write", "terminal:read", "terminal:write"],
};
const reader: Principal = { id: "reader", kind: "local-bootstrap", scopes: ["read"] };

let dir: string;
let store: SecretStore;
let refresh: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "corral-secrets-rpc-"));
  store = new SecretStore(join(dir, "secrets"));
  refresh = vi.fn<() => void>();
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function clientFor(
  principal: Principal,
  options: {
    sessions?: { start: () => Promise<never> };
    tasks?: { create: () => Promise<never> };
  } = {},
) {
  const principals = new Map([
    [owner.id, owner],
    [reader.id, reader],
  ]);
  const admission: AdmissionService = {
    admitAccessToken: () => null,
    admitDeviceSecret: () => null,
    admitWsTicket: () => null,
    resolvePrincipal: (id) => principals.get(id) ?? null,
    revokePrincipal: () => undefined,
    hasScope: (candidate, scope: AuthScope) => candidate.scopes.includes(scope),
  };
  const config = {
    state: () => ({
      path: "",
      exists: false,
      revision: "rev",
      config: defaultClientConfig(""),
      profiles: [],
      agents: [],
      problems: [],
    }),
    resolveInstance: () => undefined,
    watch: async function* () {},
    refresh,
    close: () => undefined,
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the secrets tests drive only this slice of the router
  const services = {
    admission,
    serverId: "server",
    features: [],
    config,
    secrets: store,
    sessions: options.sessions ?? {},
    tasks: options.tasks ?? {},
  } as unknown as RpcServices;
  return createRouterClient(createRpcRouter(services), {
    context: { principalId: principal.id },
  });
}

test("secrets.list returns sorted names only", async () => {
  store.set("zeta", "z-value");
  store.set("alpha", "a-value");

  expect(await clientFor(owner).secrets.list()).toEqual({ names: ["alpha", "zeta"] });
});

test("secrets.set stores a value and secrets.delete reports what it removed", async () => {
  const client = clientFor(owner);

  expect(await client.secrets.set({ name: "token", value: "stored" })).toEqual({ name: "token" });
  expect(store.get("token")).toBe("stored");
  expect(refresh).toHaveBeenCalledTimes(1);

  expect(await client.secrets.delete({ name: "token" })).toEqual({ deleted: true });
  expect(store.get("token")).toBeUndefined();
  expect(refresh).toHaveBeenCalledTimes(2);

  expect(await client.secrets.delete({ name: "token" })).toEqual({ deleted: false });
});

test("an invalid name or value is a typed 422 and leaves no file", async () => {
  const client = clientFor(owner);

  await expect(client.secrets.set({ name: "../escape", value: "x" })).rejects.toMatchObject({
    code: "SECRET_INVALID",
    status: 422,
    data: { message: expect.any(String) },
  });
  await expect(client.secrets.set({ name: "empty", value: "" })).rejects.toMatchObject({
    code: "SECRET_INVALID",
    status: 422,
    data: { message: expect.any(String) },
  });
  expect(store.list()).toEqual([]);
  expect(refresh).not.toHaveBeenCalled();
});

test("a read-only principal cannot set or delete a secret", async () => {
  const client = clientFor(reader);

  await expect(client.secrets.set({ name: "token", value: "value" })).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await expect(client.secrets.delete({ name: "token" })).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  expect(store.list()).toEqual([]);
});

test("a missing secret at launch maps to LAUNCH_SECRET_MISSING with no value", async () => {
  const client = clientFor(owner, {
    sessions: {
      start: () => Promise.reject(new MissingSecretRefError("work", "gone-token")),
    },
  });

  await expect(
    client.sessions.start({ taskId: "t", kind: "pi", size: { cols: 80, rows: 24 } }),
  ).rejects.toMatchObject({
    code: "LAUNCH_SECRET_MISSING",
    status: 422,
    data: { profileId: "work", secretRef: "gone-token" },
  });
});

test("a missing secret at task creation maps to LAUNCH_SECRET_MISSING with no value", async () => {
  const client = clientFor(owner, {
    tasks: {
      create: () => Promise.reject(new MissingSecretRefError("work", "gone-token")),
    },
  });

  await expect(
    client.tasks.create({ projectId: null, prompt: "x", workspace: { type: "scratch" } }),
  ).rejects.toMatchObject({
    code: "LAUNCH_SECRET_MISSING",
    status: 422,
    data: { profileId: "work", secretRef: "gone-token" },
  });
});
