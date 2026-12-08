import { AuthScope, OWNER_SCOPES } from "@corral/protocol/auth";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

/** A device row as the server uses it; the raw secret exists only in `create`'s answer. */
export interface PairedDeviceRecord {
  readonly id: string;
  readonly name: string;
  readonly scopes: readonly AuthScope[];
  readonly createdAt: number;
  readonly lastUsedAt: number | null;
  readonly revokedAt: number | null;
}

const COLUMNS =
  "id, name, scopes, created_at AS createdAt, last_used_at AS lastUsedAt, revoked_at AS revokedAt";

/**
 * Paired devices in SQLite. Only a SHA-256 digest of the secret is stored: a database copy must not
 * hand out working credentials. Revocation is a timestamp, not a delete, so a revoked id keeps its
 * history while `authenticate` and the lookups ignore it.
 */
export class PairedDeviceStore {
  readonly #db: DatabaseSync;
  readonly #now: () => number;

  constructor(db: DatabaseSync, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  create(
    name: string,
    scopes: readonly AuthScope[] = OWNER_SCOPES,
  ): { device: PairedDeviceRecord; secret: string } {
    const id = `dev_${randomUUID()}`;
    const secret = randomBytes(32).toString("base64url");
    const createdAt = this.#now();
    this.#db
      .prepare(
        `INSERT INTO paired_devices (id, name, secret_hash, scopes, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(id, name, digestHex(secret), JSON.stringify(scopes), createdAt);
    return {
      device: { id, name, scopes: [...scopes], createdAt, lastUsedAt: null, revokedAt: null },
      secret,
    };
  }

  authenticate(secret: string): PairedDeviceRecord | null {
    const offered = digest(secret);
    const row = this.#db
      .prepare(
        `SELECT ${COLUMNS}, secret_hash AS secretHash FROM paired_devices
         WHERE secret_hash = ? AND revoked_at IS NULL`,
      )
      .get(offered.toString("hex"));
    if (row === undefined) return null;
    const stored = Buffer.from(String(row["secretHash"]), "hex");
    // The lookup already matched the encoding; compare the digests so a collation or truncated
    // column can never turn a partial match into admission.
    if (stored.length !== offered.length || !timingSafeEqual(stored, offered)) return null;
    return toRecord(row);
  }

  findActiveById(id: string): PairedDeviceRecord | null {
    const row = this.#db
      .prepare(`SELECT ${COLUMNS} FROM paired_devices WHERE id = ? AND revoked_at IS NULL`)
      .get(id);
    return row === undefined ? null : toRecord(row);
  }

  listActive(): PairedDeviceRecord[] {
    return this.#db
      .prepare(
        `SELECT ${COLUMNS} FROM paired_devices WHERE revoked_at IS NULL
         ORDER BY COALESCE(last_used_at, created_at) DESC, created_at DESC`,
      )
      .all()
      .map(toRecord);
  }

  /** Called on WebSocket connect acceptance only; per-RPC lookups must not rewrite the row. */
  touchLastUsed(id: string, at: number = this.#now()): void {
    this.#db.prepare("UPDATE paired_devices SET last_used_at = ? WHERE id = ?").run(at, id);
  }

  rename(id: string, name: string): PairedDeviceRecord | null {
    const result = this.#db
      .prepare("UPDATE paired_devices SET name = ? WHERE id = ? AND revoked_at IS NULL")
      .run(name, id);
    return result.changes === 0 ? null : this.findActiveById(id);
  }

  revoke(id: string, at: number = this.#now()): boolean {
    const result = this.#db
      .prepare("UPDATE paired_devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
      .run(at, id);
    return result.changes > 0;
  }
}

function digest(secret: string): Buffer {
  return createHash("sha256").update(secret).digest();
}

function digestHex(secret: string): string {
  return digest(secret).toString("hex");
}

function toRecord(row: Record<string, unknown>): PairedDeviceRecord {
  return {
    id: String(row["id"]),
    name: String(row["name"]),
    scopes: AuthScope.array().parse(JSON.parse(String(row["scopes"]))),
    createdAt: Number(row["createdAt"]),
    lastUsedAt: row["lastUsedAt"] === null ? null : Number(row["lastUsedAt"]),
    revokedAt: row["revokedAt"] === null ? null : Number(row["revokedAt"]),
  };
}
