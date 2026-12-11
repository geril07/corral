import { beforeEach, expect, test } from "vite-plus/test";
import type { ChatSendMode } from "@corral/protocol/rpc";
import { agentStatus } from "./chat-errors.ts";
import type {
  ChatDriver,
  ChatDriverRegistration,
  ChatDriverStart,
  ChatSendReceipt,
} from "./chat-driver.ts";
import type { ChatTimeline } from "./timeline.ts";
import { useFakeAgents } from "../../test/fake-agents.ts";
import { addProject } from "../../test/project-fixture.ts";
import { useServer } from "../../test/server-fixture.ts";
import { sessionsOf } from "../../test/session-helpers.ts";
import { writeClaudeTranscript } from "../../test/claude-transcripts.ts";

const SIZE = { cols: 80, rows: 24 };

/** What the session service asked the chat frontend to open, in launch order. */
const launches: { how: string; agentSessionId: string | null }[] = [];

/**
 * A chat driver that only records its launch. The session service's wiring — which `how` a chat
 * launch gets — is what this file pins; the real driver's behaviour with that `how` is covered by
 * `claude-driver.test.ts`.
 */
class RecordingChatDriver implements ChatDriver {
  readonly timeline: ChatTimeline;
  readonly #request: ChatDriverStart;
  #closed = false;

  constructor(request: ChatDriverStart) {
    this.#request = request;
    this.timeline = request.timeline;
    this.#request.onStatus(agentStatus("idle", Date.now()));
  }

  get closed(): boolean {
    return this.#closed;
  }

  get sessionId(): string {
    return this.#request.sessionId;
  }

  get state() {
    return this.timeline.state;
  }

  start(): void {
    // Nothing to start: the launch is the observation.
  }

  async stop(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.timeline.close();
    this.#request.onExit(null);
  }

  send(_text: string, _mode: ChatSendMode): ChatSendReceipt {
    return { id: "recording-driver-item", outcome: Promise.resolve(null) };
  }

  async abort(): Promise<void> {}

  respond(): void {}

  async setModel(): Promise<void> {}

  async setReasoning(): Promise<void> {}
}

const recordingClaude: ChatDriverRegistration = {
  capabilities: {
    steer: false,
    followUp: false,
    approvals: true,
    modelSwitch: false,
    reasoningLevels: false,
  },
  args: () => [],
  create: (launch) => {
    launches.push({ how: launch.how, agentSessionId: launch.agentSessionId });
    return new RecordingChatDriver(launch);
  },
};

const server = useServer({
  chat: {
    drivers: { claude: recordingClaude },
    dialogTimeoutMs: 1000,
    readyTimeoutMs: 2000,
    exitGraceMs: 400,
    writerWaitMs: 2000,
  },
});
const agents = useFakeAgents();

beforeEach(() => {
  launches.length = 0;
});

test("a chat restart starts without a transcript and resumes once one exists", async () => {
  const { project } = await addProject(server);
  const api = await server.rpc();
  const task = await api.tasks.create({
    projectId: project.id,
    title: "Resume wiring",
    agent: { kind: "claude", view: "chat" },
    workspace: { type: "main-worktree" },
  });
  const session = (await sessionsOf(api)).find((each) => each.id === task.primarySessionId)!;
  expect(session).toMatchObject({ view: "chat", state: "running" });
  expect(launches).toEqual([{ how: "start", agentSessionId: session.agentSessionId }]);

  // Nothing wrote a transcript yet: a restart starts a new conversation under the same id rather
  // than resuming a conversation the agent never stored.
  await api.sessions.stop({ id: session.id });
  const restarted = await api.sessions.restart({ id: session.id, size: SIZE });
  expect(restarted).toMatchObject({
    view: "chat",
    state: "running",
    agentSessionId: session.agentSessionId,
  });
  expect(launches).toEqual([
    { how: "start", agentSessionId: session.agentSessionId },
    { how: "start", agentSessionId: session.agentSessionId },
  ]);

  // The transcript the first turn would have written; the same restart is now a resume.
  writeClaudeTranscript(agents.claudeConfigDir, session.launchCwd, session.agentSessionId!);
  await api.sessions.stop({ id: session.id });
  await api.sessions.restart({ id: session.id, size: SIZE });
  expect(launches).toEqual([
    { how: "start", agentSessionId: session.agentSessionId },
    { how: "start", agentSessionId: session.agentSessionId },
    { how: "resume", agentSessionId: session.agentSessionId },
  ]);
});
