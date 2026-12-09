import type { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";

const SERVER_ID_KEY = "server_id";

/**
 * The stable, non-secret identity of this data directory. Created once on first open and kept
 * across restarts while the per-run access token rotates; never a credential.
 */
export function readOrCreateServerId(db: DatabaseSync): string {
  db.prepare("INSERT OR IGNORE INTO server_meta (key, value) VALUES (?, ?)").run(
    SERVER_ID_KEY,
    randomBytes(32).toString("base64url"),
  );
  const row = db.prepare("SELECT value FROM server_meta WHERE key = ?").get(SERVER_ID_KEY);
  const value = row?.["value"];
  if (typeof value !== "string" || value.length === 0)
    throw new Error("server_meta is missing its server_id");
  return value;
}
