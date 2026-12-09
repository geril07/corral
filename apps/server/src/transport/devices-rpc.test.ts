import {
  ACCESS_TOKEN_REFUSED_CLOSE_CODE,
  WS_CLOSE_REASON_REVOKED,
} from "@corral/protocol/handshake";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { connectRpc } from "../../test/rpc-client.ts";
import { useServer, within } from "../../test/server-fixture.ts";
import { createAdmissionService, type AdmissionService } from "../auth/admission.ts";
import type { PairedDeviceStore } from "../auth/paired-devices.ts";
import type { WsTicketStore } from "../auth/ws-tickets.ts";
import { startServer } from "./server.ts";

let devices!: PairedDeviceStore;
let tickets!: WsTicketStore;
let admission!: AdmissionService;
let phone!: { id: string; secret: string };
let tablet!: { id: string; secret: string };

const server = useServer({
  admissionFactory: ({ accessToken, registry, devices: deviceStore, tickets: ticketStore }) => {
    devices = deviceStore;
    tickets = ticketStore;
    const phoneDevice = deviceStore.create("phone");
    const tabletDevice = deviceStore.create("tablet");
    phone = { id: phoneDevice.device.id, secret: phoneDevice.secret };
    tablet = { id: tabletDevice.device.id, secret: tabletDevice.secret };
    const base = createAdmissionService({
      accessToken,
      registry,
      devices: deviceStore,
      tickets: ticketStore,
    });
    // The upgrade path that admits a device secret arrives with the HTTP pairing routes (2B); the
    // seam lets a test present the secret as the access token token until then.
    admission = {
      ...base,
      admitAccessToken: (token) => base.admitDeviceSecret(token) ?? base.admitAccessToken(token),
    };
    return admission;
  },
});

test("server.info advertises pairing and a loopback server mints a code with no URL", async () => {
  const api = await server.rpc();

  expect((await api.server.info()).features).toContain("devices.pairing.v1");

  const pairing = await api.devices.createPairingCode();
  expect(pairing.code).toMatch(
    /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/,
  );
  expect(pairing.url).toBeNull();
  expect(pairing.expiresAt).toBeGreaterThan(Date.now());
});

test("devices.list marks the caller's own paired device as current", async () => {
  const phoneClient = await connectRpc(server.url, phone.secret);
  try {
    const info = await phoneClient.api.server.info();
    expect(info.principal).toMatchObject({ id: phone.id, kind: "paired-device" });

    const listed = (await phoneClient.api.devices.list()).devices;
    expect(listed.find((device) => device.id === phone.id)?.current).toBe(true);
    expect(listed.find((device) => device.id === tablet.id)?.current).toBe(false);
  } finally {
    phoneClient.close();
  }
});

test("a redeemed RPC ticket marks last use and cannot be replayed", async () => {
  const api = await server.rpc();
  const { ticket } = tickets.mint(phone.id, "rpc");

  expect(admission.admitWsTicket(ticket, "rpc")).toMatchObject({
    id: phone.id,
    kind: "paired-device",
  });

  const listed = (await api.devices.list()).devices.find((device) => device.id === phone.id);
  expect(listed?.lastUsedAt).toEqual(expect.any(Number));
  expect(admission.admitWsTicket(ticket, "rpc")).toBeNull();
});

test("devices.revoke marks the row, drops tickets and closes its sockets with 4002 revoked", async () => {
  const api = await server.rpc();
  const tabletClient = await connectRpc(server.url, tablet.secret);
  const closed = within(tabletClient.closed, "the revoked device socket to close");
  const pendingTicket = tickets.mint(tablet.id, "rpc").ticket;
  try {
    // A served call proves the socket is tracked before revocation races it.
    await tabletClient.api.server.info();

    expect(await api.devices.revoke({ id: tablet.id })).toEqual({ revoked: true });

    await expect(closed).resolves.toEqual({
      code: ACCESS_TOKEN_REFUSED_CLOSE_CODE,
      reason: WS_CLOSE_REASON_REVOKED,
    });
    expect(devices.findActiveById(tablet.id)).toBeNull();
    expect(tickets.consume(pendingTicket, "rpc")).toBeNull();
    expect((await api.devices.list()).devices.map((device) => device.id)).not.toContain(tablet.id);
    expect(admission.resolvePrincipal(tablet.id)).toBeNull();
  } finally {
    tabletClient.close();
  }
});

test("devices.revoke refuses an unknown, already-revoked or bootstrap id", async () => {
  const api = await server.rpc();

  expect(await api.devices.revoke({ id: tablet.id })).toEqual({ revoked: true });
  expect(await api.devices.revoke({ id: tablet.id })).toEqual({ revoked: false });
  expect(await api.devices.revoke({ id: "local-bootstrap" })).toEqual({ revoked: false });
  expect(await api.devices.revoke({ id: "missing" })).toEqual({ revoked: false });
});

test("devices.rename names the device and reports it as current for its own socket", async () => {
  const phoneClient = await connectRpc(server.url, phone.secret);
  try {
    const renamed = await phoneClient.api.devices.rename({
      id: phone.id,
      name: "  Field phone  ",
    });

    expect(renamed.device).toMatchObject({
      id: phone.id,
      name: "Field phone",
      current: true,
    });
    const listed = (await phoneClient.api.devices.list()).devices;
    expect(listed.find((device) => device.id === phone.id)).toMatchObject({
      id: phone.id,
      name: "Field phone",
    });
  } finally {
    phoneClient.close();
  }
});

test("devices.rename refuses a missing or revoked device with NOT_FOUND", async () => {
  const api = await server.rpc();

  await expect(api.devices.rename({ id: "missing", name: "x" })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await api.devices.revoke({ id: tablet.id });
  await expect(api.devices.rename({ id: tablet.id, name: "x" })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
});

test("devices.access reports the loopback listener and no reachable endpoint", async () => {
  const api = await server.rpc();

  expect(await api.devices.access()).toEqual({
    listenHost: "127.0.0.1",
    listenPort: Number(new URL(server.url).port),
    loopbackOnly: true,
    domains: [],
    endpoints: [],
  });
});

test("devices.addDomain saves a bare HTTPS host and devices.removeDomain forgets it", async () => {
  const api = await server.rpc();

  const added = await api.devices.addDomain({ domain: " Corral.Example.Test " });
  expect(added.domains).toEqual([
    { origin: "https://corral.example.test", source: "saved", createdAt: expect.any(Number) },
  ]);
  expect(added.endpoints).toEqual([
    {
      origin: "https://corral.example.test",
      kind: "https-domain",
      label: "corral.example.test",
      source: "saved",
    },
  ]);
  expect(await api.devices.access()).toEqual(added);

  await expect(api.devices.addDomain({ domain: "corral.example.test" })).rejects.toMatchObject({
    code: "CONFLICT",
  });
  await expect(
    api.devices.addDomain({ domain: "http://corral.example.test" }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });

  const removed = await api.devices.removeDomain({ origin: "https://CORRAL.example.test" });
  expect(removed).toEqual({
    listenHost: "127.0.0.1",
    listenPort: Number(new URL(server.url).port),
    loopbackOnly: true,
    domains: [],
    endpoints: [],
  });
  await expect(
    api.devices.removeDomain({ origin: "https://corral.example.test" }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("devices.removeDomain refuses the CLI-configured origin", async () => {
  const dir = mkdtempSync(join(tmpdir(), "corral-devices-cli-"));
  vi.stubEnv("CORRAL_CONFIG_DIR", join(dir, "config"));
  const cliServer = await startServer({
    host: "127.0.0.1",
    port: 0,
    dataDir: join(dir, "data"),
    publicUrl: "https://cli.example.test",
  });
  const client = await connectRpc(cliServer.url, cliServer.accessToken);
  try {
    expect((await client.api.devices.access()).domains).toEqual([
      { origin: "https://cli.example.test", source: "cli", createdAt: null },
    ]);
    await expect(
      client.api.devices.addDomain({ domain: "https://cli.example.test" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      client.api.devices.removeDomain({ origin: "cli.example.test" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      client.api.devices.removeDomain({ origin: "https://other.example.test" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  } finally {
    client.close();
    await cliServer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
