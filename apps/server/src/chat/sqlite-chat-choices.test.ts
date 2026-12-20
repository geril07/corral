import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { modelKey, modelScopeKey } from "@corral/protocol/models";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { openDatabase } from "../storage/database.ts";
import { SqliteChatChoices } from "./sqlite-chat-choices.ts";

let dataDir: string;
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "corral-chat-choices-"));
});
afterEach(() => rm(dataDir, { recursive: true, force: true }));

/** A session row the queue's foreign key accepts. */
function seedSession(db: DatabaseSync): string {
  db.exec(
    `INSERT INTO projects (id, name, path, default_base_branch) VALUES ('p', 'p', '/p', 'main');
     INSERT INTO tasks (id, project_id, title, workspace_path, owns_worktree, state, created_at)
       VALUES ('t', 'p', 't', '/p', 0, 'active', 1);
     INSERT INTO sessions (id, task_id, kind, state, created_at)
       VALUES ('s', 't', 'pi', 'running', 1);`,
  );
  return "s";
}

function insertQueue(
  db: DatabaseSync,
  sessionId: string,
  id: string,
  text: string,
  selection: string | null,
  status: string,
): void {
  db.prepare(
    `INSERT INTO chat_queue (id, session_id, text, selection, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, sessionId, text, selection, status, 1);
}

const SELECTION = JSON.stringify({
  kind: "pi",
  profileId: null,
  profileRevision: null,
  model: { provider: "stub", id: "stub-1" },
  level: null,
});

test("opening the store turns an interrupted attempt uncertain and a waiting one undelivered", () => {
  const db = openDatabase(dataDir);
  try {
    const sessionId = seedSession(db);
    insertQueue(db, sessionId, "queued:sending", "may have run", SELECTION, "sending");
    insertQueue(
      db,
      sessionId,
      "queued:accepted",
      "accepted, boundary unknown",
      SELECTION,
      "accepted",
    );
    insertQueue(db, sessionId, "queued:waiting", "never started", SELECTION, "queued");

    const choices = new SqliteChatChoices(db);

    expect(choices.queue(sessionId)).toMatchObject([
      { id: "queued:sending", status: "uncertain" },
      { id: "queued:accepted", status: "boundary-unknown" },
      { id: "queued:waiting", status: "undelivered" },
    ]);
  } finally {
    db.close();
  }
});

test("a queue row whose captured selection no longer parses is kept as text but never runnable", () => {
  const db = openDatabase(dataDir);
  try {
    const sessionId = seedSession(db);
    // Written after the store opened, so the constructor's recovery cannot mask the read.
    const choices = new SqliteChatChoices(db);
    insertQueue(db, sessionId, "queued:broken", "a message the user wrote", "{not json", "queued");
    insertQueue(
      db,
      sessionId,
      "queued:wrong-shape",
      "another message",
      JSON.stringify({ model: "stub-1" }),
      "queued",
    );

    expect(choices.queue(sessionId)).toMatchObject([
      {
        id: "queued:broken",
        text: "a message the user wrote",
        selection: null,
        status: "undelivered",
      },
      {
        id: "queued:wrong-shape",
        text: "another message",
        selection: null,
        status: "undelivered",
      },
    ]);
  } finally {
    db.close();
  }
});

test("a row without a captured selection is a message that still runs on the driver's confirmed one", () => {
  const db = openDatabase(dataDir);
  try {
    const sessionId = seedSession(db);
    const choices = new SqliteChatChoices(db);
    insertQueue(db, sessionId, "queued:no-choice", "plain", null, "queued");

    expect(choices.queue(sessionId)).toMatchObject([
      { id: "queued:no-choice", text: "plain", selection: null, status: "queued" },
    ]);
  } finally {
    db.close();
  }
});

test("a thinking row without native confirmation is kept but never applied", () => {
  const db = openDatabase(dataDir);
  try {
    const scope = { kind: "pi" as const, profileId: null };
    const model = { provider: "stub", id: "stub-1" };
    db.prepare(
      `INSERT INTO chat_thinking_memory (scope, model, level, updated_at) VALUES (?, ?, ?, ?)`,
    ).run(modelScopeKey(scope), modelKey(model), "high", 1);

    const choices = new SqliteChatChoices(db);
    // The draft's row predates provenance: it is data, not the agent's confirmation.
    expect(choices.rememberedLevel(scope, model)).toBeNull();
    expect(
      db
        .prepare("SELECT level FROM chat_thinking_memory WHERE scope = ?")
        .get(modelScopeKey(scope)),
    ).toMatchObject({ level: "high" });

    choices.rememberLevel(scope, model, "low");
    expect(choices.rememberedLevel(scope, model)).toBe("low");
  } finally {
    db.close();
  }
});

test("a confirmed OpenCode variant is stored apart from a level, including explicit Default", () => {
  const db = openDatabase(dataDir);
  try {
    const scope = { kind: "opencode" as const, profileId: null };
    const model = { provider: "stub", id: "stub-1" };
    const choices = new SqliteChatChoices(db);

    choices.rememberVariant(scope, model, { kind: "named", name: "high" });
    expect(choices.rememberedChoice(scope, model)).toEqual({
      level: null,
      variant: { kind: "named", name: "high" },
    });

    choices.rememberVariant(scope, model, { kind: "default" });
    expect(choices.rememberedChoice(scope, model)).toEqual({
      level: null,
      variant: { kind: "default" },
    });
    // An explicit Default is not read back as a thinking level or an absent row.
    expect(choices.rememberedLevel(scope, model)).toBeNull();
  } finally {
    db.close();
  }
});

test("model selection memory is durable, complete and clears an explicit level on Default", () => {
  const db = openDatabase(dataDir);
  try {
    const choices = new SqliteChatChoices(db);
    expect(choices.lastModelSelection()).toBeNull();
    const target = {
      kind: "pi" as const,
      profileId: "work",
      profileRevision: "rev-1",
      model: { provider: "stub", id: "stub-2" },
    };
    choices.rememberModelSelection(target);
    expect(new SqliteChatChoices(db).lastModelSelection()).toEqual(target);

    const scope = { kind: "pi" as const, profileId: "work" };
    const model = { provider: "stub", id: "stub-2" };
    choices.rememberLevel(scope, model, "high");
    expect(new SqliteChatChoices(db).rememberedChoice(scope, model)).toEqual({
      level: "high",
      variant: null,
    });
    choices.clearRememberedChoice(scope, model);
    expect(new SqliteChatChoices(db).rememberedChoice(scope, model)).toEqual({
      level: null,
      variant: null,
    });
    // A different profile or model keeps its own preference.
    choices.rememberLevel({ kind: "pi", profileId: "personal" }, model, "low");
    choices.clearRememberedChoice(scope, model);
    expect(
      new SqliteChatChoices(db).rememberedChoice({ kind: "pi", profileId: "personal" }, model),
    ).toEqual({ level: "low", variant: null });
  } finally {
    db.close();
  }
});

test("model selection memory reserves durable sequences and rejects stale completions across reopen", async () => {
  const targetA = {
    kind: "pi" as const,
    profileId: null,
    profileRevision: null,
    model: { provider: "stub", id: "stub-1" },
  };
  const targetB = {
    ...targetA,
    model: { provider: "stub", id: "stub-2" },
  };
  let db = openDatabase(dataDir);
  try {
    const choices = new SqliteChatChoices(db);
    const first = choices.reserveModelSelectionSequence();
    const second = choices.reserveModelSelectionSequence();
    expect(second).toBeGreaterThan(first);
    expect(choices.lastModelSelection()).toBeNull();
    // An abandoned newer reservation does not block an older accepted selection from committing.
    expect(choices.rememberModelSelection(targetA, first)).toBe(true);
    expect(choices.lastModelSelection()).toEqual(targetA);
    expect(choices.rememberModelSelection(targetB, second)).toBe(true);
    expect(choices.lastModelSelection()).toEqual(targetB);
    expect(choices.lastModelSelectionSequence()).toBe(second);
    // A late completion is stale once a newer selection has committed.
    expect(choices.rememberModelSelection(targetA, first)).toBe(false);
    expect(choices.rememberModelSelection(targetB, second)).toBe(false);
    db.close();

    db = openDatabase(dataDir);
    const resumed = new SqliteChatChoices(db);
    expect(resumed.lastModelSelection()).toEqual(targetB);
    expect(resumed.lastModelSelectionSequence()).toBe(second);
    const third = resumed.reserveModelSelectionSequence();
    expect(third).toBeGreaterThan(second);
    expect(resumed.rememberModelSelection(targetA, first)).toBe(false);
    expect(resumed.rememberModelSelection(targetB, second)).toBe(false);
    expect(resumed.rememberModelSelection(targetA, third)).toBe(true);
    expect(resumed.lastModelSelection()).toEqual(targetA);
    expect(resumed.lastModelSelectionSequence()).toBe(third);
  } finally {
    try {
      db.close();
    } catch {
      // Already closed on the successful reopen path.
    }
  }
});

test("a configured ACP entry's thinking preference is separate from another entry's", () => {
  const db = openDatabase(dataDir);
  try {
    const choices = new SqliteChatChoices(db);
    const model = { provider: null, id: "acp-model" };
    choices.rememberLevel({ kind: "acp", profileId: null, acpAgentId: "one" }, model, "high");
    expect(
      choices.rememberedChoice({ kind: "acp", profileId: null, acpAgentId: "two" }, model),
    ).toEqual({ level: null, variant: null });
    expect(
      new SqliteChatChoices(db).rememberedChoice(
        { kind: "acp", profileId: null, acpAgentId: "one" },
        model,
      ),
    ).toEqual({ level: "high", variant: null });
  } finally {
    db.close();
  }
});

test("a staged provider target is durable and cleared only explicitly", () => {
  const db = openDatabase(dataDir);
  try {
    const sessionId = seedSession(db);
    const choices = new SqliteChatChoices(db);
    const target = {
      kind: "claude" as const,
      profileId: "instance-1",
      profileRevision: "rev-2",
      model: { provider: null, id: "claude-model" },
      level: null,
    };
    choices.setStagedSwitch(sessionId, target);

    // A second store on the same database is what a restarted server reads.
    expect(new SqliteChatChoices(db).stagedSwitch(sessionId)).toEqual(target);

    choices.clearStagedSwitch(sessionId);
    expect(new SqliteChatChoices(db).stagedSwitch(sessionId)).toBeNull();
  } finally {
    db.close();
  }
});

test("a queue row with an unknown legacy acceptance time gets a numeric timestamp", () => {
  const db = openDatabase(dataDir);
  try {
    const sessionId = seedSession(db);
    const choices = new SqliteChatChoices(db);
    insertQueue(db, sessionId, "queued:legacy", "old row", null, "queued");
    db.prepare("UPDATE chat_queue SET created_at = -1 WHERE id = ?").run("queued:legacy");
    const before = Date.now();
    const row = choices.queue(sessionId).find((entry) => entry.id === "queued:legacy");
    expect(row?.acceptedAt).toEqual(expect.any(Number));
    expect(row?.acceptedAt).toBeGreaterThanOrEqual(before);
    expect(row?.acceptedAt).toBeLessThanOrEqual(Date.now());

    choices.enqueue(sessionId, {
      id: "queued:new",
      text: "new row",
      selection: null,
      status: "queued",
    });
    const created = choices.queue(sessionId).find((entry) => entry.id === "queued:new");
    expect(created?.acceptedAt).toEqual(expect.any(Number));
  } finally {
    db.close();
  }
});

test("a queued message keeps its attachment ids across the store", () => {
  const db = openDatabase(dataDir);
  try {
    const sessionId = seedSession(db);
    const choices = new SqliteChatChoices(db);
    choices.enqueue(sessionId, {
      id: "queued:attachments",
      acceptedAt: 1234,
      text: "see this",
      attachmentIds: ["att-1", "att-2"],
      selection: null,
      status: "queued",
    });
    expect(choices.queue(sessionId)).toMatchObject([
      { id: "queued:attachments", acceptedAt: 1234, attachmentIds: ["att-1", "att-2"] },
    ]);
  } finally {
    db.close();
  }
});

test("updateQueued increments revision in place and moveQueuedFirst reorders by position", () => {
  const db = openDatabase(dataDir);
  try {
    const sessionId = seedSession(db);
    const choices = new SqliteChatChoices(db);
    const selection = {
      kind: "pi" as const,
      profileId: null,
      profileRevision: null,
      model: { provider: "anthropic", id: "claude-sonnet" },
      level: "high",
    };
    choices.enqueue(sessionId, {
      id: "queued:1",
      acceptedAt: 100,
      text: "first",
      selection,
      status: "queued",
    });
    choices.enqueue(sessionId, {
      id: "queued:2",
      acceptedAt: 200,
      text: "second",
      attachmentIds: ["att-1"],
      selection,
      status: "queued",
    });
    choices.enqueue(sessionId, {
      id: "queued:3",
      acceptedAt: 300,
      text: "third",
      selection,
      status: "queued",
    });

    const updated = choices.updateQueued(sessionId, "queued:2", {
      text: "second edited",
      attachmentIds: ["att-1", "att-2"],
    });
    expect(updated).toMatchObject({
      id: "queued:2",
      text: "second edited",
      attachmentIds: ["att-1", "att-2"],
      acceptedAt: 200,
      revision: 2,
      selection,
      status: "queued",
    });
    expect(choices.queue(sessionId).map((entry) => entry.id)).toEqual([
      "queued:1",
      "queued:2",
      "queued:3",
    ]);

    expect(choices.moveQueuedFirst(sessionId, "queued:3")).toBe(true);
    expect(choices.queue(sessionId).map((entry) => entry.id)).toEqual([
      "queued:3",
      "queued:1",
      "queued:2",
    ]);
    expect(choices.moveQueuedFirst(sessionId, "queued:missing")).toBe(false);
  } finally {
    db.close();
  }
});
