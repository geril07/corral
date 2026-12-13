import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { openDatabase } from "../storage/database.ts";
import { ChatService } from "./chat-service.ts";
import type { ChatDriver } from "./chat-driver.ts";
import { SqliteChatTimelineStore } from "./chat-timeline-store.ts";
import { SqliteChatSubagentHost } from "./subagent-host.ts";
import { ChatTimeline } from "./timeline.ts";

let dataDir: string;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "corral-subagents-"));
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
     VALUES (?, 'task-1', '/tmp/proj-1', 'claude', 'agent-1', 'stopped', 1, NULL, NULL)`,
  ).run(sessionId);
}

/** A service whose driver can never start: every read here must come from SQLite alone. */
function coldService(store: SqliteChatTimelineStore, onStart: () => void): ChatService {
  return new ChatService({
    dataDir,
    timelines: store,
    drivers: {
      claude: {
        capabilities: {
          steer: true,
          followUp: true,
          approvals: true,
          modelSwitch: true,
          reasoningLevels: true,
        },
        args: () => [],
        create: (): ChatDriver => {
          onStart();
          throw new Error("a cold subagent read must not launch a driver");
        },
      },
    },
  });
}

const subject = {
  sessionId: "sess-1",
  kind: "claude" as const,
  view: "chat" as const,
  state: "stopped" as const,
};

test("child scopes persist with their descriptors and items, nested parents included", async () => {
  const db1 = openDatabase(dataDir);
  seedSession(db1, "sess-1");
  const store1 = new SqliteChatTimelineStore(db1, dataDir);
  const root = store1.getOrCreateRootScope("sess-1");
  const rootTimeline = new ChatTimeline({ scopeId: root.id, epoch: root.epoch, store: store1 });
  const host = new SqliteChatSubagentHost({
    sessionId: "sess-1",
    store: store1,
    root: rootTimeline,
    runId: "run-1",
    now: () => 1000,
  });
  const first = host.open({
    id: "toolu_1",
    kind: "claude",
    toolCallId: "toolu_1",
    title: "Explore the repository",
    status: "running",
  });
  first.put({ kind: "assistant-message", id: "sub-a", text: "Found it", streaming: false });
  host.update("toolu_1", { status: "completed" });
  host.finish("toolu_1", "completed");
  expect(rootTimeline.snapshot().items).toMatchObject([
    { item: { kind: "subagent-result", endedAt: 1000, resultPreview: "Found it" } },
  ]);
  host.open({
    id: "toolu_2",
    parentSubagentId: "toolu_1",
    kind: "claude",
    toolCallId: "toolu_2",
    title: "Nested check",
    status: "running",
  });
  expect(rootTimeline.snapshot().subagents.map((entry) => entry.id)).toEqual([
    "toolu_1",
    "toolu_2",
  ]);

  // A live child watch starts from that scope's own tail page.
  const watch = host.watch("toolu_1", undefined, undefined);
  if (watch === undefined) throw new Error("the child timeline should be live");
  const snapshot = await watch.next();
  expect(snapshot.value).toMatchObject({
    type: "snapshot",
    snapshot: { items: [{ item: { kind: "assistant-message", text: "Found it" } }] },
  });
  await watch.return(undefined);
  db1.close();

  let starts = 0;
  const db2 = openDatabase(dataDir);
  const store2 = new SqliteChatTimelineStore(db2, dataDir);
  const service = coldService(store2, () => {
    starts += 1;
  });
  expect(service.history(subject, {}).items).toMatchObject([
    {
      item: {
        kind: "subagent-result",
        status: "completed",
        endedAt: 1000,
        resultPreview: "Found it",
      },
    },
  ]);
  const listed = service.subagents(subject);
  expect(starts).toBe(0);
  expect(listed.subagents.map((entry) => entry.id)).toEqual(["toolu_1", "toolu_2"]);
  expect(listed.subagents[1]).toMatchObject({
    parentSubagentId: "toolu_1",
    status: "running",
    kind: "claude",
  });
  expect(listed.subagents[0]).toMatchObject({
    status: "completed",
    title: "Explore the repository",
  });

  const page = service.history(subject, { subagentId: "toolu_1" });
  expect(starts).toBe(0);
  expect(page.items.map((entry) => entry.item)).toMatchObject([
    { kind: "assistant-message", text: "Found it" },
  ]);

  // The session's cascade owns both the child scope and its items.
  db2.prepare("DELETE FROM sessions WHERE id = ?").run("sess-1");
  expect(
    db2.prepare("SELECT COUNT(*) AS count FROM chat_scopes WHERE session_id = ?").get("sess-1"),
  ).toEqual({ count: 0 });
  expect(db2.prepare("SELECT COUNT(*) AS count FROM chat_items").get()).toEqual({ count: 0 });
  db2.close();
});

test("a main snapshot lists the child descriptors after a live frontend wrote them", async () => {
  const db = openDatabase(dataDir);
  seedSession(db, "sess-1");
  const store = new SqliteChatTimelineStore(db, dataDir);
  const root = store.getOrCreateRootScope("sess-1");
  const rootTimeline = new ChatTimeline({ scopeId: root.id, epoch: root.epoch, store });
  const host = new SqliteChatSubagentHost({
    sessionId: "sess-1",
    store,
    root: rootTimeline,
    runId: null,
  });
  host.open({ id: "toolu_1", kind: "claude", title: "Look", status: "running" });
  expect(rootTimeline.snapshot().subagents).toMatchObject([
    { id: "toolu_1", status: "running", title: "Look" },
  ]);
  db.close();
});
