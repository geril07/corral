import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatItem } from "@corral/protocol/chat";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { openDatabase } from "../storage/database.ts";
import {
  DEFAULT_ITEM_BUDGET_BYTES,
  enforceItemBudget,
  TOOL_CALL_BUDGET_BYTES,
} from "./chat-budget.ts";
import { ChatService } from "./chat-service.ts";
import type { ChatDriver, ChatDriverRegistration, ChatDriverStart } from "./chat-driver.ts";
import { resolveAttachmentPath, SqliteChatTimelineStore } from "./chat-timeline-store.ts";
import { ChatTimeline, HOT_TAIL_LIMIT } from "./timeline.ts";
import { OpenCodeProjection } from "./opencode-projection.ts";

let dataDir: string;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "corral-timeline-store-"));
});

afterEach(() => rm(dataDir, { recursive: true, force: true }));

function seedSession(db: ReturnType<typeof openDatabase>, sessionId: string): void {
  db.exec(
    `INSERT OR IGNORE INTO projects (id, name, path, default_base_branch)
       VALUES ('proj-1', 'Project', '/tmp/proj-1', 'main');
     INSERT OR IGNORE INTO tasks (id, project_id, title, branch, workspace_path, owns_worktree, state, created_at)
       VALUES ('task-1', 'proj-1', 'Task', 'main', '/tmp/proj-1', 0, 'active', 1);`,
  );
  db.prepare(
    `INSERT INTO sessions (id, task_id, launch_cwd, kind, agent_session_id, state, created_at, label, launch_spec)
     VALUES (?, 'task-1', '/tmp/proj-1', 'pi', 'agent-1', 'stopped', 1, NULL, NULL)`,
  ).run(sessionId);
}

test("a queued turn keeps its own clocks through steer, eviction, watch replay and SQLite reopen", () => {
  const db = openDatabase(dataDir);
  let now = Date.UTC(2026, 11, 13, 14, 33);
  const start = now;
  const store = new SqliteChatTimelineStore(db, dataDir);
  seedSession(db, "timed");
  const scopeId = store.getOrCreateRootScope("timed").id;
  const timeline = new ChatTimeline({ store, scopeId, hotTailLimit: 1, now: () => now });
  const view = new OpenCodeProjection(timeline, { now: () => now, dialogTimeoutMs: 1000 });
  const attachments = [{ id: "att-1", mimeType: "image/png", filename: "a.png", byteSize: 42 }];
  const { itemId } = view.userMessage("queued", "q", attachments, { acceptedAt: start - 50_000 });
  view.applyEvent({ type: "session.execution.started", data: {} });
  now += 10_000;
  view.userMessage("clarify", "s", undefined, { acceptedAt: now, steer: true });
  view.applyEvent({ type: "session.step.started", data: {} });
  view.applyEvent({
    type: "session.inbox.enqueued",
    data: { inboxID: "q", item: { type: "user", payload: { text: "queued" } } },
  });
  const data = { assistantMessageID: "a", ordinal: 0 };
  view.applyEvent({ type: "session.text.delta", data: { ...data, delta: "draft" } });
  expect(timeline.snapshot().items[0]?.item).not.toHaveProperty("receivedAt");
  now = start + 70_000;
  const final = { type: "session.text.ended", data: { ...data, text: "done" } };
  view.applyEvent(final);
  const cursor = timeline.sequence;
  now += 2_000;
  view.applyEvent(final, { replay: true });
  view.applyEvent({ type: "session.execution.succeeded", data: {} });
  const turn = { startedAt: start, endedAt: start + 72_000, outcome: "settled" };
  expect(timeline.eventsAfter(cursor)).toMatchObject([
    { event: { type: "state", turnUpdate: { itemId, turn } } },
  ]);
  expect(timeline.snapshot().items[0]?.item).toMatchObject({
    text: "done",
    receivedAt: start + 70_000,
  });
  view.userMessage("next", "next", undefined, { acceptedAt: now });
  view.applyEvent({ type: "session.execution.started", data: {} });
  now += 500;
  view.applyEvent({ type: "session.execution.interrupted", data: {} });
  view.loadHistory([
    { type: "user", id: "q", text: "queued" },
    { type: "user", id: "s", text: "clarify" },
    { type: "assistant", id: "a", content: [{ type: "text", text: "done" }] },
    { type: "user", id: "missed", text: "while disconnected" },
  ]);
  timeline.close();
  db.close();

  const reopened = openDatabase(dataDir);
  try {
    const saved = new SqliteChatTimelineStore(reopened, dataDir).allActiveItems("timed");
    expect(saved.map(({ item }) => item)).toMatchObject([
      { text: "queued", acceptedAt: start - 50_000, turn, attachments },
      { text: "clarify", acceptedAt: start + 10_000, steer: true },
      { text: "done", receivedAt: start + 70_000 },
      { text: "next", turn: { startedAt: start + 72_000, endedAt: now, outcome: "aborted" } },
      { text: "while disconnected" },
    ]);
    expect(saved[1]?.item).not.toHaveProperty("turn");
  } finally {
    reopened.close();
  }
});

test("persists all ChatItem kinds, updates in place without duplicating seq, and cold-opens with zero driver starts", () => {
  const db1 = openDatabase(dataDir);
  seedSession(db1, "sess-1");
  const store1 = new SqliteChatTimelineStore(db1, dataDir);
  const scope = store1.getOrCreateRootScope("sess-1");
  const timeline = new ChatTimeline({ scopeId: scope.id, epoch: scope.epoch, store: store1 });

  const items: ChatItem[] = [
    {
      kind: "user-message",
      id: "u1",
      text: "Hello",
      attachments: [{ id: "att-1", mimeType: "image/png", filename: "a.png", byteSize: 42 }],
    },
    { kind: "reasoning", id: "r1", text: "Thinking...", streaming: true },
    {
      kind: "tool-call",
      id: "t1",
      name: "edit",
      arguments: '{"path":"a.ts"}',
      status: "running",
      output: null,
      diff: null,
    },
    {
      kind: "user-request",
      id: "q1",
      request: "confirm",
      title: "Continue?",
      body: "Proceed with edit",
      options: [],
      placeholder: null,
      prefill: null,
      expiresAt: null,
      status: "pending",
    },
    { kind: "assistant-message", id: "a1", text: "Part 1", streaming: true },
    { kind: "notice", id: "n1", text: "Compacted" },
    { kind: "error", id: "e1", text: "Minor warning" },
  ];
  for (const item of items) timeline.put(item);

  // In-place updates must preserve original `seq`.
  timeline.put({
    kind: "tool-call",
    id: "t1",
    name: "edit",
    arguments: '{"path":"a.ts"}',
    status: "done",
    output: "ok",
    diff: { path: "a.ts", text: "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-x\n+y\n" },
  });
  timeline.put({
    kind: "user-request",
    id: "q1",
    request: "confirm",
    title: "Continue?",
    body: "Proceed with edit",
    options: [],
    placeholder: null,
    prefill: null,
    expiresAt: null,
    status: "answered",
    answer: true,
  });
  timeline.appendText("a1", " + Part 2");
  timeline.put({ kind: "assistant-message", id: "a1", text: "Part 1 + Part 2", streaming: false });
  timeline.close();
  db1.close();

  // Restart SQLite + ChatService and cold-open via `chat.history` with zero driver launches.
  let driverStarts = 0;
  const db2 = openDatabase(dataDir);
  const store2 = new SqliteChatTimelineStore(db2, dataDir);
  const service = new ChatService({
    dataDir,
    timelines: store2,
    drivers: {
      pi: {
        capabilities: {
          steer: false,
          followUp: false,
          approvals: false,
          modelSwitch: false,
          reasoningLevels: false,
        },
        args: () => [],
        create: () => {
          driverStarts += 1;
          throw new Error("driver must not start on cold open");
        },
      },
    },
  });

  const page = service.history({
    sessionId: "sess-1",
    kind: "pi",
    state: "stopped",
  });
  expect(driverStarts).toBe(0);
  expect(service.hasLiveFrontend("sess-1")).toBe(false);
  expect(page.epoch).toBe(scope.epoch);
  expect(page.hasOlder).toBe(false);
  expect(page.oldestSeq).toBe(1);
  expect(page.newestSeq).toBe(7);
  expect(page.items.map((e) => [e.seq, e.item.id, e.item.kind])).toEqual([
    [1, "u1", "user-message"],
    [2, "r1", "reasoning"],
    [3, "t1", "tool-call"],
    [4, "q1", "user-request"],
    [5, "a1", "assistant-message"],
    [6, "n1", "notice"],
    [7, "e1", "error"],
  ]);
  expect(page.items[2]!.item).toMatchObject({ status: "done", output: "ok" });
  expect(page.items[3]!.item).toMatchObject({ status: "answered", answer: true });
  expect(page.items[4]!.item).toMatchObject({ text: "Part 1 + Part 2", streaming: false });
  db2.close();
});

test("enforces 64 KiB tool-call and 256 KiB general item budgets idempotently", () => {
  const bigTool: ChatItem = {
    kind: "tool-call",
    id: "tool-big",
    name: "bash",
    arguments: '{"cmd":"cat big.log"}',
    status: "done",
    output: "A".repeat(120 * 1024),
    diff: { path: "big.ts", text: "B".repeat(90 * 1024) },
  };
  const onceTool = enforceItemBudget(bigTool);
  const twiceTool = enforceItemBudget(onceTool);
  expect(twiceTool).toEqual(onceTool);
  expect(onceTool.kind).toBe("tool-call");
  if (onceTool.kind !== "tool-call") throw new Error("expected tool-call");
  // Short arguments field stays intact while oversized output/diff are truncated.
  expect(onceTool.arguments).toBe('{"cmd":"cat big.log"}');
  expect(onceTool.output).toContain("…[truncated ");
  expect(onceTool.diff?.text).toContain("…[truncated ");
  const total =
    Buffer.byteLength(onceTool.arguments, "utf8") +
    Buffer.byteLength(onceTool.output ?? "", "utf8") +
    Buffer.byteLength(onceTool.diff?.text ?? "", "utf8");
  expect(total).toBeLessThanOrEqual(TOOL_CALL_BUDGET_BYTES);

  const bigAssistant: ChatItem = {
    kind: "assistant-message",
    id: "a-big",
    text: "🚀".repeat(100 * 1024), // 400 KiB of 4-byte UTF-8 emoji
    streaming: false,
  };
  const onceMsg = enforceItemBudget(bigAssistant);
  const twiceMsg = enforceItemBudget(onceMsg);
  expect(twiceMsg).toEqual(onceMsg);
  expect(onceMsg.kind).toBe("assistant-message");
  if (onceMsg.kind !== "assistant-message") throw new Error("expected assistant-message");
  expect(onceMsg.text).toContain("…[truncated ");
  expect(Buffer.byteLength(onceMsg.text, "utf8")).toBeLessThanOrEqual(DEFAULT_ITEM_BUDGET_BYTES);
});

test("pages cleanly through 215 items via beforeSeq and excludes retired rows", () => {
  const db = openDatabase(dataDir);
  seedSession(db, "sess-page");
  const store = new SqliteChatTimelineStore(db, dataDir);
  const scope = store.getOrCreateRootScope("sess-page");

  for (let i = 1; i <= 215; i += 1) {
    store.putItem(scope.id, { kind: "user-message", id: `m-${i}`, text: `Message ${i}` });
  }
  // Retire seq 100..110 to verify the partial index and retirement filter.
  db.prepare(
    "UPDATE chat_items SET retired_by = 216 WHERE scope_id = ? AND seq BETWEEN 100 AND 110",
  ).run(scope.id);

  const collected: number[] = [];
  let beforeSeq: number | undefined;
  let pages = 0;
  while (true) {
    const page = store.history("sess-page", { beforeSeq, limit: 50 });
    pages += 1;
    expect(page.items.length).toBeLessThanOrEqual(50);
    // Chronological order within each page.
    for (let i = 1; i < page.items.length; i += 1) {
      expect(page.items[i]!.seq).toBeGreaterThan(page.items[i - 1]!.seq);
    }
    expect(page.items.length).toBeGreaterThan(0);
    expect(page.oldestSeq).toBe(page.items[0]!.seq);
    expect(page.newestSeq).toBe(page.items[page.items.length - 1]!.seq);
    collected.unshift(...page.items.map((e) => e.seq));
    if (!page.hasOlder) break;
    beforeSeq = page.oldestSeq!;
  }

  expect(pages).toBe(5);
  expect(collected).toHaveLength(204);
  expect(collected.some((seq) => seq >= 100 && seq <= 110)).toBe(false);
  expect(collected[0]).toBe(1);
  expect(collected[collected.length - 1]).toBe(215);
  db.close();
});

test("reads active rows by item id or forward from a seq, never another session's", () => {
  const db = openDatabase(dataDir);
  seedSession(db, "sess-a");
  seedSession(db, "sess-b");
  const store = new SqliteChatTimelineStore(db, dataDir);
  const a = store.getOrCreateRootScope("sess-a");
  const b = store.getOrCreateRootScope("sess-b");
  for (let i = 1; i <= 12; i += 1) {
    store.putItem(a.id, { kind: "user-message", id: `a-${i}`, text: `A ${i}` });
  }
  store.putItem(b.id, { kind: "user-message", id: "b-1", text: "B 1" });
  db.prepare("UPDATE chat_items SET retired_by = 99 WHERE scope_id = ? AND seq = 3").run(a.id);

  const byId = store.readActiveItems("sess-a", { itemId: "a-2" });
  expect(byId.items.map((entry) => [entry.seq, entry.item.id])).toEqual([[2, "a-2"]]);
  expect(byId.hasMore).toBe(false);
  // A retired row and another session's row are both simply absent.
  expect(store.readActiveItems("sess-a", { itemId: "a-3" }).items).toEqual([]);
  expect(store.readActiveItems("sess-a", { itemId: "b-1" }).items).toEqual([]);

  const first = store.readActiveItems("sess-a", { limit: 5 });
  expect(first.items.map((entry) => entry.seq)).toEqual([1, 2, 4, 5, 6]);
  expect(first.hasMore).toBe(true);
  expect(store.readActiveItems("sess-a").items).toHaveLength(5);

  const next = store.readActiveItems("sess-a", { fromSeq: 7, limit: 10 });
  expect(next.items.map((entry) => entry.seq)).toEqual([7, 8, 9, 10, 11, 12]);
  expect(next.hasMore).toBe(false);

  const last = store.readActiveItems("sess-a", { fromSeq: 12 });
  expect(last.items.map((entry) => entry.seq)).toEqual([12]);
  expect(last.hasMore).toBe(false);

  expect(
    store.readActiveItems("sess-b", { fromSeq: 1 }).items.map((entry) => entry.item.id),
  ).toEqual(["b-1"]);
  db.close();
});

test("bounds resident RAM to HOT_TAIL_LIMIT, flushes throttled deltas on close, and resnapshots on epoch mismatch", async () => {
  const db = openDatabase(dataDir);
  seedSession(db, "sess-ram");
  const store = new SqliteChatTimelineStore(db, dataDir);
  const scope = store.getOrCreateRootScope("sess-ram");
  const timeline = new ChatTimeline({
    scopeId: scope.id,
    epoch: scope.epoch,
    store,
    flushIntervalMs: 60_000,
  });

  for (let i = 1; i <= HOT_TAIL_LIMIT + 35; i += 1) {
    timeline.put({ kind: "user-message", id: `u-${i}`, text: `Turn ${i}` });
  }
  expect(timeline.residentCount).toBe(HOT_TAIL_LIMIT);
  const snap = timeline.snapshot();
  expect(snap.items).toHaveLength(50);
  expect(snap.hasOlder).toBe(true);
  expect(snap.oldestSeq).toBe(HOT_TAIL_LIMIT + 35 - 49);

  // Epoch mismatch forces a fresh snapshot even when `after` is valid.
  expect(timeline.eventsAfter(snap.sequence, scope.epoch)).toEqual([]);
  expect(timeline.eventsAfter(snap.sequence, "wrong-epoch")).toBeUndefined();

  // Streaming deltas stay in RAM until flush/close (with 60s throttle timer).
  timeline.put({ kind: "assistant-message", id: "stream-1", text: "Hel", streaming: true });
  timeline.appendText("stream-1", "lo world");
  // Before flush, SQLite still holds "Hel".
  const beforeFlush = store.history("sess-ram", { limit: 1 });
  expect(beforeFlush.items[0]!.item).toMatchObject({ id: "stream-1", text: "Hel" });

  // Closing flushes immediately.
  timeline.close();
  const afterClose = store.history("sess-ram", { limit: 1 });
  expect(afterClose.items[0]!.item).toMatchObject({ id: "stream-1", text: "Hello world" });
  db.close();
});

test("deletes session attachment files on disk and rejects path traversal", () => {
  const db = openDatabase(dataDir);
  seedSession(db, "sess-att");
  const store = new SqliteChatTimelineStore(db, dataDir);

  const attachmentsDir = join(dataDir, "attachments");
  const validDir = join(attachmentsDir, "sess-att");
  mkdirSync(validDir, { recursive: true });
  const validFile = join(validDir, "img.png");
  writeFileSync(validFile, "png-bytes");

  const outsideFile = join(dataDir, "secret.txt");
  writeFileSync(outsideFile, "do-not-delete");

  expect(resolveAttachmentPath(attachmentsDir, "sess-att/img.png")).toBe(validFile);
  expect(resolveAttachmentPath(attachmentsDir, "../secret.txt")).toBeNull();
  expect(resolveAttachmentPath(attachmentsDir, "/etc/passwd")).toBeNull();
  expect(resolveAttachmentPath(attachmentsDir, "a\0b")).toBeNull();

  const insert = db.prepare(
    `INSERT INTO chat_attachments (id, session_id, mime_type, filename, byte_size, sha256, rel_path, created_at)
     VALUES (?, 'sess-att', 'image/png', 'img.png', 9, 'hash', ?, 1)`,
  );
  insert.run("att-ok", "sess-att/img.png");
  insert.run("att-escape", "../secret.txt");

  store.deleteSessionAttachments("sess-att");

  expect(existsSync(validFile)).toBe(false);
  expect(existsSync(outsideFile)).toBe(true);
  expect(db.prepare("SELECT * FROM chat_attachments WHERE session_id = 'sess-att'").all()).toEqual(
    [],
  );
  db.close();
});

test("keeps a deduplicated blob that only a staged upload or another session still references", () => {
  const db = openDatabase(dataDir);
  seedSession(db, "sess-att");
  seedSession(db, "sess-other");
  const store = new SqliteChatTimelineStore(db, dataDir);
  const attachmentsDir = join(dataDir, "attachments", "blobs");
  mkdirSync(attachmentsDir, { recursive: true });

  const shared = join(attachmentsDir, "shared");
  const stagedOnly = join(attachmentsDir, "staged-only");
  const deletedAndStaged = join(attachmentsDir, "deleted-and-staged");
  writeFileSync(shared, "shared-bytes");
  writeFileSync(stagedOnly, "staged-bytes");
  writeFileSync(deletedAndStaged, "deleted-and-staged-bytes");

  const insertAttachment = db.prepare(
    `INSERT INTO chat_attachments (id, session_id, mime_type, filename, byte_size, sha256, rel_path, created_at)
     VALUES (?, ?, 'image/png', 'img.png', 9, 'hash', ?, 1)`,
  );
  insertAttachment.run("att-shared", "sess-att", "blobs/shared");
  insertAttachment.run("att-other", "sess-other", "blobs/shared");
  insertAttachment.run("att-deleted-staged", "sess-att", "blobs/deleted-and-staged");
  const insertStaged = db.prepare(
    `INSERT INTO chat_attachment_staging
       (id, draft_id, owner_id, mime_type, filename, byte_size, sha256, rel_path, created_at, claimed_session_id)
     VALUES (?, 'draft', 'owner', 'image/png', 'img.png', 9, 'hash', ?, 1, ?)`,
  );
  insertStaged.run("staged-shared", "blobs/shared", null);
  insertStaged.run("staged-deleted", "blobs/deleted-and-staged", null);
  insertStaged.run("staged-claimed", "blobs/staged-only", "sess-att");

  store.deleteSessionAttachments("sess-att");

  expect(existsSync(shared)).toBe(true);
  expect(existsSync(deletedAndStaged)).toBe(true);
  expect(existsSync(stagedOnly)).toBe(false);
  expect(
    db
      .prepare("SELECT id FROM chat_attachment_staging ORDER BY id")
      .all()
      .map((row) => row["id"]),
  ).toEqual(["staged-deleted", "staged-shared"]);
  db.close();
});

test("first import passes hasPersistedHistory=false; subsequent resume passes hasPersistedHistory=true and avoids duplicate replay", async () => {
  const db = openDatabase(dataDir);
  seedSession(db, "sess-import");
  const store = new SqliteChatTimelineStore(db, dataDir);
  const seenFlags: boolean[] = [];

  const registration: ChatDriverRegistration = {
    capabilities: {
      steer: false,
      followUp: false,
      approvals: false,
      modelSwitch: false,
      reasoningLevels: false,
    },
    args: () => [],
    create: (launch: ChatDriverStart): ChatDriver => {
      seenFlags.push(launch.hasPersistedHistory === true);
      let closed = false;
      return {
        sessionId: launch.sessionId,
        timeline: launch.timeline,
        get state() {
          return launch.timeline.state;
        },
        get closed() {
          return closed;
        },
        start() {
          if (!launch.hasPersistedHistory) {
            launch.timeline.put({ kind: "user-message", id: "native-1", text: "Imported once" });
            launch.timeline.put({
              kind: "assistant-message",
              id: "native-2",
              text: "Reply once",
              streaming: false,
            });
          }
        },
        stop: async () => {
          if (closed) return;
          closed = true;
          launch.onExit(null);
        },
        send: (text) => {
          const id = `live-${Date.now()}`;
          launch.timeline.put({ kind: "user-message", id, text });
          return { id, outcome: Promise.resolve(null) };
        },
        abort: async () => {},
        respond: () => {},
        setModel: async () => {},
        setReasoning: async () => {},
      };
    },
  };

  const service = new ChatService({
    dataDir,
    timelines: store,
    drivers: { pi: registration },
  });

  await service.launch({
    sessionId: "sess-import",
    kind: "pi",
    command: "pi",
    cwd: dataDir,
    env: {},
    model: null,
    provider: null,
    agentSessionId: "agent-1",
    how: "resume",
    prompt: null,
    onStatus: () => {},
    onExit: () => {},
  });
  expect(seenFlags).toEqual([false]);
  expect(store.history("sess-import").items).toHaveLength(2);

  await service.stop("sess-import");
  expect(service.hasLiveFrontend("sess-import")).toBe(false);

  // Resume again: persisted rows exist, so `hasPersistedHistory` is true and no duplicate import runs.
  await service.launch({
    sessionId: "sess-import",
    kind: "pi",
    command: "pi",
    cwd: dataDir,
    env: {},
    model: null,
    provider: null,
    agentSessionId: "agent-1",
    how: "resume",
    prompt: null,
    onStatus: () => {},
    onExit: () => {},
  });
  expect(seenFlags).toEqual([false, true]);
  expect(store.history("sess-import").items).toHaveLength(2);
  await service.closeAll();
  db.close();
});

test("searches active user, assistant and tool rows and excludes retired rows and deleted sessions", () => {
  const db = openDatabase(dataDir);
  seedSession(db, "sess-live");
  db.prepare(
    `INSERT OR IGNORE INTO tasks (id, project_id, title, branch, workspace_path, owns_worktree, state, created_at)
       VALUES ('task-2', 'proj-1', 'Second', 'main', '/tmp/proj-1', 0, 'active', 1)`,
  ).run();
  db.prepare(
    `INSERT INTO sessions (id, task_id, launch_cwd, kind, agent_session_id, state, created_at, label, launch_spec)
     VALUES ('sess-stopped', 'task-2', '/tmp/proj-1', 'claude', 'agent-2', 'stopped', 1, NULL, NULL)`,
  ).run();
  const store = new SqliteChatTimelineStore(db, dataDir);
  const live = store.getOrCreateRootScope("sess-live");
  const stopped = store.getOrCreateRootScope("sess-stopped");
  store.putItem(live.id, {
    kind: "user-message",
    id: "live-u1",
    text: "Investigate the alpha release notes",
  });
  store.putItem(live.id, {
    kind: "assistant-message",
    id: "live-a1",
    text: "The alpha release notes mention a retry",
    streaming: false,
  });
  store.putItem(live.id, {
    kind: "tool-call",
    id: "live-t1",
    name: "edit",
    arguments: '{"path":"src/alpha.ts"}',
    status: "done",
    output: "ok",
    diff: { path: "src/alpha.ts", text: "--- a\n+++ b" },
  });
  store.putItem(live.id, {
    kind: "reasoning",
    id: "live-r1",
    text: "alpha reasoning is not indexed",
    streaming: false,
  });
  store.putItem(stopped.id, {
    kind: "user-message",
    id: "stopped-u1",
    text: "Answered alpha question in a stopped session",
  });

  const hits = store.search({ query: "alpha" });
  expect(hits.map((hit) => hit.itemId).toSorted()).toEqual([
    "live-a1",
    "live-t1",
    "live-u1",
    "stopped-u1",
  ]);
  expect(hits.find((hit) => hit.itemId === "live-u1")?.snippet).toContain("alpha");
  expect(hits.find((hit) => hit.itemId === "live-t1")?.snippet).toContain("src/alpha.ts");
  expect(store.search({ query: "alpha", projectId: "proj-1" })).toHaveLength(4);
  expect(
    store
      .search({ query: "alpha", taskId: "task-1" })
      .map((hit) => hit.itemId)
      .toSorted(),
  ).toEqual(["live-a1", "live-t1", "live-u1"]);

  expect(store.retireAfter(live.id, 1)).toBe(3);
  expect(
    store
      .search({ query: "alpha" })
      .map((hit) => hit.itemId)
      .toSorted(),
  ).toEqual(["live-u1", "stopped-u1"]);
  expect(store.retireAfter(live.id, 0)).toBe(1);
  expect(store.search({ query: "alpha" }).map((hit) => hit.itemId)).toEqual(["stopped-u1"]);

  db.prepare("DELETE FROM sessions WHERE id = 'sess-stopped'").run();
  expect(store.search({ query: "alpha" })).toEqual([]);
  expect(db.prepare("SELECT count(*) AS n FROM chat_items_fts").get()).toEqual({ n: 0 });
  db.close();
});

test("retireItem removes one named row and leaves its neighbours active", () => {
  const db = openDatabase(dataDir);
  seedSession(db, "sess-retire-one");
  const store = new SqliteChatTimelineStore(db, dataDir);
  const scope = store.getOrCreateRootScope("sess-retire-one");
  store.putItem(scope.id, { kind: "user-message", id: "keep", text: "keep this" });
  store.putItem(scope.id, { kind: "error", id: "retire", text: "stale refusal" });

  expect(store.retireItem(scope.id, "retire")).toBe(true);
  expect(store.retireItem(scope.id, "retire")).toBe(false);
  expect(store.readActiveItems("sess-retire-one").items.map((entry) => entry.item.id)).toEqual([
    "keep",
  ]);
  db.close();
});

test("a query with punctuation or FTS syntax searches literally instead of throwing", () => {
  const db = openDatabase(dataDir);
  seedSession(db, "sess-parse");
  const store = new SqliteChatTimelineStore(db, dataDir);
  const scope = store.getOrCreateRootScope("sess-parse");
  store.putItem(scope.id, {
    kind: "user-message",
    id: "u-1",
    text: "why does foo-bar throw on a:b (unbalanced)?",
  });

  expect(store.search({ query: '"foo-bar" AND (baz OR' })).toEqual([]);
  expect(store.search({ query: "!!! ... ???" })).toEqual([]);
  expect(store.search({ query: "foo-bar" }).map((hit) => hit.itemId)).toEqual(["u-1"]);
  expect(store.search({ query: "a:b" }).map((hit) => hit.itemId)).toEqual(["u-1"]);
  expect(store.search({ query: "(unbalanced)?" }).map((hit) => hit.itemId)).toEqual(["u-1"]);
  // A real FTS operator is a token, never syntax, so a user cannot open a phrase with it.
  expect(store.search({ query: "OR" })).toEqual([]);
  db.close();
});
