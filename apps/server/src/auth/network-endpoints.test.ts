import type { NetworkInterfaceInfo } from "node:os";
import { expect, test } from "vite-plus/test";
import { isLoopbackOnlyHost, listReachableEndpoints } from "./network-endpoints.ts";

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

const CLI_DOMAIN = {
  origin: "https://corral.example.test",
  source: "cli" as const,
  createdAt: null,
};

test("configured HTTPS domains come first and keep their source", () => {
  const endpoints = listReachableEndpoints({
    host: "127.0.0.1",
    port: 4000,
    domains: [CLI_DOMAIN, { origin: "https://saved.example:8443", source: "saved", createdAt: 5 }],
  });

  expect(endpoints).toEqual([
    {
      origin: "https://corral.example.test",
      kind: "https-domain",
      label: "corral.example.test",
      source: "cli",
    },
    {
      origin: "https://saved.example:8443",
      kind: "https-domain",
      label: "saved.example:8443",
      source: "saved",
    },
  ]);
});

test("a wildcard bind filters virtual interfaces, link-local addresses and sorts LAN before Tailscale", () => {
  const endpoints = listReachableEndpoints({
    host: "0.0.0.0",
    port: 4000,
    domains: [],
    networkInterfaces: interfaces({
      lo: [{ address: "127.0.0.1", internal: true }],
      docker0: [{ address: "172.17.0.1", family: "IPv4", internal: false }],
      "br-1a2b": [{ address: "172.18.0.1", family: "IPv4", internal: false }],
      veth1234: [{ address: "10.9.9.9", family: "IPv4", internal: false }],
      virbr0: [{ address: "192.168.122.1", family: "IPv4", internal: false }],
      eth0: [
        { address: "192.168.1.20", family: "IPv4", internal: false },
        { address: "169.254.10.5", family: "IPv4", internal: false },
      ],
      tailscale0: [{ address: "100.64.0.3", family: "IPv4", internal: false }],
      wlan0: [{ address: "100.100.1.2", family: "IPv4", internal: false }],
      lan6: [{ address: "fd00::1", family: "IPv6", internal: false }],
    }),
  });

  expect(endpoints).toEqual([
    {
      origin: "http://192.168.1.20:4000",
      kind: "lan",
      label: "192.168.1.20 (eth0)",
      source: "detected",
    },
    {
      origin: "http://100.64.0.3:4000",
      kind: "tailscale",
      label: "100.64.0.3 (tailscale0)",
      source: "detected",
    },
    {
      origin: "http://100.100.1.2:4000",
      kind: "tailscale",
      label: "100.100.1.2 (wlan0)",
      source: "detected",
    },
  ]);
});

test("the address 100.64.0.0/10 reads as Tailscale even on an interface without a telling name", () => {
  const endpoints = listReachableEndpoints({
    host: "0.0.0.0",
    port: 4000,
    domains: [],
    networkInterfaces: interfaces({
      eth0: [{ address: "100.127.255.254", family: "IPv4", internal: false }],
      eth1: [{ address: "100.128.0.1", family: "IPv4", internal: false }],
      eth2: [{ address: "100.63.255.254", family: "IPv4", internal: false }],
    }),
  });

  expect(endpoints.map((endpoint) => [endpoint.origin, endpoint.kind])).toEqual([
    ["http://100.128.0.1:4000", "lan"],
    ["http://100.63.255.254:4000", "lan"],
    ["http://100.127.255.254:4000", "tailscale"],
  ]);
});

test("a duplicate address on two interfaces yields one origin", () => {
  const endpoints = listReachableEndpoints({
    host: "::",
    port: 4000,
    domains: [],
    networkInterfaces: interfaces({
      eth0: [{ address: "192.168.1.20", family: "IPv4", internal: false }],
      eth1: [{ address: "192.168.1.20", family: "IPv4", internal: false }],
    }),
  });

  expect(endpoints).toEqual([
    {
      origin: "http://192.168.1.20:4000",
      kind: "lan",
      label: "192.168.1.20 (eth0)",
      source: "detected",
    },
  ]);
});

test("a loopback-only bind exposes no LAN or Tailscale endpoints", () => {
  for (const host of [
    "127.0.0.1",
    "127.0.0.2",
    "::1",
    "[::1]",
    "0:0:0:0:0:0:0:1",
    "localhost",
    "LOCALHOST",
  ]) {
    expect(
      listReachableEndpoints({
        host,
        port: 4000,
        domains: [CLI_DOMAIN],
        networkInterfaces: interfaces({
          eth0: [{ address: "192.168.1.20", family: "IPv4", internal: false }],
        }),
      }),
    ).toEqual([
      {
        origin: "https://corral.example.test",
        kind: "https-domain",
        label: "corral.example.test",
        source: "cli",
      },
    ]);
  }
});

test("an explicit non-loopback host is a detected endpoint and classifies by address", () => {
  expect(listReachableEndpoints({ host: "corral.local", port: 4000, domains: [] })).toEqual([
    {
      origin: "http://corral.local:4000",
      kind: "lan",
      label: "corral.local",
      source: "detected",
    },
  ]);
  expect(listReachableEndpoints({ host: "100.100.1.2", port: 8000, domains: [] })[0]).toMatchObject(
    { origin: "http://100.100.1.2:8000", kind: "tailscale" },
  );
  expect(listReachableEndpoints({ host: "fd00::1", port: 4000, domains: [] })[0]).toMatchObject({
    origin: "http://[fd00::1]:4000",
    kind: "lan",
  });
});

test("a wildcard bind is not loopback-only and a loopback name is", () => {
  for (const host of ["", "0.0.0.0", "::", "[::]"]) expect(isLoopbackOnlyHost(host)).toBe(false);
  for (const host of [
    "127.0.0.1",
    "127.0.0.2",
    "127.1.2.3",
    "::1",
    "[::1]",
    "0:0:0:0:0:0:0:1",
    "localhost",
    "LOCALHOST",
  ]) {
    expect(isLoopbackOnlyHost(host)).toBe(true);
  }
  expect(isLoopbackOnlyHost("192.168.1.20")).toBe(false);
  expect(isLoopbackOnlyHost("127.0.0.999")).toBe(false);
});

test("zone-id hosts never become an endpoint or a pairing URL", () => {
  expect(listReachableEndpoints({ host: "fe80::1%eth0", port: 4000, domains: [] })).toEqual([]);
  expect(
    listReachableEndpoints({
      host: "0.0.0.0",
      port: 4000,
      domains: [],
      networkInterfaces: interfaces({
        eth0: [{ address: "fe80::1%eth0", family: "IPv6", internal: false }],
        eth1: [{ address: "192.168.1.20", family: "IPv4", internal: false }],
      }),
    }).map((endpoint) => endpoint.origin),
  ).toEqual(["http://192.168.1.20:4000"]);
});

test("virtual bridge and VM interfaces are filtered, but utun (Tailscale) is kept", () => {
  const endpoints = listReachableEndpoints({
    host: "0.0.0.0",
    port: 4000,
    domains: [],
    networkInterfaces: interfaces({
      br0: [{ address: "172.16.0.1", family: "IPv4", internal: false }],
      bridge0: [{ address: "172.16.1.1", family: "IPv4", internal: false }],
      vmnet0: [{ address: "172.16.2.1", family: "IPv4", internal: false }],
      vmnet8: [{ address: "172.16.3.1", family: "IPv4", internal: false }],
      vEthernet0: [{ address: "172.16.4.1", family: "IPv4", internal: false }],
      utun3: [{ address: "100.101.102.103", family: "IPv4", internal: false }],
      eth0: [{ address: "192.168.1.20", family: "IPv4", internal: false }],
    }),
  });

  expect(endpoints.map((endpoint) => endpoint.origin)).toEqual([
    "http://192.168.1.20:4000",
    "http://100.101.102.103:4000",
  ]);
});
