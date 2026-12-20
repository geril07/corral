import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import type { ChatItem } from "@corral/protocol/chat";
import type { ReviewCommentRecord } from "@corral/protocol/composer-context";
import { openDatabase } from "../storage/database.ts";
import { DEFAULT_ITEM_BUDGET_BYTES, enforceItemBudget } from "./chat-budget.ts";
import { buildChatHandoff } from "./chat-handoff.ts";
import { renderChatHistoryRead } from "./chat-history-read.ts";
import { SqliteChatTimelineStore } from "./chat-timeline-store.ts";
import { SqliteChatChoices } from "./sqlite-chat-choices.ts";
import { ChatTimeline } from "./timeline.ts";

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function seedSession(db: ReturnType<typeof openDatabase>, sessionId = "sess-1"): void {
  db.prepare(
    `INSERT OR IGNORE INTO tasks (id, project_id, title, title_source, workspace_path, owns_worktree, state, created_at)
     VALUES ('task-1', NULL, 'Test', 'user', '/tmp/test', 0, 'active', 1)`,
  ).run();
  db.prepare(
    `INSERT INTO sessions (id, task_id, kind, state, created_at)
     VALUES (?, 'task-1', 'pi', 'running', 1)`,
  ).run(sessionId);
}

const SAMPLE_COMMENT: ReviewCommentRecord = {
  id: "rc_1",
  path: "apps/web/src/modules/chat/chat-items.tsx",
  source: "file",
  scope: "selection",
  section: "File comment",
  comment: "Render quotes as compact cards.",
  excerpt: "export function ChatItems() {}",
  fenceLanguage: "tsx",
  startLine: 12,
  endLine: 18,
};

test("chat_items persists canonical reviewComments across cold-open history, rewind, and fork copy", () => {
  const dir = tempDir("corral-rc-store-");
  const db = openDatabase(dir);
  try {
    seedSession(db, "sess-1");
    seedSession(db, "sess-fork");
    const store = new SqliteChatTimelineStore(db, dir);
    const scope = store.getOrCreateRootScope("sess-1");
    const timeline = new ChatTimeline({ startAt: 0, store, scopeId: scope.id, epoch: scope.epoch });

    const canonical =
      "Please check [chat-items.tsx · L12–18](corral-context://v1/review-comment/rc_1)";
    timeline.put({
      kind: "user-message",
      id: "u-1",
      text: canonical,
      reviewComments: [SAMPLE_COMMENT],
    });
    timeline.put({
      kind: "assistant-message",
      id: "a-1",
      text: "Done!",
      streaming: false,
    });

    // Cold-open via chat.history preserves canonical text + reviewComments, never <corral_context>.
    const page = store.history("sess-1");
    expect(page.items).toHaveLength(2);
    const storedUser = page.items[0]?.item;
    expect(storedUser).toMatchObject({
      kind: "user-message",
      id: "u-1",
      text: canonical,
      reviewComments: [SAMPLE_COMMENT],
    });
    expect(storedUser?.kind === "user-message" && storedUser.text).not.toContain("<corral_context");

    // Fork copy preserves reviewComments on copied user-message rows.
    const forkScope = store.getOrCreateRootScope("sess-fork");
    for (const entry of store.allActiveItems("sess-1")) {
      store.putItem(forkScope.id, entry.item);
    }
    const forkPage = store.history("sess-fork");
    expect(forkPage.items[0]?.item).toMatchObject({
      kind: "user-message",
      reviewComments: [SAMPLE_COMMENT],
    });

    // Rewind restores text, attachments, and reviewComments.
    const rewound = store.rewindBefore(
      { sessionId: "sess-1", itemId: "u-1", epoch: scope.epoch },
      () => undefined,
    );
    expect(rewound.restored).toEqual({
      text: canonical,
      attachments: [],
      reviewComments: [SAMPLE_COMMENT],
    });
  } finally {
    db.close();
  }
});

test("chat_queue persists reviewComments across DB reopen and editQueued updates them", () => {
  const dir = tempDir("corral-rc-queue-");
  const db1 = openDatabase(dir);
  try {
    seedSession(db1, "sess-1");
    const choices1 = new SqliteChatChoices(db1);
    choices1.enqueue("sess-1", {
      id: "queued:1",
      text: "Apply [chat-items.tsx · L12–18](corral-context://v1/review-comment/rc_1)",
      reviewComments: [SAMPLE_COMMENT],
      selection: null,
      status: "queued",
      revision: 1,
    });

    const editedComment: ReviewCommentRecord = {
      ...SAMPLE_COMMENT,
      comment: "Updated feedback text.",
    };
    const updated = choices1.updateQueued("sess-1", "queued:1", {
      text: "Updated [chat-items.tsx · L12–18](corral-context://v1/review-comment/rc_1)",
      reviewComments: [editedComment],
    });
    expect(updated?.revision).toBe(2);
    expect(updated?.reviewComments).toEqual([editedComment]);
  } finally {
    db1.close();
  }

  // Reopen the SQLite database to simulate a server restart.
  const db2 = openDatabase(dir);
  try {
    const choices2 = new SqliteChatChoices(db2);
    const rows = choices2.queue("sess-1");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("undelivered");
    expect(rows[0]?.reviewComments).toEqual([
      { ...SAMPLE_COMMENT, comment: "Updated feedback text." },
    ]);
  } finally {
    db2.close();
  }
});

test("enforceItemBudget bounds reviewComments count and total byte size idempotently", () => {
  const oversized: ChatItem = {
    kind: "user-message",
    id: "u-big",
    text: "Fix these",
    reviewComments: Array.from({ length: 60 }, (_, idx) => ({
      ...SAMPLE_COMMENT,
      id: `rc_${idx}`,
      excerpt: "x".repeat(12_000),
    })),
  };

  const once = enforceItemBudget(oversized);
  if (once.kind !== "user-message") throw new Error("expected user-message");
  expect(once.reviewComments).toHaveLength(50);
  const totalBytes =
    Buffer.byteLength(once.text, "utf8") +
    (once.reviewComments ?? []).reduce(
      (sum, c) => sum + Buffer.byteLength(c.comment, "utf8") + Buffer.byteLength(c.excerpt, "utf8"),
      0,
    );
  expect(totalBytes).toBeLessThanOrEqual(DEFAULT_ITEM_BUDGET_BYTES);
  const twice = enforceItemBudget(once);
  expect(twice).toEqual(once);
});

test("buildChatHandoff and renderChatHistoryRead project reviewComments and redact secrets", () => {
  const secretComment: ReviewCommentRecord = {
    ...SAMPLE_COMMENT,
    comment: "Remove hardcoded token sk-ant-1234567890abcdefghij here.",
  };
  const item: ChatItem = {
    kind: "user-message",
    id: "u-rc",
    text: "Please fix [chat-items.tsx · L12–18](corral-context://v1/review-comment/rc_1)",
    reviewComments: [secretComment],
  };

  const handoff = buildChatHandoff({
    items: [item],
    fromKind: "claude",
    toKind: "pi",
  });
  expect(handoff.text).toContain("[Review comment: chat-items.tsx · L12–18; ref=rc_1]");
  expect(handoff.text).toContain('<corral_context version="1">');
  expect(handoff.text).toContain("[REDACTED]");
  expect(handoff.text).not.toContain("sk-ant-1234567890abcdefghij");

  const read = renderChatHistoryRead({ items: [{ seq: 1, item }], hasMore: false });
  expect(read.items[0]?.text).toContain("[Review comment: chat-items.tsx · L12–18; ref=rc_1]");
  expect(read.items[0]?.text).toContain('<corral_context version="1">');
  expect(read.items[0]?.text).toContain("[REDACTED]");
  expect(read.items[0]?.text).not.toContain("sk-ant-1234567890abcdefghij");
});

test("SqliteChatChoices safely recovers from corrupted chat_queue.context_json on read", () => {
  const dir = tempDir("corral-rc-corrupt-");
  const db = openDatabase(dir);
  try {
    seedSession(db, "sess-1");
    db.prepare(
      `INSERT INTO chat_queue (id, session_id, text, context_json, status, created_at, position, revision)
       VALUES (?, 'sess-1', ?, ?, 'undelivered', 100, 1, 1)`,
    ).run("queued:bad-json", "Keep my text despite bad json", "{not-valid-json");
    db.prepare(
      `INSERT INTO chat_queue (id, session_id, text, context_json, status, created_at, position, revision)
       VALUES (?, 'sess-1', ?, ?, 'undelivered', 101, 2, 1)`,
    ).run("queued:bad-schema", "Keep my text despite bad schema", JSON.stringify([{ bad: true }]));

    const choices = new SqliteChatChoices(db);
    const rows = choices.queue("sess-1");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      id: "queued:bad-json",
      text: "Keep my text despite bad json",
    });
    expect(rows[0]?.reviewComments).toBeUndefined();
    expect(rows[1]).toMatchObject({
      id: "queued:bad-schema",
      text: "Keep my text despite bad schema",
    });
    expect(rows[1]?.reviewComments).toBeUndefined();
  } finally {
    db.close();
  }
});
