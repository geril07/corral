import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { SessionStore } from "../sessions/session-store.ts";
import { openDatabase } from "../storage/database.ts";
import { SqliteChatRunStore } from "./chat-runs.ts";

let dataDir: string;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "corral-chat-runs-"));
});

afterEach(() => rm(dataDir, { recursive: true, force: true }));

function seedSession(db: ReturnType<typeof openDatabase>, sessionId = "s1") {
  db.exec(
    `INSERT INTO projects (id, name, path, default_base_branch) VALUES ('p1', 'repo', '/repo', 'main');
     INSERT INTO tasks (id, project_id, title, branch, workspace_path, owns_worktree, state, created_at)
       VALUES ('t1', 'p1', 'Task', 'main', '/repo', 0, 'active', 1);`,
  );
  const sessions = new SessionStore(db);
  sessions.insert({
    id: sessionId,
    taskId: "t1",
    launchCwd: "/repo",
    kind: "pi",
    view: "chat",
    acpAgentId: null,
    agentSessionId: "native-1",
    state: "running",
    label: null,
    createdAt: 10,
    launch: null,
  });
  return sessions;
}

test("chat_runs tracks ordinals, model updates, failure/retry metadata, and cascades on session delete", () => {
  const db = openDatabase(dataDir);
  const sessions = seedSession(db);
  const runs = new SqliteChatRunStore(db, () => 1000);

  const r1 = runs.ensureInitialRun({
    sessionId: "s1",
    kind: "pi",
    profileId: null,
    model: "stub-1",
    provider: "stub",
    agentSessionId: "native-1",
    launchSpec: { instanceId: null, command: "pi", args: [] },
  });
  expect(r1.ordinal).toBe(1);
  expect(r1.status).toBe("active");

  // In-place model switch persists on the active run.
  runs.updateModel(r1.id, "stub-2", "stub");
  expect(runs.active("s1")).toMatchObject({ id: r1.id, model: "stub-2", provider: "stub" });

  // Provider switch ends run 1 and creates run 2.
  runs.markEnded(r1.id, 2000);
  const r2 = runs.create({
    sessionId: "s1",
    kind: "claude",
    profileId: "work",
    model: "sonnet",
    provider: null,
    agentSessionId: "native-2",
    launchSpec: { instanceId: "work", command: "claude", args: [] },
    handoffMeta: {
      includedItems: 4,
      omittedItems: 0,
      truncated: false,
      charCount: 320,
      budgetChars: 65536,
      switchItemId: "sw-1",
    },
  });
  expect(r2.ordinal).toBe(2);
  expect(runs.list("s1").map((run) => [run.ordinal, run.kind, run.status])).toEqual([
    [1, "pi", "ended"],
    [2, "claude", "active"],
  ]);

  // Post-cutover failure records failed status and pending retry text; retry restores active.
  runs.markFailed(r2.id, {
    includedItems: 4,
    omittedItems: 0,
    truncated: false,
    charCount: 320,
    budgetChars: 65536,
    switchItemId: "sw-1",
    pendingText: "Continue here",
    error: "spawn failed",
  });
  expect(runs.active("s1")).toBeUndefined();
  expect(runs.latest("s1")).toMatchObject({
    id: r2.id,
    status: "failed",
    handoffMeta: { pendingText: "Continue here", error: "spawn failed" },
  });

  runs.markActive(r2.id, {
    includedItems: 4,
    omittedItems: 0,
    truncated: false,
    charCount: 320,
    budgetChars: 65536,
    switchItemId: "sw-1",
  });
  expect(runs.active("s1")).toMatchObject({ id: r2.id, status: "active" });

  // Deleting the session cascades all chat_runs rows.
  sessions.delete("s1");
  expect(runs.list("s1")).toEqual([]);
  db.close();
});
