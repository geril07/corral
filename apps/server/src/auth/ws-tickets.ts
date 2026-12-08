import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** What a ticket may open. A terminal ticket is bound to its terminal, not to any terminal. */
export type WsTicketTarget = "rpc" | `terminal:${string}`;

interface TicketEntry {
  readonly principalId: string;
  readonly target: WsTicketTarget;
  readonly digest: Buffer;
  readonly expiresAt: number;
}

export interface WsTicketStoreOptions {
  readonly ttlMs?: number;
  readonly now?: () => number;
}

const DEFAULT_TTL_MS = 60_000;

/**
 * One-use upgrade tickets, in memory for the same reason as pairing codes: they live seconds and
 * a restart should strand every unredeemed one. Stored as digests, never as the bearer value.
 */
export class WsTicketStore {
  readonly #entries = new Map<string, TicketEntry>();
  readonly #ttlMs: number;
  readonly #now: () => number;

  constructor(options: WsTicketStoreOptions = {}) {
    this.#ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.#now = options.now ?? Date.now;
  }

  mint(principalId: string, target: WsTicketTarget): { ticket: string; expiresAt: number } {
    this.#purgeExpired();
    const ticket = randomBytes(32).toString("base64url");
    const digest = digestOf(ticket);
    const expiresAt = this.#now() + this.#ttlMs;
    this.#entries.set(digest.toString("hex"), { principalId, target, digest, expiresAt });
    return { ticket, expiresAt };
  }

  /**
   * Redeems a ticket for exactly `expectedTarget`. A ticket presented for another target is not
   * burned: it stays valid for its real target, because the mismatch is a routing error, not an
   * attempt to use it up.
   */
  consume(ticket: string, expectedTarget: WsTicketTarget): { principalId: string } | null {
    this.#purgeExpired();
    const offered = digestOf(ticket);
    const key = offered.toString("hex");
    const entry = this.#entries.get(key);
    if (entry === undefined) return null;
    if (!timingSafeEqual(entry.digest, offered)) return null;
    if (entry.target !== expectedTarget) return null;
    this.#entries.delete(key);
    return { principalId: entry.principalId };
  }

  revokeForPrincipal(principalId: string): void {
    for (const [key, entry] of this.#entries) {
      if (entry.principalId === principalId) this.#entries.delete(key);
    }
  }

  #purgeExpired(): void {
    const now = this.#now();
    for (const [key, entry] of this.#entries) {
      if (entry.expiresAt <= now) this.#entries.delete(key);
    }
  }
}

function digestOf(ticket: string): Buffer {
  return createHash("sha256").update(ticket).digest();
}
