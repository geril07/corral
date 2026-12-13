import { expect, test } from "vite-plus/test";
import { MemoryChatTimelineStore } from "./chat-timeline-store.ts";
import { OpenCodeSubagentTracker, type OpenCodeChildApi } from "./opencode-subagents.ts";
import { SqliteChatSubagentHost } from "./subagent-host.ts";
import { ChatTimeline } from "./timeline.ts";

const MAIN = "ses_main";

interface FakeChildren {
  childrenByParent: Map<string, Record<string, unknown>[]>;
  history: Map<string, unknown[]>;
  permissions: Map<string, Record<string, unknown>[]>;
  replies: { childId: string; requestId: string; decision: string }[];
}

function harness(initial: Omit<FakeChildren, "replies">) {
  const state: FakeChildren = {
    childrenByParent: initial.childrenByParent,
    history: initial.history,
    permissions: initial.permissions,
    replies: [],
  };
  const api: OpenCodeChildApi = {
    now: () => 1000,
    dialogTimeoutMs: 60_000,
    children: async (parentId) => state.childrenByParent.get(parentId) ?? [],
    session: async (id) => ({ id, parentID: MAIN, title: "Child" }),
    history: async (id) => ({ messages: state.history.get(id) ?? [], truncated: false }),
    permissions: async (id) => state.permissions.get(id) ?? [],
    reply: async (childId, requestId, decision) => {
      state.replies.push({ childId, requestId, decision });
    },
  };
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
  const tracker = new OpenCodeSubagentTracker(host, MAIN, timeline, api);
  return { store, timeline, host, tracker, state };
}

test("child sessions under the main session and its descendants get child scopes", async () => {
  const { host, tracker } = harness({
    childrenByParent: new Map([
      [MAIN, [{ id: "ses_child", parentID: MAIN, title: "Explore" }]],
      ["ses_child", [{ id: "ses_grandchild", parentID: "ses_child", title: "Check the tests" }]],
    ]),
    history: new Map(),
    permissions: new Map(),
  });
  await tracker.hydrate();
  expect(host.list()).toMatchObject([
    { id: "ses_child", parentSubagentId: null, title: "Explore", kind: "opencode" },
    {
      id: "ses_grandchild",
      parentSubagentId: "ses_child",
      title: "Check the tests",
      kind: "opencode",
    },
  ]);
});

test("a rebuilt child transcript keeps its items and its idle outcome", async () => {
  const { host, tracker } = harness({
    childrenByParent: new Map([[MAIN, [{ id: "ses_child", parentID: MAIN, title: "Explore" }]]]),
    history: new Map([
      [
        "ses_child",
        [
          { id: "msg_u", type: "user", text: "Find it" },
          { id: "msg_a", type: "assistant", content: [{ type: "text", text: "Found" }] },
          { id: "msg_idle", type: "idle", outcome: "succeeded" },
        ],
      ],
    ]),
    permissions: new Map(),
  });
  await tracker.hydrate();
  expect(host.descriptor("ses_child")?.status).toBe("completed");
  expect(
    host
      .timeline("ses_child")
      ?.snapshot()
      .items.map(({ item }) => item),
  ).toMatchObject([
    { kind: "user-message", text: "Find it" },
    { kind: "assistant-message", text: "Found" },
  ]);
});

test("child text and tool events reach the child timeline and update its status", async () => {
  const { host, tracker } = harness({
    childrenByParent: new Map([[MAIN, [{ id: "ses_child", parentID: MAIN, title: "Explore" }]]]),
    history: new Map(),
    permissions: new Map(),
  });
  await tracker.hydrate();
  expect(tracker.onEvent("session.execution.started", { sessionID: "ses_child" }, false)).toBe(
    true,
  );
  tracker.onEvent(
    "session.text.delta",
    { sessionID: "ses_child", assistantMessageID: "msg_1", ordinal: 0, delta: "child " },
    false,
  );
  tracker.onEvent(
    "session.text.delta",
    { sessionID: "ses_child", assistantMessageID: "msg_1", ordinal: 0, delta: "work" },
    false,
  );
  tracker.onEvent("session.execution.succeeded", { sessionID: "ses_child" }, false);
  expect(
    host
      .timeline("ses_child")
      ?.snapshot()
      .items.map(({ item }) => item),
  ).toMatchObject([{ kind: "assistant-message", text: "child work" }]);
  expect(host.descriptor("ses_child")?.status).toBe("completed");
});

test("a child permission is a labeled parent request and its answer goes to the child", async () => {
  const { timeline, tracker, state, host } = harness({
    childrenByParent: new Map([[MAIN, [{ id: "ses_child", parentID: MAIN, title: "Explore" }]]]),
    history: new Map(),
    permissions: new Map(),
  });
  await tracker.hydrate();
  tracker.onEvent(
    "permission.asked",
    {
      id: "perm-1",
      sessionID: "ses_child",
      action: "bash",
      resources: ["rm -rf build"],
    },
    false,
  );
  const item = timeline
    .snapshot()
    .items.map((entry) => entry.item)
    .find((entry) => entry.kind === "user-request");
  expect(item).toMatchObject({
    kind: "user-request",
    status: "pending",
    title: "Explore: bash rm -rf build",
  });
  if (item?.kind !== "user-request") throw new Error("the bubbled request is missing");
  expect(host.descriptor("ses_child")).toMatchObject({ status: "waiting", pendingRequestCount: 1 });
  expect(host.activeCount()).toBe(1);
  expect(tracker.respond(item.id, "once")).toBe(true);
  expect(host.descriptor("ses_child")).toMatchObject({ status: "running", pendingRequestCount: 0 });
  expect(state.replies).toEqual([{ childId: "ses_child", requestId: "perm-1", decision: "once" }]);
  expect(timeline.item(item.id)).toMatchObject({ status: "answered", answer: "once" });
});
