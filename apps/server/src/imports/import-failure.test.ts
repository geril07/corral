import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { writeClaudeTranscript } from "../../test/claude-transcripts.ts";
import { FakeClaudeSdk } from "../../test/fake-agents/fake-claude-sdk.ts";
import { useFakeAgents } from "../../test/fake-agents.ts";
import { addProject } from "../../test/project-fixture.ts";
import { runGit } from "../../test/git-repo.ts";
import { useServer, within } from "../../test/server-fixture.ts";
import { ImportBindingStore } from "./binding-store.ts";
import { openDatabase } from "../storage/database.ts";
import { SessionStore } from "../sessions/session-store.ts";
import { TaskStore } from "../tasks/task-store.ts";
import { expect, test, vi } from "vite-plus/test";
import type { ChatDriver, ChatDriverLaunch, ChatDriverRegistration } from "../chat/chat-driver.ts";

interface ScriptState {
  mode: "crash" | "slow" | "ok";
  written: boolean;
  release: (() => void) | undefined;
}

const state: ScriptState = {
  mode: "crash",
  written: false,
  release: undefined,
};

class ScriptedImportDriver implements ChatDriver {
  readonly sessionId: string;
  readonly timeline: ChatDriverLaunch["timeline"];
  readonly #launch: ChatDriverLaunch;
  readonly #ready = Promise.withResolvers<void>();
  #closed = false;

  constructor(launch: ChatDriverLaunch) {
    this.#launch = launch;
    this.sessionId = launch.sessionId;
    this.timeline = launch.timeline;
    void this.#ready.promise.catch(() => undefined);
  }

  get state() {
    return this.timeline.state;
  }
  get closed(): boolean {
    return this.#closed;
  }
  start(): void {
    this.timeline.put({ kind: "user-message", id: "imported-user", text: "earlier question" });
    state.written = true;
    if (state.mode === "crash") {
      this.#closed = true;
      this.#launch.onExit("the fake driver crashed mid-replay");
      this.#ready.reject(new Error("the fake driver crashed mid-replay"));
      return;
    }
    if (state.mode === "slow") {
      state.release = () => {
        this.timeline.put({
          kind: "assistant-message",
          id: "imported-answer",
          text: "earlier answer",
          streaming: false,
        });
        this.#ready.resolve();
      };
      return;
    }
    this.timeline.put({
      kind: "assistant-message",
      id: "imported-answer",
      text: "earlier answer",
      streaming: false,
    });
    this.#ready.resolve();
  }
  whenReady(): Promise<void> {
    return this.#ready.promise;
  }
  async stop(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#ready.reject(new Error("stopped"));
  }
  send(): never {
    throw new Error("not used");
  }
  abort(): Promise<void> {
    return Promise.resolve();
  }
  respond(): void {}
  setModel(): Promise<void> {
    return Promise.resolve();
  }
  setReasoning(): Promise<void> {
    return Promise.resolve();
  }
}

const registration: ChatDriverRegistration = {
  capabilities: {
    steer: false,
    followUp: false,
    approvals: false,
    modelSwitch: false,
    reasoningLevels: false,
  },
  args: () => [],
  create: (launch) => new ScriptedImportDriver(launch),
};
const sdk = new FakeClaudeSdk();
const server = useServer({
  claudeSdk: sdk,
  chat: { drivers: { claude: registration } },
});
const agents = useFakeAgents();
vi.setConfig({ testTimeout: 20_000 });

function scenario(id: string, repo: string) {
  sdk.sessions = [{ sessionId: id, summary: "Crash replay", lastModified: Date.now(), cwd: repo }];
  writeClaudeTranscript(agents.claudeConfigDir, repo, id);
}

test("a driver that exits mid-replay publishes no task or searchable rows, and a retry imports once", async () => {
  const { project, repo } = await addProject(server, "crash-import");
  const id = randomUUID();
  scenario(id, repo);
  const api = await server.rpc();
  const listed = await api.sessions.importCandidates({
    projectId: project.id,
    source: { kind: "claude" },
  });
  const key = listed.candidates[0]!.candidateKey;
  state.mode = "crash";
  await expect(
    api.tasks.importSession({
      projectId: project.id,
      source: { kind: "claude" },
      candidateKey: key,
    }),
  ).rejects.toMatchObject({ code: "IMPORT_HISTORY_UNREADABLE" });
  const tasks = await api.tasks.watch();
  expect((await within(tasks.next(), "tasks after failed import")).value).toEqual([]);
  await tasks.return?.();
  expect((await api.chat.search({ query: "earlier" })).results).toEqual([]);

  state.mode = "ok";
  const retried = await api.tasks.importSession({
    projectId: project.id,
    source: { kind: "claude" },
    candidateKey: key,
  });
  expect(retried.status).toBe("created");
  const history = await api.chat.history({ sessionId: retried.session.id });
  expect(history.items).toHaveLength(2);
});

test("partial history stays out of chat.search until the import publishes", async () => {
  const { project, repo } = await addProject(server, "slow-import");
  const id = randomUUID();
  scenario(id, repo);
  const api = await server.rpc();
  const listed = await api.sessions.importCandidates({
    projectId: project.id,
    source: { kind: "claude" },
  });
  state.mode = "slow";
  state.written = false;
  state.release = undefined;
  const importing = api.tasks.importSession({
    projectId: project.id,
    source: { kind: "claude" },
    candidateKey: listed.candidates[0]!.candidateKey,
  });
  const deadline = Date.now() + 5000;
  while (!state.written && Date.now() < deadline)
    await new Promise((settle) => setTimeout(settle, 10));
  expect(state.written).toBe(true);
  const mid = await api.tasks.watch();
  const midTasks = (await within(mid.next(), "tasks during import")).value as Array<{ id: string }>;
  await mid.return?.();
  expect(midTasks).toEqual([]);
  const during = await api.sessions.importCandidates({
    projectId: project.id,
    source: { kind: "claude" },
  });
  expect(during.candidates[0]?.availability).toEqual({ status: "busy" });
  expect((await api.chat.search({ query: "earlier" })).results).toEqual([]);
  const release = state.release as unknown as (() => void) | undefined;
  release?.();
  const imported = await importing;
  expect(imported.status).toBe("created");
  expect((await api.chat.search({ query: "earlier" })).results.length).toBeGreaterThan(0);
});

test("startup recovery drops a task and binding left preparing by a crash", async () => {
  const { project } = await addProject(server, "recover-import");
  const db = openDatabase(server.dataDir);
  try {
    const taskId = "pending-task";
    const sessionId = "pending-session";
    const tasks = new TaskStore(db);
    const sessions = new SessionStore(db);
    tasks.insert({
      id: taskId,
      projectId: project.id,
      title: "Interrupted import",
      titleSource: "generated",
      prompt: null,
      primarySessionId: null,
      branch: "main",
      workspacePath: project.path,
      workspaceRevision: 0,
      ownsWorktree: false,
      state: "active",
      seenAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      createdAt: Date.now(),
    });
    tasks.markPendingImport(taskId);
    sessions.insert({
      id: sessionId,
      taskId,
      launchCwd: project.path,
      kind: "claude",
      view: "chat",
      agentSessionId: randomUUID(),
      state: "stopped",
      label: null,
      createdAt: Date.now(),
      launch: null,
      acpAgentId: null,
    });
    sessions.markPendingImport(sessionId);
    tasks.setPrimarySession(taskId, sessionId);
    new ImportBindingStore(db).insert({
      taskId,
      sessionId,
      runId: null,
      projectId: project.id,
      kind: "claude",
      acpAgentId: "",
      storeKey: "store",
      agentSessionId: "native",
      launchCwd: project.path,
      workspacePath: project.path,
      view: "chat",
      createdAt: Date.now(),
    });
  } finally {
    db.close();
  }
  await server.restart();
  const api = await server.rpc();
  const tasks = await api.tasks.watch();
  expect((await within(tasks.next(), "recovered tasks")).value).toEqual([]);
  await tasks.return?.();
  const check = openDatabase(server.dataDir);
  try {
    expect(check.prepare("SELECT COUNT(*) AS n FROM import_bindings").get()).toMatchObject({
      n: 0,
    });
  } finally {
    check.close();
  }
});

test("a worktree conflict found at publication cleans the hidden import", async () => {
  const { project, repo } = await addProject(server, "publish-recheck");
  const worktree = join(server.scratchDir, "publish-worktree");
  runGit(repo, "worktree", "add", worktree, "-b", "publish-recheck-branch");
  const id = randomUUID();
  sdk.sessions = [
    { sessionId: id, summary: "Publication conflict", lastModified: Date.now(), cwd: worktree },
  ];
  writeClaudeTranscript(agents.claudeConfigDir, worktree, id);
  const api = await server.rpc();
  const listed = await api.sessions.importCandidates({
    projectId: project.id,
    source: { kind: "claude" },
  });
  state.mode = "slow";
  state.written = false;
  state.release = undefined;
  const importing = api.tasks.importSession({
    projectId: project.id,
    source: { kind: "claude" },
    candidateKey: listed.candidates[0]!.candidateKey,
  });
  const deadline = Date.now() + 5000;
  while (!state.written && Date.now() < deadline)
    await new Promise((settle) => setTimeout(settle, 10));
  const db = openDatabase(server.dataDir);
  try {
    new TaskStore(db).insert({
      id: "owner-task",
      projectId: project.id,
      title: "Owner",
      titleSource: "user",
      prompt: null,
      primarySessionId: null,
      branch: "publish-recheck-branch",
      workspacePath: worktree,
      workspaceRevision: 0,
      ownsWorktree: false,
      state: "active",
      seenAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      createdAt: Date.now(),
    });
  } finally {
    db.close();
  }
  const release = state.release as unknown as (() => void) | undefined;
  release?.();
  await expect(importing).rejects.toMatchObject({ code: "IMPORT_WORKTREE_IN_USE" });
  const tasks = await api.tasks.watch();
  const all = (await within(tasks.next(), "tasks after publish refusal")).value as Array<{
    id: string;
  }>;
  await tasks.return?.();
  expect(all.map((task) => task.id)).toEqual(["owner-task"]);
  const check = openDatabase(server.dataDir);
  try {
    expect(check.prepare("SELECT COUNT(*) AS n FROM import_bindings").get()).toMatchObject({
      n: 0,
    });
  } finally {
    check.close();
  }
});
