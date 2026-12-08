import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vite-plus/test";
import { migrate, MIGRATIONS } from "../storage/database.ts";
import { PairedDeviceStore } from "./paired-devices.ts";

function store(now: () => number = () => 0): { db: DatabaseSync; devices: PairedDeviceStore } {
  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS);
  return { db, devices: new PairedDeviceStore(db, now) };
}

test("create returns the raw secret once and stores only its digest", () => {
  const { db, devices } = store();
  const { device, secret } = devices.create("My phone");

  expect(device).toMatchObject({
    name: "My phone",
    lastUsedAt: null,
    revokedAt: null,
    createdAt: 0,
  });
  expect(device.id).toMatch(/^dev_/);
  expect(secret.length).toBeGreaterThan(40);

  const rows = JSON.stringify(db.prepare("SELECT * FROM paired_devices").all());
  expect(rows).not.toContain(secret);
  const row = db.prepare("SELECT secret_hash AS hash FROM paired_devices").get();
  expect(row?.["hash"]).toBe(createHash("sha256").update(secret).digest("hex"));
  db.close();
});

test("create keeps the scopes it was given and defaults to the owner's", () => {
  const { db, devices } = store();
  const scoped = devices.create("read only", ["read"]);
  const owner = devices.create("owner");

  expect(devices.authenticate(scoped.secret)?.scopes).toEqual(["read"]);
  expect(devices.authenticate(owner.secret)?.scopes).toEqual([
    "read",
    "write",
    "terminal:read",
    "terminal:write",
  ]);
  db.close();
});

test("authenticate accepts the real secret and refuses a wrong or revoked one", () => {
  const { db, devices } = store();
  const { device, secret } = devices.create("phone");

  expect(devices.authenticate(secret)).toMatchObject({ id: device.id, name: "phone" });
  expect(devices.authenticate("not-the-secret")).toBeNull();

  expect(devices.revoke(device.id, 10)).toBe(true);
  expect(devices.authenticate(secret)).toBeNull();
  expect(devices.findActiveById(device.id)).toBeNull();
  db.close();
});

test("listActive orders by last use, falling back to creation time, and hides revoked rows", () => {
  let now = 100;
  const { db, devices } = store(() => now);
  const first = devices.create("first").device;
  now = 200;
  const second = devices.create("second").device;
  now = 300;
  const third = devices.create("third").device;

  expect(devices.listActive().map((device) => device.id)).toEqual([third.id, second.id, first.id]);

  devices.touchLastUsed(first.id, 400);
  expect(devices.listActive().map((device) => device.id)).toEqual([first.id, third.id, second.id]);

  devices.revoke(second.id, 500);
  expect(devices.listActive().map((device) => device.id)).toEqual([first.id, third.id]);
  db.close();
});

test("touchLastUsed records the time and leaves the rest of the row alone", () => {
  let now = 100;
  const { db, devices } = store(() => now);
  const created = devices.create("phone").device;

  now = 250;
  devices.touchLastUsed(created.id);

  expect(devices.findActiveById(created.id)).toEqual({ ...created, lastUsedAt: 250 });
  db.close();
});

test("revoke is idempotent and keeps the first revocation time", () => {
  const { db, devices } = store();
  const created = devices.create("phone").device;

  expect(devices.revoke(created.id, 100)).toBe(true);
  expect(devices.revoke(created.id, 200)).toBe(false);
  expect(devices.revoke("missing", 300)).toBe(false);

  const row = db.prepare("SELECT revoked_at AS revokedAt FROM paired_devices").get();
  expect(row?.["revokedAt"]).toBe(100);
  db.close();
});

test("rename updates an active device and leaves its other fields alone", () => {
  const { db, devices } = store();
  const created = devices.create("phone").device;
  devices.touchLastUsed(created.id, 250);

  expect(devices.rename(created.id, "Field phone")).toEqual({
    ...created,
    name: "Field phone",
    lastUsedAt: 250,
  });
  expect(devices.findActiveById(created.id)?.name).toBe("Field phone");
  db.close();
});

test("rename refuses a missing or revoked device", () => {
  const { db, devices } = store();
  const created = devices.create("phone").device;
  devices.revoke(created.id, 100);

  expect(devices.rename(created.id, "Field phone")).toBeNull();
  expect(devices.rename("missing", "Field phone")).toBeNull();
  db.close();
});
