import { CAPABILITY_REFUSED_CLOSE_CODE, WS_CLOSE_REASON_REVOKED } from "@corral/protocol/handshake";
import { expect, test } from "vite-plus/test";
import { connectRpc } from "../../test/rpc-client.ts";
import { useServer, within } from "../../test/server-fixture.ts";
import { createAdmissionService, type AdmissionService } from "../auth/admission.ts";
import type { PairedDeviceStore } from "../auth/paired-devices.ts";
import type { WsTicketStore } from "../auth/ws-tickets.ts";

let devices!: PairedDeviceStore;
let tickets!: WsTicketStore;
let admission!: AdmissionService;
let phone!: { id: string; secret: string };
let tablet!: { id: string; secret: string };

const server = useServer({
  admissionFactory: ({ capability, registry, devices: deviceStore, tickets: ticketStore }) => {
    devices = deviceStore;
    tickets = ticketStore;
    const phoneDevice = deviceStore.create("phone");
    const tabletDevice = deviceStore.create("tablet");
    phone = { id: phoneDevice.device.id, secret: phoneDevice.secret };
    tablet = { id: tabletDevice.device.id, secret: tabletDevice.secret };
    const base = createAdmissionService({
      capability,
      registry,
      devices: deviceStore,
      tickets: ticketStore,
    });
    // The upgrade path that admits a device secret arrives with the HTTP pairing routes (2B); the
    // seam lets a test present the secret as the capability token until then.
    admission = {
      ...base,
      admitCapability: (token) => base.admitDeviceSecret(token) ?? base.admitCapability(token),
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
      code: CAPABILITY_REFUSED_CLOSE_CODE,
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
