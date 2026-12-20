import type { ChatStreamMessage } from "@corral/protocol/chat";
import { expect, test } from "vite-plus/test";
import { MemoryChatTimelineStore } from "./chat-timeline-store.ts";
import { ChatTimeline, MAX_REPLAYED_EVENTS } from "./timeline.ts";

function notice(timeline: ChatTimeline, text: string): void {
  timeline.setState({ steering: [text] });
}

/** Pulls messages until `count` of them arrived (the watch may yield more than asked). */
async function take(
  watch: AsyncGenerator<ChatStreamMessage>,
  count: number,
): Promise<ChatStreamMessage[]> {
  const messages: ChatStreamMessage[] = [];
  while (messages.length < count) {
    // oxlint-disable-next-line no-await-in-loop -- one message per iteration is the point
    const next = await watch.next();
    if (next.done === true) throw new Error(`the watch ended after ${messages.length} messages`);
    messages.push(next.value);
  }
  return messages;
}

test("a watch starts with a snapshot, then streams every event in sequence", async () => {
  const timeline = new ChatTimeline();
  notice(timeline, "one");
  const watch = timeline.watch(undefined, undefined);
  try {
    const [first] = await take(watch, 1);
    expect(first).toMatchObject({
      type: "snapshot",
      snapshot: { sequence: 1, state: { steering: ["one"] }, items: [] },
    });
    notice(timeline, "two");
    const [next] = await take(watch, 1);
    expect(next).toEqual({
      type: "event",
      sequence: 2,
      event: { type: "state", state: expect.objectContaining({ steering: ["two"] }) },
    });
  } finally {
    await watch.return(undefined);
  }
});

test("a watch with the last sequence replays the events the client missed", async () => {
  const timeline = new ChatTimeline();
  notice(timeline, "one");
  notice(timeline, "two");
  const watch = timeline.watch(1, undefined);
  try {
    const [replayed] = await take(watch, 1);
    expect(replayed).toMatchObject({ type: "event", sequence: 2 });
    notice(timeline, "three");
    const [live] = await take(watch, 1);
    expect(live).toMatchObject({ type: "event", sequence: 3 });
  } finally {
    await watch.return(undefined);
  }
});

test("an cursor the server no longer holds gets a snapshot instead of a hole", async () => {
  const timeline = new ChatTimeline();
  for (let index = 0; index < MAX_REPLAYED_EVENTS + 5; index++) notice(timeline, `n${index}`);
  expect(timeline.eventsAfter(0)).toBeUndefined();

  const watch = timeline.watch(0, undefined);
  try {
    const [first] = await take(watch, 1);
    expect(first).toMatchObject({
      type: "snapshot",
      snapshot: { sequence: MAX_REPLAYED_EVENTS + 5 },
    });
  } finally {
    await watch.return(undefined);
  }
});

test("a cursor from the future is a hole too; the current sequence is a replay of nothing", () => {
  const timeline = new ChatTimeline();
  notice(timeline, "one");
  expect(timeline.eventsAfter(5)).toBeUndefined();
  expect(timeline.eventsAfter(-1)).toBeUndefined();
  expect(timeline.eventsAfter(1)).toEqual([]);
});

test("closing the timeline ends the watch after the events already emitted", async () => {
  const timeline = new ChatTimeline();
  const watch = timeline.watch(undefined, undefined);
  try {
    await take(watch, 1);
    notice(timeline, "last");
    timeline.close();
    expect(await watch.next()).toMatchObject({ value: { type: "event", sequence: 1 } });
    expect(await watch.next()).toEqual({ done: true, value: undefined });
  } finally {
    await watch.return(undefined);
  }
});

test("an aborted signal ends the watch", async () => {
  const timeline = new ChatTimeline();
  const controller = new AbortController();
  const watch = timeline.watch(undefined, controller.signal);
  await take(watch, 1);
  controller.abort();
  expect(await watch.next()).toEqual({ done: true, value: undefined });
});

test("a timeline that starts above a predecessor treats its cursors as holes", () => {
  const timeline = new ChatTimeline(5);
  expect(timeline.snapshot().sequence).toBe(5);
  // A cursor from the timeline this one replaced can never replay into the rebuilt items.
  expect(timeline.eventsAfter(4)).toBeUndefined();
  expect(timeline.eventsAfter(5)).toEqual([]);
  timeline.setState({ steering: ["x"] });
  expect(timeline.eventsAfter(4)).toBeUndefined();
  expect(timeline.eventsAfter(5)).toHaveLength(1);
});

test("a replacement keeps its place and the snapshot stays authoritative", () => {
  const timeline = new ChatTimeline();
  timeline.put({ kind: "assistant-message", id: "a", text: "one", streaming: true });
  timeline.put({ kind: "user-message", id: "u", text: "after" });
  timeline.appendText("a", " two");
  timeline.put({ kind: "assistant-message", id: "a", text: "one two", streaming: false });
  expect(timeline.snapshot().items).toEqual([
    { seq: 1, item: { kind: "assistant-message", id: "a", text: "one two", streaming: false } },
    { seq: 2, item: { kind: "user-message", id: "u", text: "after" } },
  ]);
});

test("a turn's clock starts when it enters working and stops when it leaves", () => {
  let now = 1_000;
  const timeline = new ChatTimeline(0, () => now);

  timeline.setState({ turn: "working" });
  expect(timeline.state.turnStartedAt).toBe(1_000);
  expect(timeline.state.turnEndedAt).toBeNull();

  // A repeated working report is the same turn, not a new one.
  now = 2_000;
  timeline.setState({ turn: "working" });
  expect(timeline.state.turnStartedAt).toBe(1_000);

  // A patch that does not change the turn leaves the clock alone.
  now = 2_500;
  timeline.setState({ steering: ["tighten the test"] });
  expect(timeline.state.turnStartedAt).toBe(1_000);
  expect(timeline.state.turnEndedAt).toBeNull();

  now = 3_000;
  timeline.setState({ turn: "settled" });
  expect(timeline.state.turnEndedAt).toBe(3_000);

  // The next turn starts its own clock and clears the previous end.
  now = 4_000;
  timeline.setState({ turn: "working" });
  expect(timeline.state.turnStartedAt).toBe(4_000);
  expect(timeline.state.turnEndedAt).toBeNull();
});

test("removing a persisted item evicted from the hot tail still streams the removal", async () => {
  const store = new MemoryChatTimelineStore();
  const scope = store.getOrCreateRootScope("sess-remove");
  const timeline = new ChatTimeline({
    store,
    scopeId: scope.id,
    hotTailLimit: 1,
  });
  timeline.put({ kind: "error", id: "stale", text: "This queued message was not sent" });
  timeline.put({ kind: "user-message", id: "newer", text: "newer row" });
  // The error is still active in the store but no longer in the hot tail.
  expect(timeline.snapshot().items.map((entry) => entry.item.id)).toEqual(["newer"]);

  const watch = timeline.watch(timeline.snapshot().sequence, undefined);
  try {
    timeline.remove("stale");
    const [removed] = await take(watch, 1);
    expect(removed).toEqual({
      type: "event",
      sequence: expect.any(Number),
      event: { type: "remove", itemId: "stale" },
    });
  } finally {
    await watch.return(undefined);
  }
  expect(store.readActiveItems("sess-remove").items.map((entry) => entry.item.id)).toEqual([
    "newer",
  ]);
});

test("startupPhase clears automatically when the turn enters working or error", () => {
  const timeline = new ChatTimeline(0, () => 1_000);
  timeline.setState({ startupPhase: "starting" });
  expect(timeline.state.startupPhase).toBe("starting");

  timeline.setState({ startupPhase: "connecting" });
  expect(timeline.state.startupPhase).toBe("connecting");

  timeline.setState({ turn: "working" });
  expect(timeline.state.startupPhase).toBeNull();

  timeline.setState({ turn: "idle", startupPhase: "resuming" });
  expect(timeline.state.startupPhase).toBe("resuming");

  timeline.setState({ turn: "error" });
  expect(timeline.state.startupPhase).toBeNull();
});
