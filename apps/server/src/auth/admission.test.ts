import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vite-plus/test";
import { migrate, MIGRATIONS } from "../storage/database.ts";
import {
  createAdmissionService,
  LOCAL_BOOTSTRAP_PRINCIPAL_ID,
  type AdmissionService,
} from "./admission.ts";
import { PairedDeviceStore } from "./paired-devices.ts";
import { PrincipalConnectionRegistry } from "./principal-connection-registry.ts";
import { WsTicketStore } from "./ws-tickets.ts";

const ACCESS_TOKEN = "bootstrap-secret";

function setup(now: () => number = () => 1_000): {
  db: DatabaseSync;
  devices: PairedDeviceStore;
  tickets: WsTicketStore;
  admission: AdmissionService;
} {
  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS);
  const devices = new PairedDeviceStore(db, now);
  const tickets = new WsTicketStore({ now });
  const admission = createAdmissionService({
    accessToken: ACCESS_TOKEN,
    registry: new PrincipalConnectionRegistry(),
    devices,
    tickets,
  });
  return { db, devices, tickets, admission };
}

test("the bootstrap access token still admits the local principal", () => {
  const { db, admission } = setup();

  expect(admission.admitAccessToken(ACCESS_TOKEN)).toEqual({
    id: LOCAL_BOOTSTRAP_PRINCIPAL_ID,
    kind: "local-bootstrap",
    scopes: ["read", "write", "terminal:read", "terminal:write"],
  });
  expect(admission.admitAccessToken("wrong")).toBeNull();
  db.close();
});

test("a paired device secret admits a paired-device principal with its scopes", () => {
  const { db, devices, admission } = setup();
  const { device, secret } = devices.create("phone", ["read"]);

  const principal = admission.admitDeviceSecret(secret);
  expect(principal).toEqual({ id: device.id, kind: "paired-device", scopes: ["read"] });
  expect(admission.resolvePrincipal(device.id)).toEqual(principal);
  expect(admission.admitDeviceSecret("wrong")).toBeNull();
  db.close();
});

test("a revoked device stops resolving even with the right secret", () => {
  const { db, devices, admission } = setup();
  const { device, secret } = devices.create("phone");

  admission.revokePrincipal(device.id);

  expect(admission.resolvePrincipal(device.id)).toBeNull();
  expect(admission.admitDeviceSecret(secret)).toBeNull();
  expect(devices.findActiveById(device.id)).toBeNull();
  db.close();
});

test("a ticket admits once, touches last use only when accepted, and is burned", () => {
  let now = 1_000;
  const { db, devices, tickets, admission } = setup(() => now);
  const { device } = devices.create("phone");
  const { ticket } = tickets.mint(device.id, "rpc");

  now = 2_000;
  expect(admission.admitWsTicket(ticket, "rpc")).toEqual({
    id: device.id,
    kind: "paired-device",
    scopes: device.scopes,
  });
  expect(devices.findActiveById(device.id)?.lastUsedAt).toBe(2_000);
  expect(admission.admitWsTicket(ticket, "rpc")).toBeNull();
  db.close();
});

test("a ticket for a revoked device is refused and does not touch it", () => {
  const { db, devices, tickets, admission } = setup();
  const { device } = devices.create("phone");
  devices.revoke(device.id, 500);
  const { ticket } = tickets.mint(device.id, "rpc");

  expect(admission.admitWsTicket(ticket, "rpc")).toBeNull();
  expect(devices.findActiveById(device.id)?.lastUsedAt ?? null).toBeNull();
  db.close();
});

test("revoking a principal drops its pending tickets", () => {
  const { db, devices, tickets, admission } = setup();
  const { device } = devices.create("phone");
  const { ticket } = tickets.mint(device.id, "terminal:t1");

  admission.revokePrincipal(device.id);

  expect(tickets.consume(ticket, "terminal:t1")).toBeNull();
  db.close();
});
