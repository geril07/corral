import { lstatSync, readdirSync, unlinkSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";

/** One scope a maintenance pass may purge, enough for a live-consumer guard to decide. */
export interface ChatMaintenanceScope {
  readonly id: number;
  readonly sessionId: string;
  readonly epoch: string;
}

/** What one pass did, so callers and tests can assert each step instead of trusting a side effect. */
export interface ChatMaintenanceStats {
  readonly deletedOrphanFiles: number;
  readonly purgedRetiredItems: number;
  readonly purgedStagedUploads: number;
  readonly checkpointed: boolean;
  readonly optimized: boolean;
}

export interface ChatMaintenanceOptions {
  readonly dataDir: string;
  readonly db: DatabaseSync;
  /** Unreferenced attachment files newer than this are presumed to be an upload still in flight. */
  readonly orphanGraceMs?: number;
  /** Retired timeline rows older than this are purged; 30 days by default. */
  readonly retiredRetentionMs?: number;
  /** An unclaimed staged upload is abandoned after this; a day by default. */
  readonly stagedRetentionMs?: number;
  /** Delay between scheduled passes; `0` keeps a startup pass only. */
  readonly intervalMs?: number;
  /** `PRAGMA incremental_vacuum` is harmless on a database opened with full or no auto-vacuum. */
  readonly incrementalVacuum?: boolean;
  readonly now?: () => number;
  /**
   * Keeps a scope's retired rows when a live client may still page its pre-rewind epoch. Without
   * one, retention alone decides; the guard never protects the active rows themselves.
   */
  readonly retainScope?: (scope: ChatMaintenanceScope) => boolean;
  readonly onError?: (error: unknown) => void;
  /** Called after every pass, including startup and scheduled ones; useful to test the timer. */
  readonly onPass?: (stats: ChatMaintenanceStats) => void;
}

const DEFAULT_ORPHAN_GRACE_MS = 60 * 60 * 1000;
const DEFAULT_RETIRED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_STAGED_RETENTION_MS = 24 * 60 * 60 * 1000;
const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000;

const EMPTY_STATS: ChatMaintenanceStats = {
  deletedOrphanFiles: 0,
  purgedRetiredItems: 0,
  purgedStagedUploads: 0,
  checkpointed: false,
  optimized: false,
};

/**
 * Bounds chat's disk footprint without blocking live RPCs: deletes attachment files no row
 * references after a grace window, purges retired rewind rows past retention, and runs passive
 * SQLite maintenance on startup and on a low-frequency timer. Every step is best effort, and a
 * pass on a closed server does nothing, so a shutdown never reaches a closed database.
 */
export class ChatMaintenance {
  readonly #db: DatabaseSync;
  readonly #attachmentsDir: string;
  readonly #orphanGraceMs: number;
  readonly #retiredRetentionMs: number;
  readonly #stagedRetentionMs: number;
  readonly #intervalMs: number;
  readonly #incrementalVacuum: boolean;
  readonly #now: () => number;
  readonly #retainScope: ((scope: ChatMaintenanceScope) => boolean) | undefined;
  readonly #onError: (error: unknown) => void;
  readonly #onPass: ((stats: ChatMaintenanceStats) => void) | undefined;

  #timer: NodeJS.Timeout | undefined;
  #closed = false;

  constructor(options: ChatMaintenanceOptions) {
    this.#db = options.db;
    this.#attachmentsDir = join(options.dataDir, "attachments");
    this.#orphanGraceMs = options.orphanGraceMs ?? DEFAULT_ORPHAN_GRACE_MS;
    this.#retiredRetentionMs = options.retiredRetentionMs ?? DEFAULT_RETIRED_RETENTION_MS;
    this.#stagedRetentionMs = options.stagedRetentionMs ?? DEFAULT_STAGED_RETENTION_MS;
    this.#intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.#incrementalVacuum = options.incrementalVacuum ?? true;
    this.#now = options.now ?? Date.now;
    this.#retainScope = options.retainScope;
    this.#onError =
      options.onError ??
      ((error) => console.error("corral-server: chat maintenance failed", error));
    this.#onPass = options.onPass;
  }

  /** Runs the startup pass and, unless disabled, schedules later ones on an `unref`'d timer. */
  start(): void {
    if (this.#closed || this.#timer !== undefined) return;
    this.#runSafely();
    if (this.#intervalMs <= 0) return;
    this.#timer = setInterval(() => this.#runSafely(), this.#intervalMs);
    // A pending maintenance pass must never keep the process alive on its own.
    this.#timer.unref();
  }

  close(): void {
    this.#closed = true;
    if (this.#timer === undefined) return;
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /** One best-effort pass; returns what it completed. Safe to call directly in tests. */
  run(): ChatMaintenanceStats {
    if (this.#closed) return EMPTY_STATS;
    const now = this.#now();

    let purgedStagedUploads = 0;
    try {
      purgedStagedUploads = this.#purgeStagedUploads(now);
    } catch (error) {
      this.#onError(error);
    }

    let deletedOrphanFiles = 0;
    try {
      deletedOrphanFiles = this.#sweepOrphanAttachments(now);
    } catch (error) {
      this.#onError(error);
    }

    let purgedRetiredItems = 0;
    try {
      purgedRetiredItems = this.#purgeRetiredItems(now);
    } catch (error) {
      this.#onError(error);
    }

    let checkpointed = false;
    try {
      this.#db.prepare("PRAGMA wal_checkpoint(PASSIVE)").all();
      checkpointed = true;
    } catch (error) {
      this.#onError(error);
    }

    let optimized = false;
    try {
      this.#db.prepare("PRAGMA optimize").all();
      optimized = true;
    } catch (error) {
      this.#onError(error);
    }

    if (this.#incrementalVacuum) {
      try {
        // Never a full `VACUUM`: it rewrites the database and blocks live readers and writers.
        this.#db.prepare("PRAGMA incremental_vacuum").all();
      } catch (error) {
        this.#onError(error);
      }
    }

    const stats = {
      deletedOrphanFiles,
      purgedRetiredItems,
      purgedStagedUploads,
      checkpointed,
      optimized,
    };
    this.#onPass?.(stats);
    return stats;
  }

  #runSafely(): void {
    try {
      this.run();
    } catch (error) {
      this.#onError(error);
    }
  }

  /**
   * A row's `rel_path` is the only thing that makes a file live. Reading the referenced set
   * before the walk means a transient database error deletes nothing rather than everything.
   */
  #sweepOrphanAttachments(now: number): number {
    const referenced = this.#referencedAttachmentPaths();
    const root = this.#attachmentsDir;
    let rootStats;
    try {
      rootStats = lstatSync(root);
    } catch (error) {
      if (isErrno(error, "ENOENT")) return 0;
      throw error;
    }
    if (!rootStats.isDirectory()) return 0;

    let deleted = 0;
    const pending = [root];
    while (pending.length > 0) {
      const directory = pending.pop()!;
      let entries;
      try {
        entries = readdirSync(directory, { withFileTypes: true });
      } catch (error) {
        // One unreadable subtree must not stop the rest of the sweep.
        this.#onError(error);
        continue;
      }
      for (const entry of entries) {
        const absolute = join(directory, entry.name);
        let entryStats;
        try {
          entryStats = lstatSync(absolute);
        } catch (error) {
          if (!isErrno(error, "ENOENT")) this.#onError(error);
          continue;
        }
        // A symlink is neither followed nor removed: it may point outside the attachments root,
        // and its target is not one of our files.
        if (entryStats.isSymbolicLink()) continue;
        if (entryStats.isDirectory()) {
          pending.push(absolute);
          continue;
        }
        if (!entryStats.isFile()) continue;
        const relPath = relative(root, absolute).split(sep).join("/");
        if (referenced.has(relPath)) continue;
        if (now - entryStats.mtimeMs <= this.#orphanGraceMs) continue;
        try {
          unlinkSync(absolute);
          deleted += 1;
        } catch (error) {
          if (!isErrno(error, "ENOENT")) this.#onError(error);
        }
      }
    }
    return deleted;
  }

  #referencedAttachmentPaths(): Set<string> {
    const paths = new Set<string>();
    for (const row of this.#db.prepare("SELECT DISTINCT rel_path FROM chat_attachments").all()) {
      const relPath = row["rel_path"];
      if (typeof relPath === "string") paths.add(normalizeRelPath(relPath));
    }
    // A staged upload whose session was never created is still the user's file until it expires.
    for (const row of this.#db
      .prepare("SELECT DISTINCT rel_path FROM chat_attachment_staging")
      .all()) {
      const relPath = row["rel_path"];
      if (typeof relPath === "string") paths.add(normalizeRelPath(relPath));
    }
    return paths;
  }

  /** Staged uploads no task ever claimed are abandoned; a claimed row lives with its session. */
  #purgeStagedUploads(now: number): number {
    const result = this.#db
      .prepare(
        "DELETE FROM chat_attachment_staging WHERE claimed_session_id IS NULL AND created_at < ?",
      )
      .run(now - this.#stagedRetentionMs);
    return Number(result.changes);
  }

  #purgeRetiredItems(now: number): number {
    const cutoff = now - this.#retiredRetentionMs;
    const scopeRows = this.#db
      .prepare(
        `SELECT DISTINCT i.scope_id AS id, s.session_id AS session_id, s.epoch AS epoch
           FROM chat_items i
           JOIN chat_scopes s ON s.id = i.scope_id
          WHERE i.retired_by IS NOT NULL AND i.updated_at < ?`,
      )
      .all(cutoff);
    const scopes = scopeRows
      .map((row) => ({
        id: Number(row["id"]),
        sessionId: String(row["session_id"]),
        epoch: String(row["epoch"]),
      }))
      .filter((scope) => this.#retainScope?.(scope) !== true);
    if (scopes.length === 0) return 0;

    const purge = this.#db.prepare(
      `DELETE FROM chat_items
        WHERE scope_id = ? AND retired_by IS NOT NULL AND updated_at < ?`,
    );
    let purged = 0;
    for (const scope of scopes) {
      purged += Number(purge.run(scope.id, cutoff).changes);
    }
    if (purged > 0) {
      // The delete trigger already drops each row's tokens; optimize compacts the segments the
      // deletions left behind instead of leaving them for a later blocking merge.
      this.#db.exec("INSERT INTO chat_items_fts(chat_items_fts) VALUES('optimize')");
    }
    return purged;
  }
}

function normalizeRelPath(relPath: string): string {
  return relPath
    .split(/[\\/]+/)
    .filter((part) => part.length > 0 && part !== ".")
    .join("/");
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
