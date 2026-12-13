import type { ChatItem } from "@corral/protocol/chat";
import { expect, test } from "vite-plus/test";
import {
  AcpProjection,
  modelConfigOption,
  parseConfigOptions,
  thoughtConfigOption,
  unifiedDiff,
} from "./acp-projection.ts";
import { ChatTimeline } from "./timeline.ts";

function projection(): { timeline: ChatTimeline; projection: AcpProjection } {
  const timeline = new ChatTimeline(0);
  return {
    timeline,
    projection: new AcpProjection(timeline, {
      now: () => 1_000,
      dialogTimeoutMs: 5_000,
    }),
  };
}

function items(timeline: ChatTimeline): ChatItem[] {
  return timeline.snapshot().items.map((entry) => entry.item);
}

function item<K extends ChatItem["kind"]>(
  timeline: ChatTimeline,
  kind: K,
): Extract<ChatItem, { kind: K }> | undefined {
  return items(timeline).find(
    (candidate): candidate is Extract<ChatItem, { kind: K }> => candidate.kind === kind,
  );
}

const CONFIG_OPTIONS = [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "gemini-test-low",
    options: [
      { value: "gemini-test-low", name: "Gemini Test Low" },
      { value: "gemini-test-high", name: "Gemini Test High" },
    ],
  },
  {
    id: "thought_level",
    name: "Thinking Level",
    category: "thought_level",
    type: "select",
    currentValue: "medium",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
    ],
  },
];

test("config options become the model and thought-level state", () => {
  const { timeline, projection: target } = projection();
  target.loadModelState(CONFIG_OPTIONS);
  const state = timeline.state;
  expect(state.models.map((model) => [model.id, model.name])).toEqual([
    ["gemini-test-low", "Gemini Test Low"],
    ["gemini-test-high", "Gemini Test High"],
  ]);
  expect(state.models[0]?.reasoningLevels).toEqual(["low", "medium"]);
  expect(state.model).toEqual({ provider: null, id: "gemini-test-low", name: "Gemini Test Low" });
  expect(state.reasoning).toBe("medium");
  expect(state.reasoningLevels).toEqual(["low", "medium"]);
  expect(state.reasoningStatus).toBe("ready");
});

test("a config option may use the older configId field and grouped options", () => {
  const parsed = parseConfigOptions([
    {
      configId: "model",
      name: "Model",
      type: "select",
      currentValue: "b",
      options: [
        { group: "g", name: "Group", options: [{ value: "a" }, { value: "b", name: "B" }] },
      ],
    },
  ]);
  expect(modelConfigOption(parsed)?.id).toBe("model");
  expect(modelConfigOption(parsed)?.values).toEqual([
    { value: "a", name: "a" },
    { value: "b", name: "B" },
  ]);
  expect(thoughtConfigOption(parsed)).toBeUndefined();
});

test("streamed reasoning and text become two items; settle stops both", () => {
  const { timeline, projection: target } = projection();
  target.beginTurn();
  target.apply({
    sessionUpdate: "agent_thought_chunk",
    messageId: "t1",
    content: { type: "text", text: "thinking" },
  });
  target.apply({
    sessionUpdate: "agent_message_chunk",
    messageId: "a1",
    content: { type: "text", text: "hello " },
  });
  target.apply({
    sessionUpdate: "agent_message_chunk",
    messageId: "a1",
    content: { type: "text", text: "world" },
  });
  expect(item(timeline, "reasoning")).toMatchObject({ text: "thinking", streaming: true });
  expect(item(timeline, "assistant-message")).toMatchObject({
    text: "hello world",
    streaming: true,
  });
  target.settle("end_turn");
  expect(item(timeline, "reasoning")).toMatchObject({ streaming: false });
  expect(item(timeline, "assistant-message")).toMatchObject({ streaming: false });
  expect(timeline.state.turn).toBe("settled");
});

test("a tool call keeps one row and carries its edit as a unified diff", () => {
  const { timeline, projection: target } = projection();
  target.apply({
    sessionUpdate: "tool_call",
    toolCallId: "call-1",
    title: "Edit a file",
    kind: "edit",
    status: "in_progress",
    rawInput: { path: "src/a.ts" },
    content: [
      {
        type: "diff",
        path: "/repo/src/a.ts",
        oldText: "one\ntwo\nthree\n",
        newText: "one\nTWO\nthree\n",
      },
    ],
  });
  target.apply({
    sessionUpdate: "tool_call_update",
    toolCallId: "call-1",
    status: "completed",
    rawOutput: "edited",
  });
  const calls = items(timeline).filter((entry) => entry.kind === "tool-call");
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({
    id: "tool-call-1",
    name: "Edit a file",
    status: "done",
    output: "edited",
    diff: { path: "/repo/src/a.ts" },
  });
  expect(calls[0]?.kind === "tool-call" ? calls[0].diff?.text : "").toContain("-two");
  expect(calls[0]?.kind === "tool-call" ? calls[0].diff?.text : "").toContain("+TWO");
});

test("a permission request is a select request whose answer is the JSON-RPC response", async () => {
  const { timeline, projection: target } = projection();
  const request = target.permissionRequest("p1", {
    sessionId: "s",
    toolCall: { toolCallId: "perm-1", title: "Run a command", kind: "execute" },
    options: [
      { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
      { optionId: "deny-once", name: "Deny", kind: "reject_once" },
    ],
  });
  expect(request).toBeDefined();
  const asked = item(timeline, "user-request");
  expect(asked).toMatchObject({
    request: "select",
    category: "permission",
    target: "Run a command",
    scope: "session",
    title: "Run a command",
    status: "pending",
    expiresAt: 6_000,
  });
  expect(asked?.options).toEqual([
    { value: "allow-once", label: "Allow once", role: "primary" },
    { value: "deny-once", label: "Deny", role: "destructive" },
  ]);
  expect(target.respond(asked!.id, "allow-once")).toBe(true);
  await expect(request!.response).resolves.toEqual({
    outcome: { outcome: "selected", optionId: "allow-once" },
  });
  expect(item(timeline, "user-request")).toMatchObject({
    status: "answered",
    answer: "allow-once",
  });
});

test("dismissing a permission request answers cancelled and records dismissal", async () => {
  const { timeline, projection: target } = projection();
  const request = target.permissionRequest("p3", {
    sessionId: "s",
    toolCall: { toolCallId: "perm-3", title: "Run a command" },
    options: [
      { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
      { optionId: "deny-once", name: "Deny", kind: "reject_once" },
    ],
  });
  const asked = item(timeline, "user-request");
  expect(target.respond(asked!.id, null)).toBe(true);
  await expect(request!.response).resolves.toEqual({ outcome: { outcome: "cancelled" } });
  expect(item(timeline, "user-request")).toMatchObject({ status: "dismissed", answer: null });
});

test("expiring a permission request answers the agent with cancelled", async () => {
  const { timeline, projection: target } = projection();
  const request = target.permissionRequest("p2", {
    sessionId: "s",
    toolCall: { toolCallId: "perm-2", title: "Run a command" },
    options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
  });
  expect(target.expireAll()).toEqual(["p2"]);
  await expect(request!.response).resolves.toEqual({ outcome: { outcome: "cancelled" } });
  expect(item(timeline, "user-request")).toMatchObject({ status: "expired" });
});

test("history replay creates quiet rows and records that a user message exists", () => {
  const { timeline, projection: target } = projection();
  target.beginHistory(true);
  target.apply({
    sessionUpdate: "user_message_chunk",
    messageId: "u1",
    content: { type: "text", text: "earlier question" },
  });
  target.apply({
    sessionUpdate: "agent_message_chunk",
    messageId: "a1",
    content: { type: "text", text: "earlier answer" },
  });
  target.endHistory();
  expect(target.historySawUser).toBe(true);
  expect(item(timeline, "user-message")).toMatchObject({ text: "earlier question" });
  expect(item(timeline, "assistant-message")).toMatchObject({
    text: "earlier answer",
    streaming: false,
  });
});

test("replay skipped for persisted history still records whether a user message exists", () => {
  const { timeline, projection: target } = projection();
  target.beginHistory(false);
  target.apply({
    sessionUpdate: "user_message_chunk",
    messageId: "u1",
    content: { type: "text", text: "earlier question" },
  });
  target.apply({
    sessionUpdate: "agent_message_chunk",
    messageId: "a1",
    content: { type: "text", text: "earlier answer" },
  });
  target.endHistory();
  expect(target.historySawUser).toBe(true);
  expect(items(timeline)).toEqual([]);
});

test("a unified diff is a valid zero-context patch", () => {
  expect(unifiedDiff("src/a.ts", "one\ntwo\nthree\n", "one\nTWO\nthree\n")).toBe(
    ["--- a/src/a.ts", "+++ b/src/a.ts", "@@ -2,1 +2,1 @@", "-two", "+TWO", ""].join("\n"),
  );
  expect(unifiedDiff("new.ts", undefined, "first\n")).toBe(
    ["--- a/new.ts", "+++ b/new.ts", "@@ -0,0 +1,1 @@", "+first", ""].join("\n"),
  );
});
