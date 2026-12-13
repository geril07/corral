import { expect, test } from "vite-plus/test";
import { ClaudeProjection } from "./claude-projection.ts";
import { ClaudeSubagentTracker } from "./claude-subagents.ts";
import { MemoryChatTimelineStore } from "./chat-timeline-store.ts";
import { SqliteChatSubagentHost } from "./subagent-host.ts";
import { ChatTimeline } from "./timeline.ts";
import { resultSuccess, scriptedMessage } from "../../test/fake-agents/fake-claude-sdk.ts";

function harness() {
  const store = new MemoryChatTimelineStore(() => 1000);
  const root = store.getOrCreateRootScope("sess-1");
  const timeline = new ChatTimeline({ scopeId: root.id, epoch: root.epoch, store });
  const host = new SqliteChatSubagentHost({
    sessionId: "sess-1",
    store,
    root: timeline,
    runId: null,
    now: () => 1000,
  });
  const tracker = new ClaudeSubagentTracker(host, { now: () => 1000, dialogTimeoutMs: 60_000 });
  const projection = new ClaudeProjection(timeline, {
    now: () => 1000,
    dialogTimeoutMs: 60_000,
    subagents: tracker,
  });
  return { store, timeline, host, tracker, projection };
}

function taskStarted(options: {
  taskId?: string;
  toolUseId?: string;
  parentTaskId?: string;
  type?: string;
  subagentType?: string;
  background?: boolean;
}) {
  return scriptedMessage({
    type: "system",
    subtype: "task_started",
    task_id: options.taskId ?? "task-1",
    ...(options.toolUseId === undefined ? {} : { tool_use_id: options.toolUseId }),
    description: "Explore the repository",
    ...(options.type === undefined ? {} : { task_type: options.type }),
    ...(options.subagentType === undefined ? {} : { subagent_type: options.subagentType }),
    ...(options.parentTaskId === undefined ? {} : { parent_task_id: options.parentTaskId }),
    is_backgrounded: options.background ?? false,
    uuid: "task-started",
    session_id: "session-1",
  });
}

function taskUpdated(taskId: string, patch: Record<string, unknown>) {
  return scriptedMessage({
    type: "system",
    subtype: "task_updated",
    task_id: taskId,
    patch,
    uuid: "task-updated",
    session_id: "session-1",
  });
}

function taskNotification(taskId: string, status: "completed" | "failed" | "stopped") {
  return scriptedMessage({
    type: "system",
    subtype: "task_notification",
    task_id: taskId,
    status,
    output_file: "/tmp/out",
    summary: "done",
    uuid: "task-notification",
    session_id: "session-1",
  });
}

function sidechainText(toolUseId: string, id: string, text: string) {
  return scriptedMessage({
    type: "assistant",
    message: {
      id,
      role: "assistant",
      content: [{ type: "text", text }],
      model: "claude-opus-5-5",
      stop_reason: null,
      usage: {},
    },
    parent_tool_use_id: toolUseId,
    uuid: `${id}-uuid`,
    session_id: "session-1",
  });
}

test("only agent tasks become child scopes; a background shell is ignored", () => {
  const { host, tracker, projection } = harness();
  expect(projection.apply(taskStarted({ type: "local_bash", toolUseId: "toolu_bash" }))).toEqual(
    [],
  );
  expect(host.list()).toEqual([]);

  projection.apply(taskStarted({ type: "local_agent", toolUseId: "toolu_agent" }));
  expect(host.list()).toMatchObject([
    { id: "toolu_agent", kind: "claude", status: "running", toolCallId: "toolu_agent" },
  ]);
  expect(tracker.child("toolu_bash")).toBeUndefined();
  expect(tracker.child("toolu_agent")).toBeDefined();
});

test("a sidechain message is projected into its child's timeline, never the main one", () => {
  const { host, timeline, projection } = harness();
  projection.apply(taskStarted({ type: "local_agent", toolUseId: "toolu_agent" }));
  projection.apply(sidechainText("toolu_agent", "msg_child", "child answer"));

  expect(timeline.snapshot().items).toEqual([]);
  const child = host.timeline("toolu_agent");
  expect(child?.snapshot().items.map(({ item }) => item)).toMatchObject([
    { kind: "assistant-message", text: "child answer" },
  ]);
});

test("the child's context reading is its own, not the main loop's", () => {
  const { host, timeline, projection } = harness();
  projection.apply(taskStarted({ type: "local_agent", toolUseId: "toolu_agent" }));
  projection.apply(
    scriptedMessage({
      type: "stream_event",
      event: {
        type: "message_start",
        message: {
          id: "msg_main",
          role: "assistant",
          content: [],
          usage: { input_tokens: 1_000, cache_read_input_tokens: 2_000 },
        },
      },
      parent_tool_use_id: null,
      uuid: "main-start",
      session_id: "session-1",
    }),
  );
  projection.apply(
    scriptedMessage({
      type: "stream_event",
      event: {
        type: "message_start",
        message: {
          id: "msg_child",
          role: "assistant",
          content: [],
          usage: { input_tokens: 50 },
        },
      },
      parent_tool_use_id: "toolu_agent",
      uuid: "child-start",
      session_id: "session-1",
    }),
  );
  expect(timeline.state.context).toEqual({ usedTokens: 3_000, maxTokens: null });
  expect(host.timeline("toolu_agent")?.state.context).toEqual({
    usedTokens: 50,
    maxTokens: null,
  });
});

test("a foreground child is canceled when its turn ends; a backgrounded one keeps running", () => {
  const { host, projection } = harness();
  projection.apply(taskStarted({ type: "local_agent", toolUseId: "toolu_fg", taskId: "task-fg" }));
  projection.apply(
    taskStarted({
      type: "local_agent",
      toolUseId: "toolu_bg",
      taskId: "task-bg",
      background: true,
    }),
  );
  expect(projection.apply(resultSuccess())).toMatchObject([{ type: "status", state: "working" }]);
  expect(host.descriptor("toolu_fg")?.status).toBe("canceled");
  expect(host.descriptor("toolu_bg")?.status).toBe("running");

  // The background task settles later, and the session's status follows it.
  expect(projection.apply(taskNotification("task-bg", "completed"))).toMatchObject([
    { type: "status", state: "done" },
  ]);
  expect(host.descriptor("toolu_bg")?.status).toBe("completed");
});

test("a child completing mid-turn keeps the session working until the main result arrives", () => {
  const { timeline, projection } = harness();
  projection.apply(taskStarted({ type: "local_agent", toolUseId: "toolu_1", taskId: "task-1" }));
  timeline.setState({ turn: "working" });

  expect(projection.apply(taskNotification("task-1", "completed"))).toMatchObject([
    { type: "status", state: "working" },
  ]);
  expect(timeline.state.turn).toBe("working");
  expect(projection.apply(resultSuccess())).toMatchObject([{ type: "status", state: "done" }]);
});

test("a nested task names its launching child as the parent", () => {
  const { host, projection } = harness();
  projection.apply(taskStarted({ type: "local_agent", toolUseId: "toolu_1", taskId: "task-1" }));
  projection.apply(
    taskStarted({
      type: "local_agent",
      toolUseId: "toolu_2",
      taskId: "task-2",
      parentTaskId: "task-1",
    }),
  );
  expect(host.descriptor("toolu_2")?.parentSubagentId).toBe("toolu_1");
});

test("a task update moves a child between running, completed and canceled", () => {
  const { host, projection } = harness();
  projection.apply(taskStarted({ type: "local_agent", toolUseId: "toolu_1", taskId: "task-1" }));
  projection.apply(taskUpdated("task-1", { is_backgrounded: true }));
  expect(host.descriptor("toolu_1")?.status).toBe("running");
  projection.apply(taskUpdated("task-1", { status: "completed" }));
  expect(host.descriptor("toolu_1")?.status).toBe("completed");
  projection.apply(taskNotification("task-1", "stopped"));
  expect(host.descriptor("toolu_1")?.status).toBe("canceled");
});

test("a repeated completion records one plain-text result with the child model", () => {
  const { host, timeline, projection } = harness();
  projection.apply(taskStarted({ type: "local_agent", toolUseId: "child" }));
  projection.apply(sidechainText("child", "answer", "# **Found**\n> - [it](url) in `code`"));
  projection.apply(taskNotification("task-1", "completed"));
  projection.apply(taskNotification("task-1", "completed"));
  expect(host.descriptor("child")).toMatchObject({
    startedAt: 1000,
    endedAt: 1000,
    model: "claude-opus-5-5",
    stoppable: false,
    resultPreview: "Found it in code",
  });
  expect(timeline.snapshot().items).toMatchObject([
    { item: { kind: "subagent-result", resultPreview: "Found it in code" } },
  ]);
});
