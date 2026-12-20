import { expect, test } from "vite-plus/test";
import { OpenCodeProjection } from "./opencode-projection.ts";
import { ChatTimeline } from "./timeline.ts";

function projection() {
  let now = 100;
  const timeline = new ChatTimeline(0, () => now++);
  return {
    timeline,
    projection: new OpenCodeProjection(timeline, { now: () => 0, dialogTimeoutMs: 1000 }),
  };
}

function delta(messageId: string, text: string, ordinal = 0) {
  return {
    type: "session.text.delta",
    data: { sessionID: "ses_test", assistantMessageID: messageId, ordinal, delta: text },
  };
}

function textOf(timeline: ChatTimeline, id: string): string {
  const item = timeline.item(id);
  return item?.kind === "assistant-message" ? item.text : "";
}

function assistantAt(timeline: ChatTimeline, id: string) {
  const item = timeline.item(id);
  return item?.kind === "assistant-message" ? item : undefined;
}

test("a delta that repeats the previous tail is appended, not deduplicated", () => {
  const { timeline, projection: view } = projection();
  for (const piece of ["coffe", "e"]) view.applyEvent(delta("msg_one", piece));
  expect(textOf(timeline, "text:msg_one:0")).toBe("coffee");

  for (const piece of ["ha", "ha"]) view.applyEvent(delta("msg_two", piece));
  expect(textOf(timeline, "text:msg_two:0")).toBe("haha");

  // A blank line is a delta too, and a delta equal to the whole previous text is not a replay.
  for (const piece of ["line", "\n\n", "line"]) view.applyEvent(delta("msg_three", piece));
  expect(textOf(timeline, "text:msg_three:0")).toBe("line\n\nline");
});

test("only a replay is measured against the hydrated text", () => {
  const { timeline, projection: view } = projection();
  view.loadHistory([
    {
      id: "msg_hydrated",
      type: "assistant",
      content: [{ type: "text", text: "Hello world" }],
      model: { id: "stub", providerID: "stub" },
    },
  ]);
  // The event that arrived during the hydrate: already covered by the rebuilt text.
  view.applyEvent(delta("msg_hydrated", " world"), { replay: true });
  expect(textOf(timeline, "text:msg_hydrated:0")).toBe("Hello world");
  // A live delta that happens to repeat the tail is new text.
  view.applyEvent(delta("msg_hydrated", " world"));
  expect(textOf(timeline, "text:msg_hydrated:0")).toBe("Hello world world");
  const end = {
    type: "session.text.ended",
    data: { assistantMessageID: "msg_hydrated", text: "Hello world world" },
  };
  view.applyEvent(end);
  const answer = assistantAt(timeline, "text:msg_hydrated:0");
  expect(answer?.receivedAt).toEqual(expect.any(Number));
  view.applyEvent(end);
  expect(assistantAt(timeline, "text:msg_hydrated:0")).toEqual(answer);
});

test("native hydration and buffered events do not acquire the time of attach", () => {
  const { timeline, projection: view } = projection();
  view.loadHistory([{ id: "q", type: "user", text: "old" }]);
  view.applyEvent(stepStarted("old"), { replay: true });
  expect(timeline.state.turnStartedAt).toBeNull();
  view.applyEvent(
    { type: "session.text.ended", data: { assistantMessageID: "old", text: "response" } },
    { replay: true },
  );
  view.applyEvent({ type: "session.execution.succeeded", data: {} }, { replay: true });
  view.applyEvent({
    type: "session.text.ended",
    data: { assistantMessageID: "old", text: "response" },
  });
  expect(timeline.state.turnEndedAt).toBeNull();
  expect(timeline.snapshot().items[0]?.item).not.toHaveProperty("acceptedAt");
  expect(assistantAt(timeline, "text:old:0")).toEqual({
    kind: "assistant-message",
    id: "text:old:0",
    text: "response",
    streaming: false,
  });
});

test("a missed local completion cannot bind a later external turn to its opener", () => {
  let now = 100;
  const timeline = new ChatTimeline(0, () => now++);
  const view = new OpenCodeProjection(timeline, { now: () => now, dialogTimeoutMs: 1000 });
  timeline.put({ kind: "user-message", id: "local", text: "local", acceptedAt: 90 });
  view.applyEvent(stepStarted("local-answer"));
  view.loadHistory([{ id: "done", type: "idle", outcome: "succeeded" }]);
  view.applyEvent({
    type: "session.inbox.enqueued",
    data: { inboxID: "external", item: { type: "user", payload: { text: "next" } } },
  });
  view.applyEvent(stepStarted("external-answer"));
  view.applyEvent({ type: "session.execution.succeeded", data: {} });
  expect(timeline.item("local")).toEqual({
    kind: "user-message",
    id: "local",
    text: "local",
    acceptedAt: 90,
    turn: { startedAt: 100 },
  });
});

function stepStarted(messageId: string, model?: { id: string; providerID: string }) {
  return {
    type: "session.step.started",
    data: {
      sessionID: "ses_test",
      assistantMessageID: messageId,
      agent: "build",
      started: 1,
      ...(model === undefined ? {} : { model }),
    },
  };
}

test("each live answer takes its own step's model, and a step without one stays unattributed", () => {
  const { timeline, projection: view } = projection();
  view.applyEvent(stepStarted("msg_first", { id: "a-1", providerID: "alpha" }));
  view.applyEvent(delta("msg_first", "first"));
  view.applyEvent(stepStarted("msg_second", { id: "b-2", providerID: "beta" }));
  view.applyEvent(delta("msg_second", "second"));
  view.applyEvent(stepStarted("msg_third"));
  view.applyEvent(delta("msg_third", "third"));

  expect(assistantAt(timeline, "text:msg_first:0")?.model).toEqual({
    provider: "alpha",
    id: "a-1",
  });
  expect(assistantAt(timeline, "text:msg_second:0")?.model).toEqual({
    provider: "beta",
    id: "b-2",
  });
  const unattributed = assistantAt(timeline, "text:msg_third:0");
  expect(unattributed !== undefined && "model" in unattributed).toBe(false);
});

test("a step that starts after its text still gives that answer its model", () => {
  const { timeline, projection: view } = projection();
  view.applyEvent(delta("msg_late", "text"));
  view.applyEvent(stepStarted("msg_late", { id: "c-3", providerID: "gamma" }));
  expect(assistantAt(timeline, "text:msg_late:0")?.model).toEqual({ provider: "gamma", id: "c-3" });
});

test("a rebuilt transcript keeps a model per answer and leaves an unknown one absent", () => {
  const { timeline, projection: view } = projection();
  view.loadHistory([
    {
      id: "msg_h1",
      type: "assistant",
      content: [{ type: "text", text: "older" }],
      model: { id: "a-1", providerID: "alpha" },
    },
    {
      id: "msg_h2",
      type: "assistant",
      content: [{ type: "text", text: "newest" }],
      model: { id: "b-2", providerID: "beta" },
    },
    { id: "msg_h3", type: "assistant", content: [{ type: "text", text: "unattributed" }] },
  ]);
  // The last hydrated message changed the session's own model, not the older answer's.
  expect(timeline.state.model).toEqual({ provider: "beta", id: "b-2", name: "b-2" });
  expect(assistantAt(timeline, "text:msg_h1:0")?.model).toEqual({ provider: "alpha", id: "a-1" });
  expect(assistantAt(timeline, "text:msg_h2:0")?.model).toEqual({ provider: "beta", id: "b-2" });
  const unattributed = assistantAt(timeline, "text:msg_h3:0");
  expect(unattributed !== undefined && "model" in unattributed).toBe(false);

  // A replayed completion of a hydrated message rebuilds it with the same model.
  view.applyEvent({
    type: "session.text.ended",
    data: { sessionID: "ses_test", assistantMessageID: "msg_h1", ordinal: 0, text: "older" },
  });
  expect(assistantAt(timeline, "text:msg_h1:0")?.model).toEqual({ provider: "alpha", id: "a-1" });
});

test("a permission request is categorised with its roles, and dismissal rejects it", () => {
  const { timeline, projection: view } = projection();
  view.applyEvent({
    type: "permission.asked",
    data: {
      id: "per_1",
      sessionID: "ses_test",
      action: "edit",
      resources: ["src/app.ts"],
      message: "Allow editing src/app.ts?",
    },
  });
  expect(timeline.item("permission:per_1")).toMatchObject({
    category: "permission",
    target: "edit",
    scope: "session",
    title: "Allow editing src/app.ts?",
    status: "pending",
    options: [
      { value: "once", role: "primary" },
      { value: "always", role: "session" },
      { value: "reject", role: "destructive" },
    ],
  });

  expect(view.answer("permission:per_1", null)).toEqual({
    requestId: "per_1",
    decision: "reject",
  });
  expect(timeline.item("permission:per_1")).toMatchObject({
    status: "dismissed",
    answer: null,
  });
  expect(view.answer("permission:per_1", "once")).toBeUndefined();
});

test("message tokens become the context reading against the catalogued model window", () => {
  const { timeline, projection: view } = projection();
  view.setModelWindows(new Map([["stub/stub-1", 200_000]]));
  view.loadHistory([
    {
      id: "msg_ctx_1",
      type: "assistant",
      content: [{ type: "text", text: "first" }],
      model: { id: "stub-1", providerID: "stub" },
      tokens: {
        input: 1_000,
        output: 500,
        reasoning: 0,
        cache: { read: 40_000, write: 100 },
      },
    },
    {
      id: "msg_ctx_2",
      type: "assistant",
      content: [{ type: "text", text: "second" }],
      model: { id: "stub-1", providerID: "stub" },
      tokens: { input: 2_000, output: 600, reasoning: 0, cache: { read: 45_000, write: 0 } },
    },
  ]);
  expect(timeline.state.context).toEqual({ usedTokens: 47_600, maxTokens: 200_000 });

  // A live step reports the same figures, and a model the catalog does not list keeps the count
  // without a window instead of inventing one.
  view.applyEvent({
    type: "session.step.ended",
    data: {
      sessionID: "ses_test",
      assistantMessageID: "msg_ctx_3",
      tokens: { input: 2_100, output: 700, reasoning: 0, cache: { read: 45_000, write: 0 } },
    },
  });
  expect(timeline.state.context).toEqual({ usedTokens: 47_800, maxTokens: 200_000 });

  // A model the catalog does not list keeps the count without a window instead of inventing one.
  view.loadHistory([
    {
      id: "msg_ctx_4",
      type: "assistant",
      content: [],
      model: { id: "other", providerID: "stub" },
      tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
    },
  ]);
  expect(timeline.state.context).toEqual({ usedTokens: 15, maxTokens: null });
});

test("repeated execution failures append an error under each user message without duplicating on reconnect", () => {
  const timeline = new ChatTimeline();
  const view = new OpenCodeProjection(timeline, { now: () => 1_000, dialogTimeoutMs: 60_000 });

  view.userMessage("hi", "msg_u1");
  view.applyEvent({
    id: "evt_1",
    type: "session.execution.failed",
    data: { error: { message: "Model unavailable: opencode/deepseek-v4.1-flash" } },
  });
  view.userMessage("да да", "msg_u2");
  view.applyEvent({
    id: "evt_2",
    type: "session.execution.failed",
    data: { error: { message: "Model unavailable: opencode/deepseek-v4.1-flash" } },
  });

  // Reconnect hydration with a failed idle marker does not duplicate the tail error.
  view.loadHistory([
    {
      id: "idle_2",
      type: "idle",
      outcome: "failed",
      error: { message: "Model unavailable: opencode/deepseek-v4.1-flash" },
    },
  ]);

  expect(
    timeline.snapshot().items.map(({ item }) => ({
      kind: item.kind,
      text: "text" in item ? item.text : undefined,
    })),
  ).toEqual([
    { kind: "user-message", text: "hi" },
    { kind: "error", text: "Model unavailable: opencode/deepseek-v4.1-flash" },
    { kind: "user-message", text: "да да" },
    { kind: "error", text: "Model unavailable: opencode/deepseek-v4.1-flash" },
  ]);
});
