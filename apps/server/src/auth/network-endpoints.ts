import type {
  PublicDomainInfo,
  ServerEndpointInfo,
  ServerEndpointKind,
} from "@corral/protocol/rpc";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";

/**
 * Bind addresses that accept connections on every interface. Node treats the empty host as the
 * unspecified address too, so it belongs here rather than with the loopback names.
 */
const WILDCARD_HOSTS = new Set(["", "0.0.0.0", "::"]);
const LOOPBACK_HOSTS = new Set(["localhost", "::1", "0:0:0:0:0:0:0:1"]);

/**
 * Interfaces a remote device cannot dial: loopback and the bridges, tunnels and container networks
 * a machine creates for itself. Matching the name keeps this independent of address ranges, which
 * differ between Docker, Podman and Kubernetes setups. `utun*` is *not* filtered: macOS Tailscale
 * routes through it, and dropping it would hide a real remote address.
 */
const VIRTUAL_INTERFACE =
  /^(lo|docker\d*|br\d+|br-|bridge\d*|veth|virbr|vmnet\d*|vEthernet|podman|cni|flannel|kube|cali|tunl|dummy|wg-docker)/i;

export interface ListReachableEndpointsOptions {
  readonly host: string;
  readonly port: number;
  readonly domains: readonly PublicDomainInfo[];
  /** Test seam: the interfaces this machine has. */
  readonly networkInterfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
}

/** Whether `host` is a loopback name; a wildcard bind is not loopback-only. */
export function isLoopbackOnlyHost(host: string): boolean {
  const candidate = unbracket(host.trim().toLowerCase());
  if (LOOPBACK_HOSTS.has(candidate)) return true;
  return isIpv4Loopback(candidate);
}

/** `127.0.0.0/8`, not just `127.0.0.1`: a server may bind any loopback address in that range. */
function isIpv4Loopback(host: string): boolean {
  if (!/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return false;
  return host.split(".").every((part) => Number(part) <= 255);
}

function unbracket(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

/**
 * Every origin another device can dial, in the order the pairing UI shows them: configured HTTPS
 * domains first, then detected LAN addresses and finally Tailscale ones. A loopback-only bind has
 * nothing beyond its domains; a wildcard bind reports each physical IPv4 interface.
 */
export function listReachableEndpoints(
  options: ListReachableEndpointsOptions,
): ServerEndpointInfo[] {
  return [...domainEndpoints(options.domains), ...detectedEndpoints(options)];
}

function domainEndpoints(domains: readonly PublicDomainInfo[]): ServerEndpointInfo[] {
  return domains.map((domain) => ({
    origin: domain.origin,
    kind: "https-domain",
    label: new URL(domain.origin).host,
    source: domain.source,
  }));
}

function detectedEndpoints(options: ListReachableEndpointsOptions): ServerEndpointInfo[] {
  const host = options.host;
  const lower = unbracket(host.toLowerCase());
  if (isLoopbackOnlyHost(lower)) return [];
  if (WILDCARD_HOSTS.has(lower)) return interfaceEndpoints(options);
  // A zone id (`fe80::1%eth0`) is not valid in a URL: the `%` would have to be percent-encoded,
  // and `PairingCodeInfo.url` only accepts `z.string().url()`. Drop it instead of publishing a
  // link no browser can open.
  if (host.includes("%")) return [];
  return [endpointOf(host, host, options.port)];
}

interface DetectedAddress {
  readonly interfaceName: string;
  readonly address: string;
  readonly kind: ServerEndpointKind;
}

function interfaceEndpoints(options: ListReachableEndpointsOptions): ServerEndpointInfo[] {
  const read = options.networkInterfaces ?? networkInterfaces;
  const found: DetectedAddress[] = [];
  for (const [interfaceName, entries] of Object.entries(read())) {
    if (VIRTUAL_INTERFACE.test(interfaceName)) continue;
    for (const entry of entries ?? []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      // A 169.254/16 address is a failed DHCP attempt, never a route a phone can use.
      if (entry.address.startsWith("169.254.")) continue;
      if (entry.address.includes("%")) continue;
      found.push({
        interfaceName,
        address: entry.address,
        kind: classify(interfaceName, entry.address),
      });
    }
  }
  found.sort(
    (left, right) =>
      kindRank(left.kind) - kindRank(right.kind) ||
      compareText(left.interfaceName, right.interfaceName) ||
      compareText(left.address, right.address),
  );

  const endpoints: ServerEndpointInfo[] = [];
  const seen = new Set<string>();
  for (const entry of found) {
    const origin = `http://${entry.address}:${options.port}`;
    if (seen.has(origin)) continue;
    seen.add(origin);
    endpoints.push({
      origin,
      kind: entry.kind,
      label: `${entry.address} (${entry.interfaceName})`,
      source: "detected",
    });
  }
  return endpoints;
}

function endpointOf(host: string, label: string, port: number): ServerEndpointInfo {
  return {
    origin: `http://${bracketedHost(host)}:${port}`,
    kind: classify(host, host),
    label,
    source: "detected",
  };
}

function classify(name: string, address: string): ServerEndpointKind {
  if (/^tailscale/i.test(name) || isTailscaleIpv4(address)) return "tailscale";
  return "lan";
}

/** Tailscale's CGNAT range is 100.64.0.0/10; peer traffic never reaches a public LAN address. */
function isTailscaleIpv4(address: string): boolean {
  const parts = address.split(".");
  if (parts.length !== 4) return false;
  const first = Number(parts[0]);
  const second = Number(parts[1]);
  return first === 100 && second >= 64 && second <= 127;
}

function kindRank(kind: ServerEndpointKind): number {
  return kind === "tailscale" ? 1 : 0;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** An IPv6 literal needs brackets before it can sit beside a port in a URL. */
export function bracketedHost(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}
