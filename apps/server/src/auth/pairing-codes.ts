import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";

/** Crockford's alphabet: no I, L, O or U, so a typed code has no look-alike letter. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LENGTH = 12;
const DEFAULT_TTL_MS = 5 * 60_000;
const DEFAULT_MAX_ACTIVE = 5;

interface PendingCode {
  readonly digest: Buffer;
  readonly expiresAt: number;
}

export interface PairingCodeStoreOptions {
  readonly ttlMs?: number;
  readonly maxActive?: number;
  readonly now?: () => number;
}

/**
 * One-use pairing codes, held in memory: a code only has to survive until the device redeems it,
 * and a server restart should invalidate every unconsumed one. Codes are stored as digests, so a
 * heap dump or a debugger cannot replay a pending code.
 */
export class PairingCodeStore {
  readonly #codes = new Map<string, PendingCode>();
  readonly #ttlMs: number;
  readonly #maxActive: number;
  readonly #now: () => number;

  constructor(options: PairingCodeStoreOptions = {}) {
    this.#ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.#maxActive = options.maxActive ?? DEFAULT_MAX_ACTIVE;
    this.#now = options.now ?? Date.now;
  }

  create(): { code: string; expiresAt: number } {
    this.#purgeExpired();
    // Map insertion order is age order: the first key is the oldest live code.
    while (this.#codes.size >= this.#maxActive) {
      const oldest = this.#codes.keys().next().value;
      if (oldest === undefined) break;
      this.#codes.delete(oldest);
    }
    const plain = randomCode();
    const code = formatCode(plain);
    const createdAt = this.#now();
    const digest = digestOf(plain);
    this.#codes.set(digest.toString("hex"), { digest, expiresAt: createdAt + this.#ttlMs });
    return { code, expiresAt: createdAt + this.#ttlMs };
  }

  /** Redeems `rawCode` once; a second redemption of the same code answers `false`. */
  consume(rawCode: string): boolean {
    const normalized = normalize(rawCode);
    if (normalized === null) return false;
    this.#purgeExpired();
    const offered = digestOf(normalized);
    let matched: string | undefined;
    for (const [key, entry] of this.#codes) {
      if (!timingSafeEqual(entry.digest, offered)) continue;
      matched = key;
      break;
    }
    if (matched === undefined) return false;
    this.#codes.delete(matched);
    return true;
  }

  #purgeExpired(): void {
    const now = this.#now();
    for (const [key, entry] of this.#codes) {
      if (entry.expiresAt <= now) this.#codes.delete(key);
    }
  }
}

function randomCode(): string {
  let code = "";
  // 12 base-32 digits are exactly 60 bits; `randomInt` avoids the modulo bias of masking bytes.
  for (let index = 0; index < CODE_LENGTH; index++) {
    code += ALPHABET.charAt(randomInt(ALPHABET.length));
  }
  return code;
}

function formatCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8, 12)}`;
}

/** Whitespace and hyphens are for reading; upper case makes a typed code match its display. */
function normalize(rawCode: string): string | null {
  const code = rawCode.replace(/[\s-]/g, "").toUpperCase();
  if (code.length !== CODE_LENGTH) return null;
  for (const char of code) {
    if (!ALPHABET.includes(char)) return null;
  }
  return code;
}

function digestOf(code: string): Buffer {
  return createHash("sha256").update(code).digest();
}

export interface BuildPairingUrlOptions {
  readonly code: string;
  readonly publicUrl?: URL | undefined;
  readonly host: string;
  readonly port: number;
  readonly networkInterfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
}

/**
 * The link a phone or another browser opens: the code rides in the hash so it never reaches an
 * HTTP server, proxy access log or Referer. A loopback-only server with no `publicUrl` has no
 * address a second device could dial, so it answers `null` instead of publishing a dead link.
 */
export function buildPairingUrl({
  code,
  publicUrl,
  host,
  port,
  networkInterfaces: readNetworkInterfaces = networkInterfaces,
}: BuildPairingUrlOptions): string | null {
  let origin: string | null = null;
  if (publicUrl !== undefined) {
    origin = publicUrl.origin;
  } else if (host === "0.0.0.0") {
    const address = firstLanAddress(readNetworkInterfaces());
    if (address === undefined) return null;
    origin = `http://${address}:${port}`;
  } else if (!LOOPBACK_HOSTS.has(host.toLowerCase())) {
    origin = `http://${bracketedHost(host)}:${port}`;
  }
  if (origin === null) return null;
  return `${origin}/#/pair?code=${code}`;
}

const LOOPBACK_HOSTS = new Set(["", "127.0.0.1", "::1", "::", "localhost"]);

function firstLanAddress(interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>): string | undefined {
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (!entry.internal && entry.family === "IPv4") return entry.address;
    }
  }
  return undefined;
}

/** An IPv6 literal needs brackets before it can sit beside a port in a URL. */
function bracketedHost(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}
