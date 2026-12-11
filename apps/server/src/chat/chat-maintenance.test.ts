import type { ChatItem } from "@corral/protocol/chat";
import { existsSync, lstatSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { openDatabase } from "../storage/database.ts";
import { startServer } from "../transport/server.ts";
import { ChatMaintenance, type ChatMaintenanceStats } from "./chat-maintenance.ts";
import { SqliteChatTimelineStore } from "./chat-timeline-store.ts";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = 10_000_000_000;

let dataDir: string;
const databases = new Set<DatabaseSync>();

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "corral-chat-maintenance-"));
});

afterEach(async () => {
  for (const db of databases) {
    try {
      db.close();
    } catch {
      // A test may close its database to prove maintenance never touches a closed one.
    }
  }
  databases.clear();
  vi.unstubAllEnvs();
  await rm(dataDir, { recursive: true, force: true });
});

function openDb(): DatabaseSync {
  const db = openDatabase(dataDir);
  databases.add(db);
  return db;
}

function closeDb(db: DatabaseSync): void {
  databases.delete(db);
  db.close();
}

function seedSession(db: DatabaseSync, sessionId = "sess-1"): void {
  db.exec(
    `INSERT OR IGNORE INTO projects (id, name, path, default_base_branch)
       VALUES ('proj-1', 'Project', '/tmp/proj-1', 'main');
     INSERT OR IGNORE INTO tasks (id, project_id, title, branch, workspace_path, owns_worktree, state, created_at)
       VALUES ('task-1', 'proj-1', 'Task', 'main', '/tmp/proj-1', 0, 'active', 1);`,
  );
  db.prepare(
    `INSERT INTO sessions (id, task_id, launch_cwd, kind, agent_session_id, state, created_at, label, launch_spec, view)
     VALUES (?, 'task-1', '/tmp/proj-1', 'pi', NULL, 'stopped', 1, NULL, NULL, 'chat')`,
  ).run(sessionId);
}

function writeAttachment(relPath: string, mtimeMs: number, root = dataDir): string {
  const path = join(root, "attachments", relPath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, relPath);
  utimesSync(path, mtimeMs / 1000, mtimeMs / 1000);
  return path;
}

function insertAttachment(db: DatabaseSync, id: string, relPath: string): void {
  db.prepare(
    `INSERT INTO chat_attachments
       (id, session_id, mime_type, filename, byte_size, sha256, rel_path, created_at)
     VALUES (?, 'sess-1', 'image/png', NULL, 1, ?, ?, 1)`,
  ).run(id, relPath, relPath);
}

function insertStaged(
  db: DatabaseSync,
  id: string,
  relPath: string,
  createdAt: number,
  claimedSessionId: string | null = null,
): void {
  db.prepare(
    `INSERT INTO chat_attachment_staging
       (id, draft_id, owner_id, mime_type, filename, byte_size, sha256, rel_path, created_at, claimed_session_id)
     VALUES (?, 'draft-1', 'owner', 'image/png', NULL, 1, ?, ?, ?, ?)`,
  ).run(id, relPath, relPath, createdAt, claimedSessionId);
}

function userMessage(id: string, text: string): ChatItem {
  return { kind: "user-message", id, text };
}

function assistantMessage(id: string, text: string): ChatItem {
  return { kind: "assistant-message", id, text, streaming: false };
}

test("the orphan sweep deletes only unreferenced files older than the grace window", () => {
  const db = openDb();
  seedSession(db);
  const old = NOW - 2 * HOUR;

  const referenced = writeAttachment("blobs/sha-referenced", old);
  insertAttachment(db, "att-ref", "blobs/sha-referenced");
  // Equal bytes share one blob, so two rows name the same file.
  const shared = writeAttachment("blobs/sha-shared", old);
  insertAttachment(db, "att-shared-1", "blobs/sha-shared");
  insertAttachment(db, "att-shared-2", "blobs/sha-shared");

  const orphan = writeAttachment("blobs/sha-orphan", old);
  const abandoned = writeAttachment("blobs/upload.123.abandoned.tmp", old);
  const nested = writeAttachment("scratch/nested/orphan.bin", old);
  const fresh = writeAttachment("blobs/sha-brand-new", NOW - 1000);

  const outside = join(dataDir, "outside-secret.txt");
  writeFileSync(outside, "not ours");
  utimesSync(outside, old / 1000, old / 1000);
  const escape = join(dataDir, "attachments", "escape-link");
  symlinkSync(outside, escape);

  const maintenance = new ChatMaintenance({
    dataDir,
    db,
    orphanGraceMs: HOUR,
    now: () => NOW,
    onError: (error) => {
      throw error;
    },
  });
  const stats = maintenance.run();

  expect(stats.deletedOrphanFiles).toBe(3);
  expect(existsSync(referenced)).toBe(true);
  expect(existsSync(shared)).toBe(true);
  expect(existsSync(fresh)).toBe(true);
  expect(existsSync(orphan)).toBe(false);
  expect(existsSync(abandoned)).toBe(false);
  expect(existsSync(nested)).toBe(false);
  expect(lstatSync(escape).isSymbolicLink()).toBe(true);
  expect(existsSync(outside)).toBe(true);
});

test("an unclaimed staged upload expires but a claimed one stays referenced", () => {
  const db = openDb();
  seedSession(db);
  const old = NOW - 2 * DAY;

  const abandoned = writeAttachment("blobs/staged-abandoned", old);
  insertStaged(db, "staged-abandoned", "blobs/staged-abandoned", old);
  const fresh = writeAttachment("blobs/staged-fresh", NOW - 1000);
  insertStaged(db, "staged-fresh", "blobs/staged-fresh", NOW - 1000);
  const claimed = writeAttachment("blobs/staged-claimed", old);
  insertStaged(db, "staged-claimed", "blobs/staged-claimed", old, "sess-1");

  const maintenance = new ChatMaintenance({
    dataDir,
    db,
    orphanGraceMs: HOUR,
    stagedRetentionMs: DAY,
    now: () => NOW,
  });
  const stats = maintenance.run();

  expect(stats.purgedStagedUploads).toBe(1);
  expect(stats.deletedOrphanFiles).toBe(1);
  expect(existsSync(abandoned)).toBe(false);
  expect(existsSync(fresh)).toBe(true);
  expect(existsSync(claimed)).toBe(true);
  expect(db.prepare("SELECT COUNT(*) AS count FROM chat_attachment_staging").get()?.["count"]).toBe(
    2,
  );
});

test("the orphan sweep is a no-op when the attachments directory is absent", () => {
  const db = openDb();

  const maintenance = new ChatMaintenance({ dataDir, db, now: () => NOW });
  expect(maintenance.run().deletedOrphanFiles).toBe(0);
});

test("retired rows past retention are purged without touching active rows, epoch or FTS", () => {
  let now = 1_000_000_000;
  const db = openDb();
  seedSession(db);
  const store = new SqliteChatTimelineStore(db, dataDir, () => now);
  const scope = store.getOrCreateRootScope("sess-1");

  store.putItem(scope.id, userMessage("keep-active", "keeper alpha"));
  store.putItem(scope.id, userMessage("old-retired-1", "oldbeta"));
  store.putItem(scope.id, assistantMessage("old-retired-2", "oldgamma"));
  now += DAY;
  store.retireAfter(scope.id, 1);

  now += 40 * DAY;
  store.putItem(scope.id, userMessage("new-retired-1", "delta"));
  store.putItem(scope.id, userMessage("new-retired-2", "epsilon"));
  store.retireAfter(scope.id, 1);

  const before = store.getScope("sess-1")!;
  const maintenance = new ChatMaintenance({
    dataDir,
    db,
    retiredRetentionMs: 30 * DAY,
    now: () => now,
  });
  const stats = maintenance.run();

  expect(stats.purgedRetiredItems).toBe(2);
  expect(
    db
      .prepare("SELECT item_id FROM chat_items ORDER BY seq")
      .all()
      .map((row) => row["item_id"]),
  ).toEqual(["keep-active", "new-retired-1", "new-retired-2"]);

  const after = store.getScope("sess-1")!;
  expect(after.epoch).toBe(before.epoch);
  expect(after.nextSeq).toBe(before.nextSeq);
  expect(store.readActiveItems("sess-1").items.map((entry) => entry.item.id)).toEqual([
    "keep-active",
  ]);

  // The purge and the FTS optimize leave active search intact and neither retired generation
  // searchable.
  expect(store.search({ query: "keeper" }).map((result) => result.itemId)).toEqual(["keep-active"]);
  expect(store.search({ query: "oldbeta" })).toEqual([]);
  expect(store.search({ query: "delta" })).toEqual([]);
});

test("a live consumer's scope keeps its retired rows past retention", () => {
  let now = 1_000_000_000;
  const db = openDb();
  seedSession(db);
  const store = new SqliteChatTimelineStore(db, dataDir, () => now);
  const scope = store.getOrCreateRootScope("sess-1");
  store.putItem(scope.id, userMessage("keep-active", "keeper"));
  store.putItem(scope.id, userMessage("watched", "still needed"));
  now += DAY;
  store.retireAfter(scope.id, 1);

  now += 40 * DAY;
  const kept: string[] = [];
  const maintenance = new ChatMaintenance({
    dataDir,
    db,
    retiredRetentionMs: 30 * DAY,
    now: () => now,
    retainScope: (candidate) => {
      kept.push(`${candidate.sessionId}:${candidate.epoch}`);
      return candidate.id === scope.id;
    },
  });

  expect(maintenance.run().purgedRetiredItems).toBe(0);
  expect(kept).toEqual([`sess-1:${scope.epoch}`]);
  expect(db.prepare("SELECT item_id FROM chat_items WHERE retired_by IS NOT NULL").all()).toEqual([
    { item_id: "watched" },
  ]);
});

test("startup and scheduled passes run behind live writes and stop at close", async () => {
  const db = openDb();
  seedSession(db);
  const store = new SqliteChatTimelineStore(db, dataDir, () => NOW);
  const scope = store.getOrCreateRootScope("sess-1");
  store.putItem(scope.id, userMessage("seed", "seed message"));

  const passes: ChatMaintenanceStats[] = [];
  const errors: unknown[] = [];
  let wake: (() => void) | undefined;
  const maintenance = new ChatMaintenance({
    dataDir,
    db,
    intervalMs: 20,
    orphanGraceMs: HOUR,
    retiredRetentionMs: DAY,
    now: () => NOW,
    onError: (error) => errors.push(error),
    onPass: (stats) => {
      passes.push(stats);
      wake?.();
    },
  });

  maintenance.start();
  expect(passes).toHaveLength(1);
  expect(passes[0]?.checkpointed).toBe(true);
  expect(passes[0]?.optimized).toBe(true);

  const nextPass = new Promise<void>((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error("no scheduled maintenance pass")), 5000);
    wake = () => {
      if (passes.length < 2) return;
      clearTimeout(deadline);
      resolve();
    };
  });
  for (let index = 0; index < 25; index += 1) {
    store.putItem(scope.id, userMessage(`live-${index}`, `live message ${index}`));
    // oxlint-disable-next-line eslint/no-await-in-loop -- each yield lets a scheduled pass interleave with the writes
    await new Promise((resolve) => setImmediate(resolve));
  }
  await nextPass;

  expect(db.prepare("SELECT COUNT(*) AS count FROM chat_items").get()?.["count"]).toBe(26);
  expect(store.search({ query: "live" })).toHaveLength(25);

  maintenance.close();
  const passesAtClose = passes.length;
  closeDb(db);

  // A closed scheduler must neither reach the closed database nor keep ticking.
  expect(maintenance.run()).toEqual({
    deletedOrphanFiles: 0,
    purgedRetiredItems: 0,
    purgedStagedUploads: 0,
    checkpointed: false,
    optimized: false,
  });
  await new Promise((resolve) => setTimeout(resolve, 80));
  expect(passes).toHaveLength(passesAtClose);
  expect(errors).toEqual([]);
});

test("startServer runs the startup pass and stops the scheduler on close", async () => {
  const serverDir = join(dataDir, "server");
  const seeded = openDatabase(serverDir);
  seedSession(seeded);
  insertAttachment(seeded, "att-live", "blobs/sha-live");
  seeded.close();

  const old = NOW - 2 * HOUR;
  const live = writeAttachment("blobs/sha-live", old, serverDir);
  const orphan = writeAttachment("blobs/sha-orphan", old, serverDir);
  const fresh = writeAttachment("blobs/sha-fresh", NOW - 1000, serverDir);

  await mkdir(join(dataDir, "home"));
  vi.stubEnv("CORRAL_CONFIG_DIR", join(dataDir, "config"));
  const passes: ChatMaintenanceStats[] = [];
  const server = await startServer({
    host: "127.0.0.1",
    port: 0,
    dataDir: serverDir,
    home: join(dataDir, "home"),
    chatMaintenance: {
      orphanGraceMs: HOUR,
      intervalMs: 0,
      now: () => NOW,
      onPass: (stats) => passes.push(stats),
    },
  });
  try {
    expect(passes).toHaveLength(1);
    expect(passes[0]?.deletedOrphanFiles).toBe(1);
    expect(passes[0]?.checkpointed).toBe(true);
    expect(passes[0]?.optimized).toBe(true);
    expect(existsSync(live)).toBe(true);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(orphan)).toBe(false);
  } finally {
    await server.close();
  }
});
