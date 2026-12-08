import type { NetworkInterfaceInfo } from "node:os";
import { expect, test } from "vite-plus/test";
import { buildPairingUrl, PairingCodeStore } from "./pairing-codes.ts";

const CODE_FORMAT = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;

interface InterfaceStub {
  readonly address: string;
  readonly family?: "IPv4" | "IPv6";
  readonly internal?: boolean;
}

function interfaces(
  entries: Record<string, InterfaceStub[]>,
): () => NodeJS.Dict<NetworkInterfaceInfo[]> {
  const result: NodeJS.Dict<NetworkInterfaceInfo[]> = {};
  for (const [name, list] of Object.entries(entries)) {
    result[name] = list.map((entry) => {
      const internal = entry.internal ?? false;
      if (entry.family === "IPv6") {
        return {
          address: entry.address,
          family: "IPv6",
          netmask: "ffff:ffff:ffff:ffff::",
          mac: "00:00:00:00:00:00",
          internal,
          cidr: null,
          scopeid: 0,
        };
      }
      return {
        address: entry.address,
        family: "IPv4",
        netmask: "255.255.255.0",
        mac: "00:00:00:00:00:00",
        internal,
        cidr: null,
      };
    });
  }
  return () => result;
}

test("a code is 60 bits of unambiguous base32 in XXXX-XXXX-XXXX form", () => {
  const store = new PairingCodeStore();
  for (let index = 0; index < 50; index++) {
    expect(store.create().code).toMatch(CODE_FORMAT);
  }
});

test("consume accepts the displayed form with any case or separators, once", () => {
  const store = new PairingCodeStore();
  const { code } = store.create();
  const typed = code.toLowerCase().replaceAll("-", " ");

  expect(store.consume(typed)).toBe(true);
  expect(store.consume(code)).toBe(false);
});

test("consume refuses a malformed code instead of matching a prefix", () => {
  const store = new PairingCodeStore();
  const { code } = store.create();

  expect(store.consume(code.slice(0, 8))).toBe(false);
  expect(store.consume(`${code}-EXTRA`)).toBe(false);
  expect(store.consume(code.replaceAll(/[0-9A-Z]/g, "I"))).toBe(false);
  expect(store.consume(code)).toBe(true);
});

test("a code expires after its TTL and stops consuming", () => {
  let now = 1_000;
  const store = new PairingCodeStore({ ttlMs: 5_000, now: () => now });
  const { code, expiresAt } = store.create();

  expect(expiresAt).toBe(6_000);
  now = 5_999;
  expect(store.consume(code)).toBe(true);

  const second = store.create();
  now = second.expiresAt;
  expect(store.consume(second.code)).toBe(false);
});

test("the active pool is bounded and evicts the oldest code", () => {
  const store = new PairingCodeStore({ maxActive: 2 });
  const first = store.create();
  const second = store.create();
  const third = store.create();

  expect(store.consume(first.code)).toBe(false);
  expect(store.consume(second.code)).toBe(true);
  expect(store.consume(third.code)).toBe(true);
});

test("a configured HTTPS domain wins and the code rides in the fragment, never the query", () => {
  const url = buildPairingUrl({
    code: "ABCD-EFGH-JKMN",
    domains: [
      { origin: "https://corral.example:8443", source: "cli", createdAt: null },
      { origin: "https://second.example", source: "saved", createdAt: 1 },
    ],
    host: "0.0.0.0",
    port: 4000,
  });

  expect(url).toBe("https://corral.example:8443/#/pair?code=ABCD-EFGH-JKMN");
  expect(new URL(url!).hash).toBe("#/pair?code=ABCD-EFGH-JKMN");
  expect(new URL(url!).search).toBe("");
});

test("a wildcard bind publishes the first non-internal IPv4 address", () => {
  const url = buildPairingUrl({
    code: "ABCD-EFGH-JKMN",
    host: "0.0.0.0",
    port: 4000,
    networkInterfaces: interfaces({
      lo: [{ address: "127.0.0.1", internal: true }],
      eth0: [{ address: "192.168.1.20", family: "IPv4", internal: false }],
      eth1: [{ address: "10.1.2.3", family: "IPv4", internal: false }],
      lan6: [{ address: "fd00::1", family: "IPv6", internal: false }],
    }),
  });

  expect(url).toBe("http://192.168.1.20:4000/#/pair?code=ABCD-EFGH-JKMN");
});

test("a wildcard bind with no LAN address has no link to publish", () => {
  const url = buildPairingUrl({
    code: "ABCD-EFGH-JKMN",
    host: "0.0.0.0",
    port: 4000,
    networkInterfaces: interfaces({ lo: [{ address: "127.0.0.1", internal: true }] }),
  });

  expect(url).toBeNull();
});

test("an explicit non-loopback host is used, with brackets for an IPv6 literal", () => {
  expect(buildPairingUrl({ code: "ABCD-EFGH-JKMN", host: "corral.local", port: 4000 })).toBe(
    "http://corral.local:4000/#/pair?code=ABCD-EFGH-JKMN",
  );
  expect(buildPairingUrl({ code: "ABCD-EFGH-JKMN", host: "192.168.1.4", port: 8000 })).toBe(
    "http://192.168.1.4:8000/#/pair?code=ABCD-EFGH-JKMN",
  );
  expect(buildPairingUrl({ code: "ABCD-EFGH-JKMN", host: "fd00::1", port: 4000 })).toBe(
    "http://[fd00::1]:4000/#/pair?code=ABCD-EFGH-JKMN",
  );
});

test("a loopback-only server without a domain has no link", () => {
  for (const host of ["127.0.0.1", "::1", "localhost", "LOCALHOST"]) {
    expect(
      buildPairingUrl({
        code: "ABCD-EFGH-JKMN",
        host,
        port: 4000,
        networkInterfaces: interfaces({
          eth0: [{ address: "192.168.1.20", family: "IPv4", internal: false }],
        }),
      }),
    ).toBeNull();
  }
});

test("a wildcard bind with only non-dialable interfaces has no link", () => {
  for (const host of ["", "0.0.0.0", "::"]) {
    expect(
      buildPairingUrl({
        code: "ABCD-EFGH-JKMN",
        host,
        port: 4000,
        networkInterfaces: interfaces({
          lo: [{ address: "127.0.0.1", internal: true }],
          docker0: [{ address: "172.17.0.1", family: "IPv4", internal: false }],
        }),
      }),
    ).toBeNull();
  }
});
