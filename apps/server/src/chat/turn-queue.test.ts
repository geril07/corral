import { expect, test } from "vite-plus/test";
import type { ChatQueuedMessage } from "@corral/protocol/chat";
import { MemoryChatChoices } from "./chat-choices.ts";
import type { ChatDriver, ChatLaunchRequest } from "./chat-driver.ts";
import { ChatVariantUnconfirmedError } from "./chat-errors.ts";
import { ChatSelectionManager } from "./chat-selection.ts";
import { ChatTimeline } from "./timeline.ts";
import { TurnQueue } from "./turn-queue.ts";
import { SerialQueue } from "../tasks/serial-queue.ts";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function launchRequest(overrides: Partial<ChatLaunchRequest> = {}): ChatLaunchRequest {
  return {
    sessionId: "s1",
    kind: "pi",
    command: "pi",
    cwd: "/tmp",
    env: {},
    model: null,
    provider: null,
    agentSessionId: "agent-1",
    how: "start",
    prompt: null,
    onStatus: () => undefined,
    onExit: () => undefined,
    ...overrides,
  };
}

function createHarness() {
  const choices = new MemoryChatChoices();
  const selections = new ChatSelectionManager(choices);
  const serial = new SerialQueue();
  let currentDriver: ChatDriver | undefined;
  const queue = new TurnQueue({
    choices,
    selections,
    boundaryWaitMs: 50,
    serialize: (_sessionId, _driver, job) => serial.run(job),
    isCurrentDriver: (_sessionId, driver) => currentDriver === driver,
    resolveAttachments: () => [],
  });

  const makeDriver = (
    overrides: {
      send?: ChatDriver["send"];
      recoverIdle?: () => Promise<boolean>;
      prepareSelection?: ChatDriver["prepareSelection"];
    } = {},
  ): ChatDriver => {
    const timeline = new ChatTimeline();
    const driver: ChatDriver = {
      sessionId: "s1",
      timeline,
      get state() {
        return timeline.state;
      },
      closed: false,
      start: () => undefined,
      stop: async () => undefined,
      send: overrides.send ?? (() => ({ id: "m1", outcome: Promise.resolve(null) })),
      abort: async () => undefined,
      respond: () => undefined,
      setModel: async (model) => {
        timeline.setState({ model: { provider: model.provider, id: model.id, name: model.id } });
      },
      setReasoning: async (level) => {
        timeline.setState({ reasoning: level });
      },
      ...(overrides.recoverIdle ? { recoverIdle: overrides.recoverIdle } : {}),
      ...(overrides.prepareSelection ? { prepareSelection: overrides.prepareSelection } : {}),
    };
    currentDriver = driver;
    return driver;
  };

  return { choices, selections, queue, makeDriver };
}

test("follow-ups wait for a settled boundary, dispatch in order, and remove completed rows", async () => {
  const { choices, queue, makeDriver } = createHarness();
  const sent: string[] = [];
  const driver = makeDriver({
    send: (text, _mode, _selection, _attachments, acceptedAt) => {
      expect(acceptedAt).toBe(1234);
      sent.push(text);
      return { id: `m-${sent.length}`, outcome: Promise.resolve(null) };
    },
  });
  queue.attach(driver, launchRequest(), driver.timeline, {
    requiresPreparationSignal: false,
    orderedTurnBoundaries: true,
  });
  driver.timeline.setState({
    turn: "working",
    model: { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet" },
  });

  const firstId = queue.enqueue("s1", driver, "first follow-up", undefined, 1234);
  const secondId = queue.enqueue("s1", driver, "second follow-up");
  expect(sent).toEqual([]);
  expect(queue.cancelQueued("s1", driver, secondId)).toEqual({
    text: "second follow-up",
    status: "canceled",
  });

  // Settling the running turn dispatches the remaining queued message.
  driver.timeline.setState({ turn: "settled" });
  await expect.poll(() => sent).toEqual(["first follow-up"]);

  // An in-flight entry cannot be cancelled once dispatched.
  expect(queue.cancelQueued("s1", driver, firstId)).toEqual({
    text: null,
    status: "not-queued",
    currentStatus: "accepted",
  });

  // Completing the queued turn removes it from the durable queue.
  driver.timeline.setState({ turn: "working" });
  driver.timeline.setState({ turn: "settled" });
  await expect.poll(() => choices.queue("s1")).toEqual([]);
});

test("a refused queued provider switch keeps its text, files and target for recovery", async () => {
  const { choices, queue, makeDriver } = createHarness();
  const sent: string[] = [];
  const driver = makeDriver({
    send: (text) => {
      sent.push(text);
      return { id: `m-${sent.length}`, outcome: Promise.resolve(null) };
    },
  });
  queue.attach(driver, launchRequest(), driver.timeline, {
    requiresPreparationSignal: false,
    orderedTurnBoundaries: true,
  });
  driver.timeline.setState({
    turn: "working",
    model: { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet" },
  });
  const target = {
    kind: "claude" as const,
    profileId: null,
    profileRevision: null,
    model: { provider: null, id: "claude-model" },
    level: null,
  };
  const id = queue.enqueueSwitch("s1", driver, "switch with a file", target, ["attachment-1"]);
  queue.setProviderSwitchHandler(async () => ({
    outcome: "refused",
    reason: "the profile changed",
  }));

  driver.timeline.setState({ turn: "settled" });
  await expect
    .poll(() => choices.queue("s1").map((entry) => [entry.id, entry.status]))
    .toEqual([[id, "undelivered"]]);
  expect(choices.queue("s1")[0]).toMatchObject({
    text: "switch with a file",
    attachmentIds: ["attachment-1"],
    switchTarget: target,
  });
  expect(sent).toEqual([]);
  expect(driver.timeline.state.model).toMatchObject({ id: "claude-sonnet" });

  // A reload sees the same recoverable row, still addressed by its captured target.
  queue.detach("s1", driver, { preserveQueue: true });
  const resumed = makeDriver();
  queue.attach(resumed, launchRequest({ how: "resume" }), resumed.timeline, {
    requiresPreparationSignal: false,
    orderedTurnBoundaries: true,
  });
  expect(resumed.timeline.state.queue?.[0]).toMatchObject({
    id,
    status: "undelivered",
    text: "switch with a file",
    attachmentIds: ["attachment-1"],
    switchTarget: target,
  });
});

test("a successful queued provider switch hands the payload over exactly once", async () => {
  const { choices, queue, makeDriver } = createHarness();
  const driver = makeDriver();
  queue.attach(driver, launchRequest(), driver.timeline, {
    requiresPreparationSignal: false,
    orderedTurnBoundaries: true,
  });
  driver.timeline.setState({
    turn: "working",
    model: { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet" },
  });
  let calls = 0;
  const entries: string[] = [];
  queue.setProviderSwitchHandler((_sessionId, entry) => {
    calls += 1;
    entries.push(entry.text);
    return { outcome: "transferred" };
  });
  queue.enqueueSwitch("s1", driver, "cut over once", {
    kind: "claude",
    profileId: null,
    profileRevision: null,
    model: null,
    level: null,
  });

  driver.timeline.setState({ turn: "settled" });
  await expect.poll(() => calls).toBe(1);
  await expect.poll(() => choices.queue("s1")).toEqual([]);
  expect(entries).toEqual(["cut over once"]);
});

test("a refused switch stops later rows from running on the old provider", async () => {
  const { choices, queue, makeDriver } = createHarness();
  const sent: string[] = [];
  const driver = makeDriver({
    send: (text) => {
      sent.push(text);
      return { id: `m-${sent.length}`, outcome: Promise.resolve(null) };
    },
  });
  queue.attach(driver, launchRequest(), driver.timeline, {
    requiresPreparationSignal: false,
    orderedTurnBoundaries: true,
  });
  driver.timeline.setState({
    turn: "working",
    model: { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet" },
  });
  queue.setProviderSwitchHandler(() => ({
    outcome: "refused",
    reason: "the profile changed",
  }));
  const switchId = queue.enqueueSwitch("s1", driver, "switch first", {
    kind: "claude",
    profileId: null,
    profileRevision: null,
    model: null,
    level: null,
  });
  const laterId = queue.enqueue("s1", driver, "belongs to the new agent");

  driver.timeline.setState({ turn: "settled" });
  await expect
    .poll(() => choices.queue("s1").map((entry) => [entry.id, entry.status]))
    .toEqual([
      [switchId, "undelivered"],
      [laterId, "undelivered"],
    ]);
  expect(sent).toEqual([]);
  expect(driver.timeline.state.model).toMatchObject({ id: "claude-sonnet" });

  // A new prompt is not refused as a second writer; the blocked row is not the queue head.
  await queue.sendPrompt("s1", driver, "new prompt");
  expect(sent).toEqual(["new prompt"]);
});

test("an explicit retry re-queues an undelivered switch exactly once", async () => {
  const { choices, queue, makeDriver } = createHarness();
  const driver = makeDriver();
  queue.attach(driver, launchRequest(), driver.timeline, {
    requiresPreparationSignal: false,
    orderedTurnBoundaries: true,
  });
  driver.timeline.setState({
    turn: "working",
    model: { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet" },
  });
  let calls = 0;
  let outcome: "refused" | "transferred" = "refused";
  queue.setProviderSwitchHandler(() => {
    calls += 1;
    return { outcome };
  });
  const id = queue.enqueueSwitch("s1", driver, "retry me", {
    kind: "claude",
    profileId: null,
    profileRevision: null,
    model: null,
    level: null,
  });
  driver.timeline.setState({ turn: "settled" });
  await expect.poll(() => calls).toBe(1);
  expect(choices.queue("s1")[0]).toMatchObject({ id, status: "undelivered" });

  // No automatic second attempt.
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(calls).toBe(1);

  outcome = "transferred";
  queue.retryQueuedSwitch("s1", driver, id);
  await expect.poll(() => calls).toBe(2);
  await expect.poll(() => choices.queue("s1")).toEqual([]);
  expect(calls).toBe(2);
});

test("a variant refusal keeps the attachment ids captured by the send", async () => {
  const { choices, queue, makeDriver } = createHarness();
  const driver = makeDriver({
    prepareSelection: async () => {
      throw new ChatVariantUnconfirmedError("high");
    },
  });
  choices.setSelection("s1", {
    model: { provider: "stub", id: "stub-model" },
    level: null,
    variant: { kind: "named", name: "high" },
  });
  queue.attach(driver, launchRequest({ kind: "opencode" }), driver.timeline, {
    requiresPreparationSignal: false,
    orderedTurnBoundaries: true,
  });

  await expect(
    queue.sendPrompt("s1", driver, "keep this refused file", ["attachment-1"]),
  ).rejects.toMatchObject({ name: "ChatVariantUnconfirmedError" });
  expect(choices.queue("s1")).toEqual([
    expect.objectContaining({
      text: "keep this refused file",
      attachmentIds: ["attachment-1"],
      status: "undelivered",
    }),
  ]);
});

test("a switch row a failed cutover could not start is restorable with its payload", () => {
  const { choices, queue, makeDriver } = createHarness();
  const driver = makeDriver();
  queue.attach(driver, launchRequest(), driver.timeline, {
    requiresPreparationSignal: false,
    orderedTurnBoundaries: true,
  });
  const entry: ChatQueuedMessage = {
    id: "queued:restore",
    text: "carry this back",
    attachmentIds: ["file-1"],
    selection: null,
    switchTarget: {
      kind: "claude",
      profileId: null,
      profileRevision: null,
      model: null,
      level: null,
    },
    status: "queued",
  };
  queue.restoreQueuedSwitch("s1", entry);
  expect(choices.queue("s1")).toEqual([{ ...entry, revision: 1, status: "undelivered" }]);
  expect(driver.timeline.state.queue).toContainEqual({
    ...entry,
    revision: 1,
    itemId: `chat:queue:${entry.id}`,
    status: "undelivered",
  });
});

test("a restored provider cutover keeps the row at the head and blocks later rows", async () => {
  const { choices, queue, makeDriver } = createHarness();
  const sent: string[] = [];
  const driver = makeDriver({
    send: (text) => {
      sent.push(text);
      return { id: `m-${sent.length}`, outcome: Promise.resolve(null) };
    },
  });
  queue.attach(driver, launchRequest(), driver.timeline, {
    requiresPreparationSignal: false,
    orderedTurnBoundaries: true,
  });
  driver.timeline.setState({
    turn: "working",
    model: { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet" },
  });
  let outcome: "restored" | "transferred" = "restored";
  const handled: string[] = [];
  const target = {
    kind: "claude" as const,
    profileId: "profile-1",
    profileRevision: "rev-1",
    model: { provider: null, id: "claude-model" },
    level: null,
  };
  queue.setProviderSwitchHandler((_sessionId, entry) => {
    handled.push(entry.text);
    queue.transferQueued("s1", entry.id);
    if (outcome === "restored") queue.restoreQueuedSwitch("s1", entry);
    return { outcome };
  });
  const id = queue.enqueueSwitch("s1", driver, "restore me", target, ["file-1"]);
  const laterId = queue.enqueue("s1", driver, "later row");
  driver.timeline.setState({ turn: "settled" });
  await expect
    .poll(() => choices.queue("s1").map((entry) => [entry.id, entry.status]))
    .toEqual([
      [id, "undelivered"],
      [laterId, "undelivered"],
    ]);
  expect(choices.queue("s1")[0]).toMatchObject({
    text: "restore me",
    attachmentIds: ["file-1"],
    switchTarget: target,
  });
  expect(sent).toEqual([]);

  outcome = "transferred";
  queue.retryQueuedSwitch("s1", driver, id);
  await expect.poll(() => handled).toEqual(["restore me", "restore me"]);
  await expect.poll(() => choices.queue("s1").map((entry) => entry.id)).toEqual([laterId]);
  expect(sent).toEqual([]);
});

test("a restored provider cutover with a detached control leaves the durable row", async () => {
  const { choices, queue, makeDriver } = createHarness();
  const driver = makeDriver();
  queue.attach(driver, launchRequest(), driver.timeline, {
    requiresPreparationSignal: false,
    orderedTurnBoundaries: true,
  });
  driver.timeline.setState({
    turn: "working",
    model: { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet" },
  });
  queue.setProviderSwitchHandler((_sessionId, entry) => {
    queue.transferQueued("s1", entry.id);
    queue.detach("s1", driver, { preserveQueue: true });
    queue.restoreQueuedSwitch("s1", entry);
    return { outcome: "restored" };
  });
  const target = {
    kind: "claude" as const,
    profileId: null,
    profileRevision: null,
    model: null,
    level: null,
  };
  const id = queue.enqueueSwitch("s1", driver, "detached restore", target, ["file-2"]);
  driver.timeline.setState({ turn: "settled" });
  await expect
    .poll(() => choices.queue("s1").map((entry) => [entry.id, entry.status]))
    .toEqual([[id, "undelivered"]]);
  expect(choices.queue("s1")[0]).toMatchObject({
    text: "detached restore",
    attachmentIds: ["file-2"],
    switchTarget: target,
  });
});

test("a refused switch and its halted later row have no stranded state after recovery", async () => {
  const { choices, queue, makeDriver } = createHarness();
  const driver = makeDriver();
  queue.attach(driver, launchRequest(), driver.timeline, {
    requiresPreparationSignal: false,
    orderedTurnBoundaries: true,
  });
  driver.timeline.setState({
    turn: "working",
    model: { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet" },
  });
  let outcome: "refused" | "transferred" = "refused";
  queue.setProviderSwitchHandler(() => ({ outcome }));
  const switchId = queue.enqueueSwitch("s1", driver, "switch", {
    kind: "claude",
    profileId: null,
    profileRevision: null,
    model: null,
    level: null,
  });
  const laterId = queue.enqueue("s1", driver, "later new-provider row");
  driver.timeline.setState({ turn: "settled" });
  await expect
    .poll(() => choices.queue("s1").map((entry) => entry.status))
    .toEqual(["undelivered", "undelivered"]);

  // The halted ordinary row is cancellable, returning its text instead of staying stranded.
  expect(queue.cancelQueued("s1", driver, laterId)).toEqual({
    text: "later new-provider row",
    status: "canceled",
  });
  expect(choices.queue("s1").map((entry) => entry.id)).toEqual([switchId]);

  outcome = "transferred";
  queue.retryQueuedSwitch("s1", driver, switchId);
  await expect.poll(() => choices.queue("s1")).toEqual([]);
});

test("a successful switch retry removes the stale not-sent transcript item", async () => {
  const { queue, makeDriver } = createHarness();
  const driver = makeDriver();
  queue.attach(driver, launchRequest(), driver.timeline, {
    requiresPreparationSignal: false,
    orderedTurnBoundaries: true,
  });
  driver.timeline.setState({
    turn: "working",
    model: { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet" },
  });
  queue.setProviderSwitchHandler(() => ({ outcome: "transferred" }));
  const id = queue.enqueueSwitch("s1", driver, "retry and clear", {
    kind: "claude",
    profileId: null,
    profileRevision: null,
    model: null,
    level: null,
  });
  driver.timeline.put({
    kind: "error",
    id: `chat:queue:${id}`,
    text: "This queued message was not sent: retry and clear",
  });
  driver.timeline.setState({ turn: "settled" });
  await expect.poll(() => queue.hasLiveControl("s1", driver)).toBe(true);
  await expect
    .poll(() => driver.timeline.snapshot().items.map((entry) => entry.item.id))
    .toEqual([]);
});

test("a successful cutover retires the refusal on the replacement timeline", async () => {
  const { queue, makeDriver } = createHarness();
  const oldDriver = makeDriver();
  queue.attach(oldDriver, launchRequest(), oldDriver.timeline, {
    requiresPreparationSignal: false,
    orderedTurnBoundaries: true,
  });
  oldDriver.timeline.setState({
    turn: "working",
    model: { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet" },
  });
  const replacement = makeDriver();
  const id = queue.enqueueSwitch("s1", oldDriver, "cutover clears me", {
    kind: "claude",
    profileId: null,
    profileRevision: null,
    model: null,
    level: null,
  });
  oldDriver.timeline.put({
    kind: "error",
    id: `chat:queue:${id}`,
    text: "This queued message was not sent",
  });
  replacement.timeline.put({
    kind: "error",
    id: `chat:queue:${id}`,
    text: "This queued message was not sent",
  });
  queue.setProviderSwitchHandler((_sessionId, entry) => {
    queue.transferQueued("s1", entry.id);
    queue.detach("s1", oldDriver, { preserveQueue: true });
    queue.attach(replacement, launchRequest(), replacement.timeline, {
      requiresPreparationSignal: false,
      orderedTurnBoundaries: true,
    });
    return { outcome: "transferred" };
  });
  oldDriver.timeline.setState({ turn: "settled" });

  await expect
    .poll(() => replacement.timeline.snapshot().items.map((entry) => entry.item.id))
    .toEqual([]);
});

test("an immediate prompt never appears as an editable follow-up in the chat stream", async () => {
  const { queue, makeDriver } = createHarness();
  const driver = makeDriver();
  queue.attach(driver, launchRequest(), driver.timeline, {
    requiresPreparationSignal: false,
    orderedTurnBoundaries: true,
  });
  const { sequence } = driver.timeline.snapshot();
  await queue.sendPrompt("s1", driver, "send now");
  const events = driver.timeline.eventsAfter(sequence);
  expect(events).toBeDefined();
  for (const { event } of events!) {
    if (event.type !== "state") continue;
    expect(event.state.queue).not.toContainEqual(
      expect.objectContaining({ text: "send now", status: "queued" }),
    );
    expect(event.state.followUp).not.toContain("send now");
  }
});

test("detaching with an in-flight attempt marks it uncertain until resumed idle recovery clears it", async () => {
  const { choices, queue, makeDriver } = createHarness();
  const receipt = deferred<Error | null>();
  const firstDriver = makeDriver({
    send: () => ({ id: "m1", outcome: receipt.promise }),
  });
  queue.attach(firstDriver, launchRequest(), firstDriver.timeline, {
    requiresPreparationSignal: false,
    orderedTurnBoundaries: true,
  });
  firstDriver.timeline.setState({
    model: { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet" },
  });

  await queue.sendPrompt("s1", firstDriver, "in-flight prompt");
  queue.detach("s1", firstDriver);
  expect(choices.queue("s1").map((entry) => entry.status)).toEqual(["uncertain"]);

  // On resume, later prompts stay blocked until recoverIdle confirms the reopened agent is idle.
  let idle = false;
  const resumedDriver = makeDriver({ recoverIdle: async () => idle });
  queue.attach(resumedDriver, launchRequest({ how: "resume" }), resumedDriver.timeline, {
    requiresPreparationSignal: false,
    orderedTurnBoundaries: true,
  });
  await expect(queue.sendPrompt("s1", resumedDriver, "blocked")).rejects.toThrow(/paused/);

  idle = true;
  queue.scheduleRecovery("s1");
  await expect
    .poll(() => choices.queue("s1").map((entry) => entry.status))
    .toEqual(["uncertain-idle"]);
});

test("a correlated native boundary proves delivery even after an unknown transport failure", async () => {
  const { choices, queue, makeDriver } = createHarness();
  const outcome = deferred<Error | null>();
  const boundary = deferred<"settled" | "aborted">();
  const driver = makeDriver({
    send: () => ({ id: "m1", outcome: outcome.promise, boundary: boundary.promise }),
  });
  queue.attach(driver, launchRequest(), driver.timeline, {
    requiresPreparationSignal: false,
    orderedTurnBoundaries: false,
  });
  driver.timeline.setState({
    model: { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet" },
  });

  await queue.sendPrompt("s1", driver, "prompt with lost receipt");
  outcome.resolve(new Error("socket dropped"));
  await expect.poll(() => choices.queue("s1").map((entry) => entry.status)).toEqual(["uncertain"]);

  // The native boundary correlates to this prompt, confirming delivery and releasing the queue.
  boundary.resolve("settled");
  await expect.poll(() => choices.queue("s1")).toEqual([]);
});

test("editQueued updates in place, checks revision, and refuses non-queued or empty edits", async () => {
  const { choices, queue, makeDriver } = createHarness();
  const driver = makeDriver();
  queue.attach(driver, launchRequest(), driver.timeline, {
    requiresPreparationSignal: false,
    orderedTurnBoundaries: true,
  });
  driver.timeline.setState({
    turn: "working",
    model: { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet" },
  });

  const firstId = queue.enqueue("s1", driver, "first", undefined, 1000);
  const secondId = queue.enqueue("s1", driver, "second", undefined, 2000);

  const updated = queue.editQueued("s1", driver, firstId, "first edited", undefined, 1);
  expect(updated).toMatchObject({
    status: "updated",
    entry: { id: firstId, text: "first edited", revision: 2, acceptedAt: 1000 },
  });
  expect(choices.queue("s1").map((entry) => entry.id)).toEqual([firstId, secondId]);

  // Stale revision is rejected without mutating the row.
  expect(queue.editQueued("s1", driver, firstId, "stale", undefined, 1)).toEqual({
    status: "unavailable",
    reason: "stale-revision",
    currentStatus: "queued",
  });

  // Empty text with no attachments is rejected.
  expect(() => queue.editQueued("s1", driver, firstId, "   ")).toThrow(/text or an attachment/i);

  // Missing row returns not-found.
  expect(queue.editQueued("s1", driver, "queued:missing", "nope")).toEqual({
    status: "unavailable",
    reason: "not-found",
  });

  // Once dispatching starts, editQueued reports not-queued without mutating.
  driver.timeline.setState({ turn: "settled" });
  await expect
    .poll(() => choices.queue("s1").find((entry) => entry.id === firstId)?.status)
    .toBe("accepted");
  expect(queue.editQueued("s1", driver, firstId, "too late")).toEqual({
    status: "unavailable",
    reason: "not-queued",
    currentStatus: "accepted",
  });
});

test("sendQueuedNow steers when working and compatible, or refuses mismatched/unsupported/switch rows", async () => {
  const sent: Array<{ text: string; mode: string }> = [];
  const { choices, queue, makeDriver } = createHarness();
  const driver = makeDriver({
    send: (text, mode) => {
      sent.push({ text, mode });
      return { id: `m:${sent.length}`, outcome: Promise.resolve(null) };
    },
  });
  queue.attach(driver, launchRequest(), driver.timeline, {
    requiresPreparationSignal: false,
    orderedTurnBoundaries: true,
  });
  driver.timeline.setState({
    turn: "working",
    model: { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet" },
    reasoning: null,
  });

  const compatibleId = queue.enqueue("s1", driver, "steer me");
  const switchId = queue.enqueueSwitch("s1", driver, "switch me", {
    kind: "claude",
    profileId: null,
    profileRevision: null,
    model: null,
    level: null,
  });

  // Switch row cannot be steered.
  expect(await queue.sendQueuedNow("s1", driver, switchId, { steer: true })).toMatchObject({
    status: "unavailable",
    reason: "switch-cannot-steer",
  });

  // Unsupported driver refuses steer.
  expect(await queue.sendQueuedNow("s1", driver, compatibleId, { steer: false })).toMatchObject({
    status: "unavailable",
    reason: "steer-unsupported",
  });

  // Active model mismatch refuses steer.
  driver.timeline.setState({
    model: { provider: "anthropic", id: "claude-opus", name: "Claude Opus" },
  });
  expect(await queue.sendQueuedNow("s1", driver, compatibleId, { steer: true })).toMatchObject({
    status: "unavailable",
    reason: "target-mismatch",
  });

  // Matching active model steers and removes the row atomically.
  driver.timeline.setState({
    model: { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet" },
  });
  expect(await queue.sendQueuedNow("s1", driver, compatibleId, { steer: true })).toEqual({
    status: "steered",
    entryId: compatibleId,
  });
  expect(sent).toEqual([{ text: "steer me", mode: "steer" }]);
  expect(choices.queue("s1").map((entry) => entry.id)).toEqual([switchId]);
});

test("sendBlocked tracks blocking states and clears on uncertain-idle recovery (scenario 014)", async () => {
  const { choices, queue, makeDriver } = createHarness();
  const receipt = deferred<Error | null>();
  const firstDriver = makeDriver({
    send: () => ({ id: "m1", outcome: receipt.promise }),
  });
  queue.attach(firstDriver, launchRequest(), firstDriver.timeline, {
    requiresPreparationSignal: false,
    orderedTurnBoundaries: true,
  });
  firstDriver.timeline.setState({
    model: { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet" },
  });

  await queue.sendPrompt("s1", firstDriver, "in-flight");
  expect(firstDriver.timeline.state.sendBlocked?.reason).toBe("dispatching");
  queue.detach("s1", firstDriver);

  const resumedDriver = makeDriver({ recoverIdle: async () => true });
  queue.attach(resumedDriver, launchRequest({ how: "resume" }), resumedDriver.timeline, {
    requiresPreparationSignal: false,
    orderedTurnBoundaries: true,
  });
  expect(resumedDriver.timeline.state.sendBlocked?.reason).toBe("delivery-uncertain");

  queue.scheduleRecovery("s1");
  await expect
    .poll(() => choices.queue("s1").map((entry) => entry.status))
    .toEqual(["uncertain-idle"]);
  // Once idle is confirmed, uncertain-idle is no longer blocking.
  expect(resumedDriver.timeline.state.sendBlocked).toBeNull();
});
