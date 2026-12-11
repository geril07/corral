import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { ClaudeDriver, claudeChatDriver } from "../chat/claude-driver.ts";
import { CHAT_DRIVER_REGISTRY } from "../chat/chat-drivers.ts";
import { useFakeAgents } from "../../test/fake-agents.ts";
import { FakeClaudeSdk, sessionMessage } from "../../test/fake-agents/fake-claude-sdk.ts";
import { writeClaudeTranscript } from "../../test/claude-transcripts.ts";
import { writeRollout } from "../../test/rollouts.ts";
import { addProject } from "../../test/project-fixture.ts";
import { ConfigState } from "@corral/protocol/config";
import { useServer, within } from "../../test/server-fixture.ts";

const CLAUDE_HISTORY = [
  sessionMessage("user", randomUUID(), "Restore the sidebar drafts after a restart"),
  sessionMessage("assistant", randomUUID(), "I will restore the saved drafts."),
];
const sdk = new FakeClaudeSdk({ history: CLAUDE_HISTORY });
const server = useServer({
  claudeSdk: sdk,
  chat: {
    drivers: {
      ...CHAT_DRIVER_REGISTRY,
      claude: {
        ...claudeChatDriver,
        create: (launch) => new ClaudeDriver(launch, sdk),
      },
    },
  },
});
const agents = useFakeAgents();

vi.setConfig({ testTimeout: 30_000 });

function claudeSession(id: string, cwd: string, title = "Restore sidebar drafts") {
  return {
    sessionId: id,
    summary: title,
    lastModified: Date.now(),
    cwd,
    gitBranch: "main",
  };
}

test("Claude import creates one stopped chat task with its history and never launches on read", async () => {
  const { project, repo } = await addProject(server);
  const id = randomUUID();
  sdk.sessions = [claudeSession(id, repo)];
  const transcript = writeClaudeTranscript(agents.claudeConfigDir, repo, id);
  const api = await server.rpc();

  const listed = await api.sessions.importCandidates({
    projectId: project.id,
    source: { kind: "claude" },
  });
  expect(listed.candidates).toHaveLength(1);
  expect(listed.candidates[0]).toMatchObject({
    agentSessionId: id,
    launchCwd: repo,
    workspacePath: repo,
    view: "chat",
    availability: { status: "available" },
  });

  const imported = await api.tasks.importSession({
    projectId: project.id,
    source: { kind: "claude" },
    candidateKey: listed.candidates[0]!.candidateKey,
  });
  expect(imported.status).toBe("created");
  expect(imported.task).toMatchObject({
    projectId: project.id,
    prompt: null,
    workspacePath: repo,
    ownsWorktree: false,
  });
  expect(imported.session).toMatchObject({
    kind: "claude",
    view: "chat",
    state: "stopped",
    launchCwd: repo,
    agentSessionId: id,
    terminalId: null,
  });
  const queriesAfterImport = sdk.queries.length;
  expect(queriesAfterImport).toBe(1);

  const tasks = await api.tasks.watch();
  expect((await within(tasks.next(), "tasks after import")).value).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: imported.task.id })]),
  );
  await tasks.return?.();
  const history = await api.chat.history({ sessionId: imported.session.id });
  expect(history.items.map((entry) => entry.item.kind)).toEqual(
    expect.arrayContaining(["user-message", "assistant-message"]),
  );
  expect(sdk.queries.length).toBe(queriesAfterImport);

  const again = await api.sessions.importCandidates({
    projectId: project.id,
    source: { kind: "claude" },
  });
  expect(again.candidates[0]?.availability).toMatchObject({
    status: "existing",
    taskId: imported.task.id,
  });
  const repeated = await api.tasks.importSession({
    projectId: project.id,
    source: { kind: "claude" },
    candidateKey: again.candidates[0]!.candidateKey,
  });
  expect(repeated).toMatchObject({ status: "existing", task: { id: imported.task.id } });

  await rm(transcript);
  await expect(
    api.chat.send({ sessionId: imported.session.id, text: "Continue", mode: "prompt" }),
  ).rejects.toMatchObject({ code: "NATIVE_SESSION_NOT_FOUND" });
  expect(sdk.queries.length).toBe(queriesAfterImport);
});

test("two concurrent imports of one Claude conversation converge on one task", async () => {
  const { project, repo } = await addProject(server, "concurrent");
  const id = randomUUID();
  sdk.sessions = [claudeSession(id, repo, "Concurrent import")];
  writeClaudeTranscript(agents.claudeConfigDir, repo, id);
  const api = await server.rpc();
  const listed = await api.sessions.importCandidates({
    projectId: project.id,
    source: { kind: "claude" },
  });
  const key = listed.candidates[0]!.candidateKey;
  const [left, right] = await Promise.all([
    api.tasks.importSession({
      projectId: project.id,
      source: { kind: "claude" },
      candidateKey: key,
    }),
    api.tasks.importSession({
      projectId: project.id,
      source: { kind: "claude" },
      candidateKey: key,
    }),
  ]);
  expect(left.task.id).toBe(right.task.id);
  expect(new Set([left.status, right.status])).toEqual(new Set(["created", "existing"]));
  const tasks = await api.tasks.watch();
  const all = (await within(tasks.next(), "tasks")).value as Array<{ id: string }>;
  await tasks.return?.();
  expect(all.filter((task) => task.id === left.task.id)).toHaveLength(1);
});

test("a different conversation in an occupied linked worktree reports its owner and creates nothing", async () => {
  const { project } = await addProject(server, "occupied");
  const api = await server.rpc();
  const owner = await api.tasks.create({
    projectId: project.id,
    prompt: "Owner",
    agent: { kind: "claude", view: "chat" },
    workspace: { type: "new-branch", branch: "owner-worktree" },
  });
  const worktree = owner.workspacePath;
  const id = randomUUID();
  sdk.sessions = [claudeSession(id, worktree, "Other conversation")];
  writeClaudeTranscript(agents.claudeConfigDir, worktree, id);
  const listed = await api.sessions.importCandidates({
    projectId: project.id,
    source: { kind: "claude" },
  });
  const candidate = listed.candidates.find((row) => row.agentSessionId === id);
  expect(candidate?.availability).toMatchObject({
    status: "worktree-in-use",
    taskId: owner.id,
    taskTitle: owner.title,
  });
  await expect(
    api.tasks.importSession({
      projectId: project.id,
      source: { kind: "claude" },
      candidateKey: candidate!.candidateKey,
    }),
  ).rejects.toMatchObject({ code: "IMPORT_WORKTREE_IN_USE" });
});

test("a stale candidate key and a wrong project are refused without creating a task", async () => {
  const { project, repo } = await addProject(server, "stale");
  const other = await addProject(server, "wrong-project");
  const id = randomUUID();
  sdk.sessions = [claudeSession(id, repo, "Stale")];
  writeClaudeTranscript(agents.claudeConfigDir, repo, id);
  const api = await server.rpc();
  const listed = await api.sessions.importCandidates({
    projectId: project.id,
    source: { kind: "claude" },
  });
  const key = listed.candidates[0]!.candidateKey;
  await expect(
    api.tasks.importSession({
      projectId: other.project.id,
      source: { kind: "claude" },
      candidateKey: key,
    }),
  ).rejects.toMatchObject({ code: "IMPORT_CANDIDATE_STALE" });
  await expect(
    api.tasks.importSession({
      projectId: project.id,
      source: { kind: "claude" },
      candidateKey: `${key}x`,
    }),
  ).rejects.toMatchObject({ code: "IMPORT_CANDIDATE_STALE" });
  const tasks = await api.tasks.watch();
  const all = (await within(tasks.next(), "tasks")).value as unknown[];
  await tasks.return?.();
  expect(all).toEqual([]);
});

test("Codex imports a rollout as a stopped terminal session without starting a PTY", async () => {
  const { project, repo } = await addProject(server, "codex-import");
  const id = randomUUID();
  writeRollout(agents.codexHome, { id, cwd: repo });
  const api = await server.rpc();
  const listed = await api.sessions.importCandidates({
    projectId: project.id,
    source: { kind: "codex" },
  });
  const candidate = listed.candidates.find((row) => row.agentSessionId === id);
  expect(candidate).toMatchObject({ view: "terminal", workspacePath: repo });
  const imported = await api.tasks.importSession({
    projectId: project.id,
    source: { kind: "codex" },
    candidateKey: candidate!.candidateKey,
  });
  expect(imported.session).toMatchObject({
    kind: "codex",
    view: "terminal",
    state: "stopped",
    launchCwd: repo,
    terminalId: null,
  });
  expect((await agents.launches()).filter((launch) => launch.agent === "codex")).toEqual([]);
});

test("pi imports a JSONL header under the effective store and resumes with its full id", async () => {
  const { project, repo } = await addProject(server, "pi-import");
  const id = "019fb4b5-28f1-70fa-be76-253cee86f669";
  const store = join(server.scratchDir, "pi-agent");
  vi.stubEnv("PI_CODING_AGENT_DIR", store);
  const directory = join(store, "sessions", "--fake--");
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, `2026-07-30T20-26-39-217Z_${id}.jsonl`),
    `${JSON.stringify({
      type: "session",
      version: 3,
      id,
      timestamp: "2026-07-30T20:26:39.217Z",
      cwd: repo,
    })}\n`,
  );
  mkdirSync(agents.piRpcHome, { recursive: true });
  writeFileSync(
    join(agents.piRpcHome, `${id}.json`),
    JSON.stringify([
      { role: "user", content: [{ type: "text", text: "earlier pi question" }] },
      { role: "assistant", content: [{ type: "text", text: "earlier pi answer" }] },
    ]),
  );
  const api = await server.rpc();
  const listed = await api.sessions.importCandidates({
    projectId: project.id,
    source: { kind: "pi" },
  });
  const candidate = listed.candidates.find((row) => row.agentSessionId === id);
  expect(candidate).toMatchObject({ launchCwd: repo, view: "chat" });
  const imported = await api.tasks.importSession({
    projectId: project.id,
    source: { kind: "pi" },
    candidateKey: candidate!.candidateKey,
  });
  expect(imported.session).toMatchObject({ kind: "pi", state: "stopped" });
  const history = await api.chat.history({ sessionId: imported.session.id });
  expect(history.items.map((entry) => entry.item.kind)).toEqual(
    expect.arrayContaining(["user-message", "assistant-message"]),
  );
  const launches = (await agents.launches()).filter((launch) => launch.agent === "pi");
  expect(launches.at(-1)?.argv).toEqual(expect.arrayContaining(["--session", id]));
  await rm(join(directory, `2026-07-30T20-26-39-217Z_${id}.jsonl`));
  await expect(
    api.chat.send({ sessionId: imported.session.id, text: "next", mode: "prompt" }),
  ).rejects.toMatchObject({ code: "NATIVE_SESSION_NOT_FOUND" });
});

test("opencode imports a top-level stored session from the shared serve store", async () => {
  const { project, repo } = await addProject(server, "opencode-import");
  const id = "ses_imported";
  const messages = [
    { id: "msg_user", type: "user", text: "earlier opencode question", time: { created: 10 } },
    {
      id: "msg_assistant",
      type: "assistant",
      agent: "build",
      model: { id: "stub-model", providerID: "stub" },
      time: { created: 11 },
      content: [{ type: "text", text: "earlier opencode answer" }],
    },
    { id: "msg_idle", type: "idle", outcome: "succeeded" },
  ];
  mkdirSync(agents.openCodeState, { recursive: true });
  writeFileSync(
    join(agents.openCodeState, `${id}.json`),
    JSON.stringify({
      id,
      title: "Imported opencode",
      directory: repo,
      messages,
      permissions: [],
      busy: false,
      outcome: "succeeded",
    }),
  );
  const api = await server.rpc();
  const listed = await api.sessions.importCandidates({
    projectId: project.id,
    source: { kind: "opencode" },
  });
  const candidate = listed.candidates.find((row) => row.agentSessionId === id);
  expect(candidate).toMatchObject({ workspacePath: repo, view: "chat" });
  const imported = await api.tasks.importSession({
    projectId: project.id,
    source: { kind: "opencode" },
    candidateKey: candidate!.candidateKey,
  });
  const history = await api.chat.history({ sessionId: imported.session.id });
  expect(history.items.length).toBeGreaterThan(0);
});

test("Antigravity lists and loads a signed-in ACP store and filters it by Git membership", async () => {
  const { project, repo } = await addProject(server, "acp-import");
  const id = "220cf918-3c40-47e1-a68f-7f08e2c4537b";
  vi.stubEnv("FAKE_ACP_LOAD_REPLAY", "1");
  vi.stubEnv(
    "FAKE_ACP_SESSIONS",
    JSON.stringify([
      { sessionId: id, cwd: repo, title: "Imported ACP", updatedAt: "2026-12-08T10:23:18Z" },
      { sessionId: "elsewhere", cwd: server.scratchDir, title: "Elsewhere" },
    ]),
  );
  const api = await server.rpc();
  const listed = await api.sessions.importCandidates({
    projectId: project.id,
    source: { kind: "antigravity" },
  });
  expect(listed.candidates.map((row) => row.agentSessionId)).toContain(id);
  expect(listed.candidates.map((row) => row.agentSessionId)).not.toContain("elsewhere");
  const candidate = listed.candidates.find((row) => row.agentSessionId === id)!;
  const imported = await api.tasks.importSession({
    projectId: project.id,
    source: { kind: "antigravity" },
    candidateKey: candidate.candidateKey,
  });
  expect(imported.session).toMatchObject({ kind: "antigravity", state: "stopped" });
  const history = await api.chat.history({ sessionId: imported.session.id });
  expect(history.items.map((entry) => entry.item.kind)).toEqual(
    expect.arrayContaining(["user-message", "assistant-message"]),
  );
});

test("a server restart and a settled task reopen the import without launching a provider", async () => {
  const { project, repo } = await addProject(server, "settled-import");
  const id = randomUUID();
  sdk.sessions = [claudeSession(id, repo, "Settled import")];
  writeClaudeTranscript(agents.claudeConfigDir, repo, id);
  let api = await server.rpc();
  const listed = await api.sessions.importCandidates({
    projectId: project.id,
    source: { kind: "claude" },
  });
  const imported = await api.tasks.importSession({
    projectId: project.id,
    source: { kind: "claude" },
    candidateKey: listed.candidates[0]!.candidateKey,
  });
  const launches = sdk.queries.length;
  await api.tasks.setState({ id: imported.task.id, state: "settled" });
  await server.restart();
  api = await server.rpc();
  const history = await api.chat.history({ sessionId: imported.session.id });
  expect(history.items.length).toBeGreaterThan(0);
  const again = await api.sessions.importCandidates({
    projectId: project.id,
    source: { kind: "claude" },
  });
  const repeated = await api.tasks.importSession({
    projectId: project.id,
    source: { kind: "claude" },
    candidateKey: again.candidates[0]!.candidateKey,
  });
  expect(repeated.status).toBe("existing");
  expect(repeated.task).toMatchObject({ id: imported.task.id, state: "settled" });
  expect(sdk.queries.length).toBe(launches);
});

test("the same conversation under two profiles opens the original task", async () => {
  const { project, repo } = await addProject(server, "two-profiles");
  mkdirSync(server.configDir, { recursive: true });
  await writeFile(
    join(server.configDir, "settings.json"),
    JSON.stringify({
      profiles: {
        work: { name: "Work", agent: "claude" },
        personal: { name: "Personal", agent: "claude" },
      },
    }),
  );
  let api = await server.rpc();
  const config = await api.config.watch();
  await within(
    (async () => {
      for await (const raw of config) {
        const state = ConfigState.parse(raw);
        if (state.profiles.length === 2) return state;
      }
      throw new Error("config never loaded");
    })(),
    "two profiles",
  );
  await config.return?.();
  const id = randomUUID();
  sdk.sessions = [claudeSession(id, repo, "Profiles")];
  writeClaudeTranscript(agents.claudeConfigDir, repo, id);
  api = await server.rpc();
  const work = await api.sessions.importCandidates({
    projectId: project.id,
    source: { kind: "claude", profileId: "work" },
  });
  const imported = await api.tasks.importSession({
    projectId: project.id,
    source: { kind: "claude", profileId: "work" },
    candidateKey: work.candidates[0]!.candidateKey,
  });
  const personal = await api.sessions.importCandidates({
    projectId: project.id,
    source: { kind: "claude", profileId: "personal" },
  });
  expect(personal.candidates[0]?.availability).toMatchObject({
    status: "existing",
    taskId: imported.task.id,
  });
});
