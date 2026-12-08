import type { PublicDomainInfo } from "@corral/protocol/rpc";
import type { DatabaseSync } from "node:sqlite";
import { parsePublicUrl } from "../transport/public-url.ts";

/** The most saved domains one server keeps; a longer list would be a config surface, not a list. */
export const MAX_SAVED_DOMAINS = 32;

/** RFC 1035 caps a hostname at 253 characters; a longer one is not a name a browser resolves. */
const MAX_HOSTNAME_LENGTH = 253;

export interface PublicDomainRecord {
  readonly origin: string;
  readonly createdAt: number;
}

/** A domain string that is not an HTTPS origin with a usable host. */
export class InvalidPublicDomainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidPublicDomainError";
  }
}

/** The origin is already published: saved already, or equal to the CLI-configured origin. */
export class DuplicatePublicDomainError extends Error {
  readonly origin: string;

  constructor(origin: string) {
    super(`${origin} is already a configured or saved public domain`);
    this.name = "DuplicatePublicDomainError";
    this.origin = origin;
  }
}

export class PublicDomainLimitError extends Error {
  readonly limit: number;

  constructor(limit: number) {
    super(`at most ${limit} saved public domains are allowed`);
    this.name = "PublicDomainLimitError";
    this.limit = limit;
  }
}

export class PublicDomainNotFoundError extends Error {
  readonly origin: string;

  constructor(origin: string) {
    super(`${origin} is not a saved public domain`);
    this.name = "PublicDomainNotFoundError";
    this.origin = origin;
  }
}

/** The origin comes from `--public-url`, so the device list cannot remove it. */
export class CliPublicDomainError extends Error {
  readonly origin: string;

  constructor(origin: string) {
    super(`${origin} comes from the server's --public-url and cannot be removed here`);
    this.name = "CliPublicDomainError";
    this.origin = origin;
  }
}

/**
 * Parses one configured or typed domain. A bare host (`corral.example.com`,
 * `corral.example.com:8443`) means HTTPS; every other rule is `parsePublicUrl`'s, so the CLI's
 * `--public-url` and a saved domain cannot drift apart. The result is an origin: lowercase host,
 * no path, query or fragment.
 */
export function normalizePublicDomain(raw: string): URL {
  const trimmed = raw.trim();
  if (trimmed === "") throw new InvalidPublicDomainError("a public domain must not be empty");
  let url: URL;
  try {
    url = parsePublicUrl(trimmed.includes("://") ? trimmed : `https://${trimmed}`);
  } catch (error) {
    throw new InvalidPublicDomainError(error instanceof Error ? error.message : String(error));
  }
  if (url.hostname.includes("*")) {
    throw new InvalidPublicDomainError(
      `invalid public domain "${raw}": a wildcard host is not allowed`,
    );
  }
  if (!isUsableHostname(url.hostname)) {
    throw new InvalidPublicDomainError(
      `invalid public domain "${raw}": the host is not a hostname`,
    );
  }
  if (unbracket(url.hostname).length > MAX_HOSTNAME_LENGTH) {
    throw new InvalidPublicDomainError(
      `invalid public domain "${raw}": the host is longer than ${MAX_HOSTNAME_LENGTH} characters`,
    );
  }
  // A remote device cannot reach loopback, unspecified or link-local addresses, and `:0` is not a
  // port a proxy or browser dials. Refusing them here keeps the saved set to genuinely reachable
  // origins instead of saving a domain that only breaks pairing.
  if (isUnreachableHost(url.hostname)) {
    throw new InvalidPublicDomainError(
      `invalid public domain "${raw}": the host is not a publicly reachable address`,
    );
  }
  if (url.port === "0") {
    throw new InvalidPublicDomainError(`invalid public domain "${raw}": port 0 is not usable`);
  }
  return url;
}

function unbracket(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function isUnreachableHost(hostname: string): boolean {
  const host = unbracket(hostname).toLowerCase();
  const mappedIpv4 = ipv4FromMappedIpv6(host);
  if (mappedIpv4 !== undefined) return isUnreachableIpv4(mappedIpv4);
  if (host === "localhost" || host === "::1" || host === "0:0:0:0:0:0:0:1") return true;
  if (host === "::") return true;
  if (isUnreachableIpv4(host)) return true;
  // fe80::/10 is IPv6 link-local.
  return /^fe[89ab][0-9a-f]?:/i.test(host);
}

function isUnreachableIpv4(host: string): boolean {
  if (host === "0.0.0.0") return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) {
    return host.split(".").every((part) => Number(part) <= 255);
  }
  // 169.254.0.0/16 is a failed DHCP attempt (link-local).
  return /^169\.254\.\d{1,3}\.\d{1,3}$/.test(host);
}

/** `URL` normalizes `[::ffff:127.0.0.1]` into `[::ffff:7f00:1]`; decode both forms back to IPv4. */
function ipv4FromMappedIpv6(host: string): string | undefined {
  const hexMatch = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (hexMatch !== null) {
    const hi = Number.parseInt(hexMatch[1]!, 16);
    const lo = Number.parseInt(hexMatch[2]!, 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  const dottedMatch = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(host);
  return dottedMatch?.[1];
}

function isUsableHostname(hostname: string): boolean {
  if (hostname.startsWith("[") && hostname.endsWith("]")) return true;
  // URL punycodes an internationalized name and accepts underscores and empty labels, which are
  // not names a browser resolves; refusing them here keeps the saved set to dialable origins.
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/i.test(hostname);
}

/**
 * Saved HTTPS origins in SQLite. The CLI's `--public-url` is never written here: it belongs to the
 * process and disappears with it, while a saved origin survives a restart and is edited by the user.
 */
export class PublicDomainStore {
  readonly #db: DatabaseSync;
  readonly #now: () => number;

  constructor(db: DatabaseSync, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  listSaved(): PublicDomainRecord[] {
    return this.#db
      .prepare(
        `SELECT origin, created_at AS createdAt FROM public_domains
         ORDER BY created_at ASC, origin ASC`,
      )
      .all()
      .map((row) => ({ origin: String(row["origin"]), createdAt: Number(row["createdAt"]) }));
  }

  add(raw: string, cliPublicUrl?: URL): PublicDomainRecord {
    const origin = normalizePublicDomain(raw).origin;
    if (cliPublicUrl !== undefined && cliPublicUrl.origin === origin) {
      throw new DuplicatePublicDomainError(origin);
    }
    if (this.#saved(origin)) throw new DuplicatePublicDomainError(origin);
    const saved = this.listSaved();
    if (saved.length >= MAX_SAVED_DOMAINS) throw new PublicDomainLimitError(MAX_SAVED_DOMAINS);
    const createdAt = this.#now();
    this.#db
      .prepare("INSERT INTO public_domains (origin, created_at) VALUES (?, ?)")
      .run(origin, createdAt);
    return { origin, createdAt };
  }

  remove(rawOrigin: string): boolean {
    const origin = normalizePublicDomain(rawOrigin).origin;
    const result = this.#db.prepare("DELETE FROM public_domains WHERE origin = ?").run(origin);
    return result.changes > 0;
  }

  /**
   * Every published origin in publication order: the CLI-configured one first (it is what the
   * operator started with), then saved origins oldest-first. A saved row equal to the CLI origin is
   * skipped so the list and its cookie-host match never repeat.
   */
  listAll(cliPublicUrl?: URL): PublicDomainInfo[] {
    const domains: PublicDomainInfo[] = [];
    if (cliPublicUrl !== undefined) {
      domains.push({ origin: cliPublicUrl.origin, source: "cli", createdAt: null });
    }
    for (const saved of this.listSaved()) {
      if (cliPublicUrl !== undefined && saved.origin === cliPublicUrl.origin) continue;
      domains.push({ origin: saved.origin, source: "saved", createdAt: saved.createdAt });
    }
    return domains;
  }

  allUrls(cliPublicUrl?: URL): URL[] {
    return this.listAll(cliPublicUrl).map((domain) => new URL(domain.origin));
  }

  #saved(origin: string): boolean {
    return (
      this.#db.prepare("SELECT 1 AS found FROM public_domains WHERE origin = ?").get(origin) !==
      undefined
    );
  }
}
