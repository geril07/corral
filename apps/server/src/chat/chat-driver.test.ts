import type {
  ChatAnswer,
  ChatDriverCapabilities,
  ChatModel,
  ChatModelRef,
  ChatModelSelection,
  ChatSessionState,
  ChatStreamMessage,
} from "@corral/protocol/chat";
import type { AgentKind, ChatSendMode } from "@corral/protocol/rpc";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import type {
  ChatDriver,
  ChatDriverRegistration,
  ChatDriverStart,
  ChatDriverRegistry,
  ChatLaunchFacts,
  ChatSendReceipt,
} from "./chat-driver.ts";
import {
  ChatLaunchError,
  ChatReasoningUnsupportedError,
  ChatRefusalError,
  ChatUnavailableError,
  type ChatSubject,
} from "./chat-errors.ts";
import { MemoryChatChoices } from "./chat-choices.ts";
import { ChatService } from "./chat-service.ts";
import { piChatArgs } from "./pi-driver.ts";
import { CHAT_DRIVER_REGISTRY } from "./chat-drivers.ts";
import { floorPath, readFloor, SEQUENCE_BLOCK } from "./sequence-floor.ts";
import { ChatTimeline } from "./timeline.ts";
import { recordWriter, writerPath } from "./writer-claim.ts";

/**
 * A second driver, deliberately trivial: a timeline that echoes, one sleeping child and nothing
 * else — no provider protocol, no supervision of its own. It exists to prove the extraction: a new
 * agent is a `ChatDriver` implementation plus one registry line, while the launch claim, the
 * timeline's start, the writer record, the exit bookkeeping and the refusal vocabulary stay in
 * `ChatService`, where a driver cannot get them wrong. `claude` is C2's kind, which this build
 * ships no product driver for.
 */
class EchoDriver implements ChatDriver {
  readonly timeline: ChatTimeline;
  readonly #launch: ChatDriverStart;
  #child: ChildProcess | undefined;
  #closed = false;
  #items = 0;

  constructor(launch: ChatDriverStart) {
    this.#launch = launch;
    this.timeline = launch.timeline;
  }

  get sessionId(): string {
    return this.#launch.sessionId;
  }

  get pid(): number | undefined {
    return this.#child?.pid;
  }

  get args(): string[] {
    return this.#launch.args;
  }

  get state(): ChatSessionState {
    return this.timeline.state;
  }

  get closed(): boolean {
    return this.#closed;
  }

  start(): void {
    // A real, trivial process: the point is that the persisted record names the process this
    // driver holds, as pi's child does, while the record's path and identity stay the service's.
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    this.#child = child;
    if (child.pid !== undefined) this.#launch.writer.record(child.pid);
    this.#launch.onStatus({ state: "idle", updatedAt: Date.now() });
    // The launch prompt, if any, is the first user message — the driver's own rule, as pi's is.
    if (this.#launch.prompt !== null) this.send(this.#launch.prompt, "prompt");
  }

  async stop(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const child = this.#child;
    if (child !== undefined && !hasExited(child)) {
      child.kill("SIGKILL");
      await new Promise<void>((resolve) => child.once("close", () => resolve()));
    }
    this.#launch.writer.release();
    this.timeline.close();
    this.#launch.onExit(null);
  }

  send(text: string, mode: ChatSendMode): ChatSendReceipt {
    if (mode === "prompt") this.timeline.setState({ turn: "working" });
    this.#items += 1;
    const itemId = `echo-${this.#items}`;
    this.timeline.put({ kind: "user-message", id: itemId, text });
    this.timeline.put({
      kind: "assistant-message",
      id: `${itemId}-answer`,
      text: `echo: ${text}`,
      streaming: false,
    });
    if (mode === "prompt") this.timeline.setState({ turn: "settled" });
    return { id: itemId, outcome: Promise.resolve(null) };
  }

  async abort(): Promise<void> {
    this.timeline.setState({ turn: "aborted" });
  }

  respond(_itemId: string, _value: ChatAnswer): void {}

  async setModel(model: ChatModelRef): Promise<void> {
    const entry = this.timeline.state.models.find(
      (candidate) => candidate.id === model.id && candidate.provider === model.provider,
    );
    this.timeline.setState({
      model: entry ?? { ...model, name: model.id },
      reasoningLevels: entry?.reasoningLevels ?? [],
      reasoning: null,
    });
  }

  async setReasoning(level: string): Promise<void> {
    this.timeline.setState({ reasoning: level });
  }
}

interface Harness {
  registry: ChatDriverRegistry;
  /** Every frontend this registry built, in order: a launch can be counted without a child. */
  started: EchoDriver[];
}

function echoRegistration(started: EchoDriver[]): ChatDriverRegistration {
  return {
    orderedTurnBoundaries: true,
    capabilities: {
      steer: false,
      followUp: false,
      approvals: false,
      modelSwitch: true,
      reasoningLevels: true,
      terminalView: "both-live",
    },
    args: (facts: ChatLaunchFacts) => ["--echo", facts.how, facts.agentSessionId ?? "new"],
    create: (launch) => {
      const driver = new EchoDriver(launch);
      started.push(driver);
      return driver;
    },
  };
}

function echoRegistry(): Harness {
  const started: EchoDriver[] = [];
  return {
    registry: { ...CHAT_DRIVER_REGISTRY, claude: echoRegistration(started) },
    started,
  };
}

/**
 * A both-live frontend whose start reports one model and whose handoff read reports another, the
 * shape of a terminal changing the native model while chat stayed live. Its `send` keeps the
 * per-turn selection so a test can say whether a plain prompt carried an override.
 */
class HandoffDriver extends EchoDriver {
  readonly sent: string[] = [];
  readonly sentSelections: (ChatModelSelection | null)[] = [];
  readonly #initial: ChatModel;
  readonly #native: ChatModel | null;

  constructor(launch: ChatDriverStart, initial: ChatModel, native: ChatModel | null) {
    super(launch);
    this.#initial = initial;
    this.#native = native;
  }

  override start(): void {
    super.start();
    this.timeline.setState({ model: this.#initial, models: [this.#initial] });
  }

  override send(
    text: string,
    mode: ChatSendMode,
    selection?: ChatModelSelection | null,
  ): ChatSendReceipt {
    this.sent.push(text);
    this.sentSelections.push(selection ?? null);
    return super.send(text, mode);
  }

  async reconcileNativeSelection(): Promise<void> {
    this.timeline.setState({
      model: this.#native,
      models: this.#native === null ? [] : [this.#native],
    });
  }
}

function handoffRegistry(
  initial: ChatModel,
  native: ChatModel | null,
): { registry: ChatDriverRegistry; started: HandoffDriver[] } {
  const started: HandoffDriver[] = [];
  return {
    registry: {
      ...CHAT_DRIVER_REGISTRY,
      claude: {
        ...echoRegistration([]),
        create: (launch) => {
          const driver = new HandoffDriver(launch, initial, native);
          started.push(driver);
          return driver;
        },
      },
    },
    started,
  };
}

/**
 * A driver whose whole-turn answer is the test's to give, as an agent that answers a probe on its
 * own schedule is its own: `send` reports `working` and a boundary that stays pending until
 * `confirmBoundary`. That is the shape a prompt meets when the turn is already published settled
 * and the driver has not answered yet.
 */
class BoundaryDriver implements ChatDriver {
  readonly timeline: ChatTimeline;
  readonly sent: string[] = [];
  readonly #launch: ChatDriverStart;
  #closed = false;
  #boundary: PromiseWithResolvers<"settled" | "aborted"> | null = null;
  #outcome: PromiseWithResolvers<Error | null> | null = null;
  /** Keep the receipt unconfirmed until `deliver`, as a lost prompt answer does. */
  holdDelivery = false;

  constructor(launch: ChatDriverStart) {
    this.#launch = launch;
    this.timeline = launch.timeline;
  }

  get sessionId(): string {
    return this.#launch.sessionId;
  }

  get state(): ChatSessionState {
    return this.timeline.state;
  }

  get closed(): boolean {
    return this.#closed;
  }

  start(): void {
    const model = { provider: "stub", id: "stub-1", name: "Stub 1" };
    this.timeline.setState({ model, models: [model] });
    this.#launch.onStatus({ state: "idle", updatedAt: Date.now() });
  }

  async stop(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.timeline.close();
    this.#launch.onExit(null);
  }

  send(text: string, mode: ChatSendMode): ChatSendReceipt {
    this.sent.push(text);
    const id = `boundary-${this.sent.length}`;
    this.timeline.put({ kind: "user-message", id, text });
    if (mode !== "prompt") return { id, outcome: Promise.resolve(null) };
    this.timeline.setState({ turn: "working" });
    const boundary = Promise.withResolvers<"settled" | "aborted">();
    this.#boundary = boundary;
    const outcome = this.holdDelivery
      ? (this.#outcome = Promise.withResolvers<Error | null>()).promise
      : Promise.resolve(null);
    return { id, outcome, boundary: boundary.promise };
  }

  /** The agent's own whole-turn answer. */
  confirmBoundary(): void {
    this.#boundary?.resolve("settled");
  }

  /** The agent's answer about a held delivery. */
  deliver(): void {
    this.#outcome?.resolve(null);
  }

  async abort(): Promise<void> {
    this.timeline.setState({ turn: "aborted" });
  }

  respond(): void {}

  async setModel(model: ChatModelRef): Promise<void> {
    this.timeline.setState({ model: { ...model, name: model.id } });
  }

  async setReasoning(level: string): Promise<void> {
    this.timeline.setState({ reasoning: level });
  }
}

function boundaryRegistry(): { registry: ChatDriverRegistry; started: BoundaryDriver[] } {
  const started: BoundaryDriver[] = [];
  return {
    registry: {
      ...CHAT_DRIVER_REGISTRY,
      claude: {
        capabilities: {
          steer: false,
          followUp: false,
          approvals: false,
          modelSwitch: true,
          reasoningLevels: true,
          terminalView: "handoff-only",
        },
        args: () => ["--boundary"],
        create: (launch) => {
          const driver = new BoundaryDriver(launch);
          started.push(driver);
          return driver;
        },
      },
    },
    started,
  };
}

test("a catalog refresh with unchanged offers does not repeatedly prepare the selection", async () => {
  const harness = boundaryRegistry();
  const chat = chatService(harness);
  const session = subject("catalog-loop", "claude");
  try {
    await chat.launch(request("catalog-loop", "claude"));
    const driver = harness.started[0]!;
    driver.timeline.setState({ reasoningStatus: "ready" });
    await flushPasses();
    let preparations = 0;
    Object.assign(driver, {
      prepareSelection: async () => {
        preparations += 1;
        // Stop the reproduction if the service schedules itself indefinitely.
        if (preparations < 4) {
          driver.timeline.setState({ modelsStatus: "loading", reasoningStatus: "loading" });
          driver.timeline.setState({ modelsStatus: "ready", reasoningStatus: "ready" });
        }
      },
    });
    await chat.setModel(session, { provider: "stub", id: "stub-1" });
    await flushPasses();
    expect(preparations).toBe(1);
  } finally {
    await chat.closeAll();
  }
});

test.each(["prompt", "exit"] as const)(
  "a queued turn precedes a later prompt after the shared terminal releases it (%s)",
  async (wake) => {
    const harness = boundaryRegistry();
    harness.registry.claude!.capabilities.terminalView = "both-live";
    const chat = chatService(harness);
    let terminalLive = false;
    const session = subject("fifo", "claude");
    try {
      await chat.launch({ ...request("fifo", "claude"), terminalLive: () => terminalLive });
      const driver = harness.started[0]!;
      await chat.send(session, "A", "prompt");
      await expect.poll(() => driver.state.queue?.[0]?.status).toBe("accepted");
      await chat.send(session, "B", "follow-up");
      terminalLive = true;
      driver.timeline.setState({ turn: "settled" });
      driver.confirmBoundary();
      await expect.poll(() => driver.state.queue?.map((entry) => entry.text)).toEqual(["B"]);
      expect(driver.sent).toEqual(["A"]);
      terminalLive = false;
      if (wake === "exit") {
        chat.terminalExited("fifo");
        await vi.waitFor(() => {
          if (driver.sent.length !== 2) throw new Error("queued turn has not started");
        });
      }
      await expect(chat.send(session, "C", "prompt")).rejects.toThrow("previous turn");
      expect(driver.sent).toEqual(["A", "B"]);
    } finally {
      await chat.closeAll();
    }
  },
);

test("terminal exit cannot release a queued turn with unconfirmed delivery", async () => {
  const harness = boundaryRegistry();
  harness.registry.claude!.capabilities.terminalView = "both-live";
  const chat = chatService(harness);
  let terminalLive = false;
  const session = subject("fifo-uncertain", "claude");
  try {
    await chat.launch({ ...request("fifo-uncertain", "claude"), terminalLive: () => terminalLive });
    const driver = harness.started[0]!;
    driver.holdDelivery = true;
    await chat.send(session, "A", "prompt");
    await chat.send(session, "B", "follow-up");
    terminalLive = true;
    driver.timeline.setState({ turn: "settled" });
    chat.terminalExited("fifo-uncertain");
    terminalLive = false;
    chat.terminalExited("fifo-uncertain");
    await expect(chat.send(session, "C", "prompt")).rejects.toThrow("previous turn");
    expect(driver.sent).toEqual(["A"]);
    expect(driver.state.queue?.find((entry) => entry.text === "B")?.status).toBe("queued");
  } finally {
    await chat.closeAll();
  }
});

test("a terminal opening during selection prevents a queued prompt from dispatching", async () => {
  const harness = boundaryRegistry();
  harness.registry.claude!.capabilities.terminalView = "both-live";
  const chat = chatService(harness);
  let terminalLive = false;
  const session = subject("terminal-race", "claude");
  const b = { provider: "stub", id: "b" };
  try {
    await chat.launch({
      ...request("terminal-race", "claude"),
      terminalLive: () => terminalLive,
    });
    const driver = harness.started[0]!;
    driver.timeline.setState({ models: [...driver.state.models, { ...b, name: "B" }] });
    await chat.send(session, "A", "prompt");
    await chat.setModel(session, b);
    await chat.send(session, "B", "follow-up");
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    driver.setModel = async (model) => {
      started.resolve();
      await release.promise;
      driver.timeline.setState({ model: { ...model, name: model.id } });
    };
    driver.timeline.setState({ turn: "settled" });
    driver.confirmBoundary();
    await started.promise;
    terminalLive = true;
    release.resolve();
    await flushPasses();
    expect(driver.sent).toEqual(["A"]);
    expect(driver.state.queue?.find((entry) => entry.text === "B")?.status).toBe("queued");
    terminalLive = false;
    chat.terminalExited("terminal-race");
    await vi.waitFor(() => expect(driver.sent).toEqual(["A", "B"]));
  } finally {
    await chat.closeAll();
  }
});

test("a later prompt does not inherit an unavailable queued selection's issue", async () => {
  const harness = boundaryRegistry();
  harness.registry.claude!.capabilities.terminalView = "both-live";
  const chat = chatService(harness);
  let terminalLive = false;
  const session = subject("fifo-unavailable", "claude");
  const b = { provider: "stub", id: "b" };
  const c = { provider: "stub", id: "c" };
  try {
    await chat.launch({
      ...request("fifo-unavailable", "claude"),
      terminalLive: () => terminalLive,
    });
    const driver = harness.started[0]!;
    driver.timeline.setState({
      models: [
        { provider: "stub", id: "stub-1", name: "A" },
        { ...b, name: "B", reasoningLevels: ["high"] },
        { ...c, name: "C" },
      ],
    });
    await chat.send(session, "A", "prompt");
    await chat.setModel(session, b, "high");
    await chat.send(session, "B", "follow-up");
    await chat.setModel(session, c);
    terminalLive = true;
    driver.timeline.setState({ turn: "settled" });
    driver.confirmBoundary();
    await expect.poll(() => driver.state.queue?.map((entry) => entry.text)).toEqual(["B"]);
    driver.timeline.setState({ reasoningLevels: [] });
    terminalLive = false;
    await chat.send(session, "C", "prompt");
    expect(driver.sent).toEqual(["A", "C"]);
    expect(driver.state.queue?.find((entry) => entry.text === "B")?.status).toBe("undelivered");
    expect(driver.state.selectionIssue).toBeNull();
    expect(driver.timeline.snapshot().items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "error", text: expect.stringContaining("B") }),
      ]),
    );
  } finally {
    await chat.closeAll();
  }
});

test("selection issues follow the selected model and level during a running turn", async () => {
  const harness = boundaryRegistry();
  const chat = chatService(harness);
  const session = subject("selection-owner", "claude");
  const b = { provider: "stub", id: "b" };
  const c = { provider: "stub", id: "c" };
  try {
    await chat.launch(request("selection-owner", "claude"));
    const driver = harness.started[0]!;
    driver.timeline.setState({
      models: [
        { provider: "stub", id: "stub-1", name: "A" },
        { ...b, name: "B", reasoningLevels: ["low"] },
        { ...c, name: "C", reasoningLevels: ["low"] },
      ],
      reasoningLevels: ["high"],
    });
    await chat.send(session, "A", "prompt");
    await expect(chat.setModel(session, b, "max")).rejects.toThrow('thinking level "max"');
    expect(driver.state.selectionIssue).toEqual({ level: "max", reason: "unavailable" });
    driver.timeline.setState({ reasoning: "high" });
    expect(driver.state.selectionIssue).toEqual({ level: "max", reason: "unavailable" });
    await expect(chat.setModel(session, b, "max")).rejects.toThrow('thinking level "max"');
    expect(driver.state.selectionIssue).toEqual({ level: "max", reason: "unavailable" });
    await expect(chat.send(session, "blocked", "follow-up")).rejects.toThrow(
      'thinking level "max"',
    );
    await chat.setModel(session, c);
    expect(driver.state.selectionIssue).toBeNull();
    await chat.send(session, "C", "follow-up");
    expect(driver.state.queue?.find((entry) => entry.text === "C")?.selection).toEqual({
      model: c,
      level: null,
    });
    await expect(chat.setReasoning(session, "max")).rejects.toThrow('thinking level "max"');
    expect(driver.state.selectionIssue).toEqual({ level: "max", reason: "unavailable" });
    await expect(chat.send(session, "blocked again", "follow-up")).rejects.toThrow(
      'thinking level "max"',
    );
    expect(chat.rememberedLevel({ kind: "claude", profileId: null }, b)).toBeNull();
  } finally {
    await chat.closeAll();
  }
});

/** Lets the service's scheduled passes run: one macrotask drains their microtasks. */
function flushPasses(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "corral-chat-driver-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function chatService(
  harness?: { registry: ChatDriverRegistry; started: ChatDriver[] },
  choices?: MemoryChatChoices,
  boundaryWaitMs?: number,
): ChatService {
  return new ChatService({
    dataDir: root,
    ...(choices === undefined ? {} : { choices }),
    timeouts: {
      dialogTimeoutMs: 1000,
      readyTimeoutMs: 2000,
      exitGraceMs: 500,
      writerWaitMs: 1000,
      ...(boundaryWaitMs === undefined ? {} : { boundaryWaitMs }),
    },
    ...(harness === undefined ? {} : { drivers: harness.registry }),
  });
}

function request(sessionId: string, kind: AgentKind, prompt: string | null = null) {
  return {
    sessionId,
    kind,
    command: "agent",
    cwd: root,
    env: {},
    model: "stub-1",
    provider: "stub",
    agentSessionId: "conversation-1",
    how: "resume" as const,
    prompt,
    onStatus: () => undefined,
    onExit: () => undefined,
  };
}

/** A running chat session of one agent, as the session service would report it. */
function subject(sessionId: string, kind: "pi" | "claude"): ChatSubject {
  return { sessionId, view: "chat", kind, state: "running" };
}

/** The first message of a watch, or `done` when the deadline passed with no event at all. */
async function firstMessage(
  service: ChatService,
  sessionId: string,
  kind: "pi" | "claude",
  after?: number,
): Promise<ChatStreamMessage | undefined> {
  const signal = AbortSignal.timeout(2000);
  const watch = service.watch(subject(sessionId, kind), after, signal);
  const first = await watch.next();
  await watch.return(undefined);
  return first.done === true ? undefined : first.value;
}

test("a driver is one registry entry: it answers chat.capabilities and starts through the service", async () => {
  const harness = echoRegistry();
  const chat = chatService(harness);
  try {
    // The record is the driver's declaration, the kind is the registry's key.
    expect(recordsOf(chat.capabilities())).toEqual([
      "claude:both-live:modelSwitch,reasoningLevels",
      "codex:both-live:steer,followUp,approvals,modelSwitch,modelRefresh,reasoningLevels",
      "pi:handoff-only:steer,followUp,approvals,modelSwitch,reasoningLevels",
      "opencode:both-live:steer,followUp,approvals,modelSwitch,variants",
    ]);
    expect(chat.hasDriver("claude")).toBe(true);

    await chat.launch(request("echo-1", "claude", "hello"));
    expect(harness.started).toHaveLength(1);

    // The service built the launch: the driver only shapes its own argv, and it saw ours.
    expect(harness.started[0]!.args).toEqual(["--echo", "resume", "conversation-1"]);
    // The release of the prompt is the driver's own rule, as pi's is.
    const first = await firstMessage(chat, "echo-1", "claude");
    expect(first?.type).toBe("snapshot");
    expect(first?.type === "snapshot" ? first.snapshot.items : []).toMatchObject([
      { kind: "user-message", id: "echo-1", text: "hello" },
      { kind: "assistant-message", text: "echo: hello" },
    ]);

    // A send goes through the driver and comes back as an item id, as the contract promises.
    expect(await chat.send(subject("echo-1", "claude"), "again", "steer")).toBe("echo-2");
  } finally {
    await chat.closeAll();
  }
});

test("a handoff attach blocks on the native read, drops the stale choice and keeps queued rows", async () => {
  const stale = { provider: "stub", id: "stale", name: "Stale" };
  const native = { provider: "other", id: "native", name: "Native" };
  const choices = new MemoryChatChoices();
  const sessionId = "handoff-state";
  choices.setSelection(sessionId, {
    model: { provider: stale.provider, id: stale.id },
    level: "high",
  });
  const queued = {
    id: "queued:kept",
    text: "queued before the handoff",
    selection: { model: { provider: stale.provider, id: stale.id }, level: "high" as const },
    status: "undelivered" as const,
  };
  choices.enqueue(sessionId, queued);
  const harness = handoffRegistry(stale, native);
  const chat = chatService(harness, choices);
  const session = subject(sessionId, "claude");
  try {
    await chat.launch({ ...request(sessionId, "claude"), existingConversation: true });
    const driver = harness.started[0]!;
    // Re-projection and a concurrent send cannot apply the saved choice before the native read.
    await expect(chat.send(session, "before the read", "prompt")).rejects.toThrow("previous turn");
    await expect(chat.send(session, "steer before the read", "steer")).rejects.toThrow(
      "previous turn",
    );
    expect(driver.sent).toEqual([]);

    await chat.reconcileHandoff(sessionId);
    const first = await firstMessage(chat, sessionId, "claude");
    const state = first?.type === "snapshot" ? first.snapshot.state : undefined;
    expect(state?.model).toMatchObject({ provider: native.provider, id: native.id });
    expect(state?.selection).toBeNull();
    expect(choices.selection(sessionId)).toBeNull();
    // The row keeps the selection it captured; the handoff clears only the next-turn choice.
    expect(choices.queue(sessionId)).toEqual([queued]);

    // A plain prompt inherits the native model rather than writing B back.
    await chat.send(session, "plain after the handoff", "prompt");
    expect(driver.sentSelections.at(-1)).toBeNull();

    const chosen = { provider: "stub", id: "chosen", name: "Chosen" };
    driver.timeline.setState({ models: [native, chosen] });
    await chat.setModel(session, { provider: chosen.provider, id: chosen.id });
    expect(choices.selection(sessionId)).toEqual({
      model: { provider: chosen.provider, id: chosen.id },
      level: null,
    });
    await chat.send(session, "after the fresh choice", "prompt");
    expect(driver.sent).toContain("after the fresh choice");
    expect(driver.sentSelections.at(-1)).toEqual({
      model: { provider: chosen.provider, id: chosen.id },
      level: null,
    });
  } finally {
    await chat.closeAll();
  }
});

test("a handoff rejected at its final readiness check keeps the saved choice and its queue", async () => {
  const stale = { provider: "stub", id: "stale", name: "Stale" };
  const selection = { model: { provider: stale.provider, id: stale.id }, level: "high" as const };
  const choices = new MemoryChatChoices();
  const sessionId = "handoff-rejected";
  choices.setSelection(sessionId, selection);
  const queued = {
    id: "queued:kept",
    text: "queued before the rejected handoff",
    selection,
    status: "undelivered" as const,
  };
  choices.enqueue(sessionId, queued);
  const harness = handoffRegistry(stale, { provider: "other", id: "native", name: "Native" });
  const chat = chatService(harness, choices);
  const session = subject(sessionId, "claude");
  try {
    await chat.launch({ ...request(sessionId, "claude"), existingConversation: true });
    const driver = harness.started[0]!;
    await expect(
      chat.reconcileHandoff(sessionId, {
        beforeCommit: async () => {
          throw new Error("the terminal started work");
        },
      }),
    ).rejects.toThrow("the terminal started work");
    // A rejected handoff never reaches the commit: the next-turn choice and the queue row keep
    // their captured selection.
    expect(choices.selection(sessionId)).toEqual(selection);
    expect(choices.queue(sessionId)).toEqual([queued]);
    // Its block is released too, so the caller can roll back without pinning later turns.
    await chat.send(session, "after the rejected handoff", "prompt");
    expect(driver.sent).toContain("after the rejected handoff");
  } finally {
    await chat.closeAll();
  }
});

test("a frontend that stops while the final readiness check is held retires nothing and keeps the choice", async () => {
  const stale = { provider: "stub", id: "stale", name: "Stale" };
  const selection = { model: { provider: stale.provider, id: stale.id }, level: null };
  const choices = new MemoryChatChoices();
  const sessionId = "handoff-lost-at-final-check";
  choices.setSelection(sessionId, selection);
  const harness = handoffRegistry(stale, { provider: "other", id: "native", name: "Native" });
  const chat = chatService(harness, choices);
  const checking = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const retired = vi.fn<() => Promise<void>>(async () => undefined);
  try {
    await chat.launch({ ...request(sessionId, "claude"), existingConversation: true });
    const handoff = chat.reconcileHandoff(sessionId, {
      // The readiness check waits on the terminal; the frontend dies while it is in flight.
      beforeCommit: async () => {
        checking.resolve();
        await release.promise;
      },
      retire: retired,
    });
    await checking.promise;
    await chat.stop(sessionId);
    release.resolve();
    await expect(handoff).rejects.toThrow("frontend");
    // A dead frontend must not cost the terminal: retirement is a separate act after the re-check.
    expect(retired).not.toHaveBeenCalled();
    expect(choices.selection(sessionId)).toEqual(selection);
  } finally {
    release.resolve();
    await chat.closeAll();
  }
});

test("a frontend that stops once retirement began is not recorded as a successful handoff", async () => {
  const stale = { provider: "stub", id: "stale", name: "Stale" };
  const selection = { model: { provider: stale.provider, id: stale.id }, level: null };
  const choices = new MemoryChatChoices();
  const sessionId = "handoff-lost-at-retirement";
  choices.setSelection(sessionId, selection);
  const harness = handoffRegistry(stale, { provider: "other", id: "native", name: "Native" });
  const chat = chatService(harness, choices);
  const retired = vi.fn<() => Promise<void>>(async () => {
    // The terminal close has begun and cannot be undone when the frontend exits.
    await chat.stop(sessionId);
  });
  try {
    await chat.launch({ ...request(sessionId, "claude"), existingConversation: true });
    await expect(chat.reconcileHandoff(sessionId, { retire: retired })).rejects.toThrow("frontend");
    expect(retired).toHaveBeenCalledOnce();
    // The retirement was irreversible, but the choice is not erased and no success is reported.
    expect(choices.selection(sessionId)).toEqual(selection);
  } finally {
    await chat.closeAll();
  }
});

test("a handoff whose native model cannot be read sends no model or effort override", async () => {
  const stale = { provider: "stub", id: "stale", name: "Stale" };
  const choices = new MemoryChatChoices();
  const sessionId = "handoff-unknown";
  choices.setSelection(sessionId, {
    model: { provider: stale.provider, id: stale.id },
    level: "high",
  });
  const harness = handoffRegistry(stale, null);
  const chat = chatService(harness, choices);
  const session = subject(sessionId, "claude");
  try {
    await chat.launch({ ...request(sessionId, "claude"), existingConversation: true });
    await chat.reconcileHandoff(sessionId);
    const first = await firstMessage(chat, sessionId, "claude");
    const state = first?.type === "snapshot" ? first.snapshot.state : undefined;
    expect(state?.model).toBeNull();
    expect(state?.selection).toBeNull();
    await chat.send(session, "plain prompt", "prompt");
    expect(harness.started[0]!.sentSelections).toEqual([null]);
  } finally {
    await chat.closeAll();
  }
});

test("a handoff whose native read throws on a live frontend still drops the choice", async () => {
  const stale = { provider: "stub", id: "stale", name: "Stale" };
  const selection = { model: { provider: stale.provider, id: stale.id }, level: null };
  const choices = new MemoryChatChoices();
  const sessionId = "handoff-read-threw";
  choices.setSelection(sessionId, selection);
  const harness = handoffRegistry(stale, { provider: "other", id: "native", name: "Native" });
  const chat = chatService(harness, choices);
  const session = subject(sessionId, "claude");
  try {
    await chat.launch({ ...request(sessionId, "claude"), existingConversation: true });
    const driver = harness.started[0]!;
    driver.reconcileNativeSelection = async () => {
      throw new Error("the session could not be read");
    };
    // The read failed, not the attach: the old choice is still no evidence, so it is dropped and
    // the prompt inherits whatever the live agent runs.
    await chat.reconcileHandoff(sessionId);
    expect(choices.selection(sessionId)).toBeNull();
    await chat.send(session, "plain after the failed read", "prompt");
    expect(driver.sentSelections).toEqual([null]);
  } finally {
    await chat.closeAll();
  }
});

test("a handoff whose frontend already stopped rejects and keeps the saved choice", async () => {
  const stale = { provider: "stub", id: "stale", name: "Stale" };
  const selection = { model: { provider: stale.provider, id: stale.id }, level: null };
  const choices = new MemoryChatChoices();
  const sessionId = "handoff-stopped";
  choices.setSelection(sessionId, selection);
  const harness = handoffRegistry(stale, null);
  const chat = chatService(harness, choices);
  try {
    await chat.launch({ ...request(sessionId, "claude"), existingConversation: true });
    await chat.stop(sessionId);
    // A successful return here would move the view to chat with no frontend behind it and never
    // retire the terminal the caller waits on.
    await expect(chat.reconcileHandoff(sessionId)).rejects.toThrow("frontend");
    expect(choices.selection(sessionId)).toEqual(selection);
  } finally {
    await chat.closeAll();
  }
});

test("a handoff whose frontend stops during the native read rejects before dropping the choice", async () => {
  const stale = { provider: "stub", id: "stale", name: "Stale" };
  const selection = { model: { provider: stale.provider, id: stale.id }, level: null };
  const choices = new MemoryChatChoices();
  const sessionId = "handoff-lost-during-read";
  choices.setSelection(sessionId, selection);
  const harness = handoffRegistry(stale, null);
  const chat = chatService(harness, choices);
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    await chat.launch({ ...request(sessionId, "claude"), existingConversation: true });
    const driver = harness.started[0]!;
    driver.reconcileNativeSelection = async () => {
      reading.resolve();
      await release.promise;
    };
    const handoff = chat.reconcileHandoff(sessionId);
    await reading.promise;
    await chat.stop(sessionId);
    release.resolve();
    await expect(handoff).rejects.toThrow("frontend");
    expect(choices.selection(sessionId)).toEqual(selection);
  } finally {
    release.resolve();
    await chat.closeAll();
  }
});

test("an explicit level reaches shared memory only after the live driver confirms it", async () => {
  const harness = boundaryRegistry();
  const choices = new MemoryChatChoices();
  const chat = chatService(harness, choices);
  const scope = { kind: "claude" as const, profileId: null };
  const model = { provider: "stub", id: "stub-1" };
  const session = subject("memory-confirm", "claude");
  try {
    await chat.launch(request("memory-confirm", "claude"));
    const driver = harness.started[0]!;
    // A catalog/preparation answer is not native confirmation.
    Object.assign(driver, { prepareSelection: async () => undefined });
    await chat.setModel(session, model, "high");
    expect(choices.rememberedLevel(scope, model)).toBeNull();
    expect(driver.state.selection?.level).toBe("high");

    // The real driver reads the level back; only then does it replace the scoped memory.
    Reflect.deleteProperty(driver, "prepareSelection");
    await chat.setModel(session, model, "low");
    expect(choices.rememberedLevel(scope, model)).toBe("low");
  } finally {
    await chat.closeAll();
  }
});

test("a stale confirmation does not replace a newer shared memory", async () => {
  const harness = boundaryRegistry();
  const choices = new MemoryChatChoices();
  const chat = chatService(harness, choices);
  const scope = { kind: "claude" as const, profileId: null };
  const model = { provider: "stub", id: "stub-1" };
  const session = subject("memory-stale", "claude");
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    await chat.launch(request("memory-stale", "claude"));
    const driver = harness.started[0]!;
    driver.setReasoning = async (level) => {
      started.resolve();
      await release.promise;
      driver.timeline.setState({ reasoning: level });
    };
    const confirming = chat.setModel(session, model, "high");
    await started.promise;
    // Another client's choice is confirmed while this one waits on the agent.
    chat.rememberLevel(scope, model, "max");
    release.resolve();
    await confirming;
    expect(choices.rememberedLevel(scope, model)).toBe("max");
  } finally {
    await chat.closeAll();
  }
});

test("a refused explicit level does not replace confirmed shared memory", async () => {
  const harness = boundaryRegistry();
  const choices = new MemoryChatChoices();
  const chat = chatService(harness, choices);
  const scope = { kind: "claude" as const, profileId: null };
  const model = { provider: "stub", id: "stub-1" };
  const session = subject("memory-refused", "claude");
  choices.rememberLevel(scope, model, "high");
  try {
    await chat.launch(request("memory-refused", "claude"));
    const driver = harness.started[0]!;
    driver.setReasoning = async (level) => {
      throw new ChatReasoningUnsupportedError(level, "the live model refused it");
    };
    await expect(chat.setModel(session, model, "low")).rejects.toThrow("refused");
    await expect(chat.setReasoning(session, "off")).rejects.toThrow("refused");
    expect(choices.rememberedLevel(scope, model)).toBe("high");
  } finally {
    await chat.closeAll();
  }
});

test("pi uses the launch snapshot only for a new conversation, not when resuming", () => {
  const facts = {
    model: "first-model",
    provider: "first-provider",
    agentSessionId: "conversation",
  };
  expect(piChatArgs({ ...facts, how: "start" })).toContain("--model");
  const resumed = piChatArgs({ ...facts, how: "resume" });
  expect(resumed).not.toContain("--model");
  expect(resumed).not.toContain("--provider");
});

test("no shipped driver treats uncorrelated native turn events as a verified boundary", () => {
  for (const registration of Object.values(CHAT_DRIVER_REGISTRY)) {
    expect(registration?.orderedTurnBoundaries).not.toBe(true);
  }
});

test("pi does not claim a switched model uses its default when the prior thinking level may persist", async () => {
  const started: EchoDriver[] = [];
  const chat = chatService({ started, registry: { pi: echoRegistration(started) } });
  try {
    await chat.launch(request("pi-default", "pi"));
    const driver = started[0]!;
    driver.timeline.setState({
      model: { provider: "stub", id: "a", name: "A" },
      models: [
        { provider: "stub", id: "a", name: "A" },
        { provider: "stub", id: "b", name: "B" },
      ],
      reasoning: "high",
    });
    driver.setModel = async (model) => {
      driver.timeline.setState({ model: { ...model, name: model.id } });
    };
    await chat.setModel(subject("pi-default", "pi"), { provider: "stub", id: "b" });
    expect(driver.state.model?.id).toBe("b");
    expect(driver.state.reasoning).toBe("high");
    expect(driver.state.selection?.level).toBeNull();
    await expect(
      chat.send(subject("pi-default", "pi"), "native level", "prompt"),
    ).resolves.toBeTruthy();
  } finally {
    await chat.closeAll();
  }
});

test("a model and level are ordered before other clients' sends and switches", async () => {
  const harness = echoRegistry();
  const chat = chatService(harness);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const calls: string[] = [];
  try {
    await chat.launch(request("ordered", "claude"));
    const driver = harness.started[0]!;
    driver.timeline.setState({ reasoningLevels: ["low", "medium", "high"] });
    driver.setModel = async (model) => {
      calls.push(`model:${model.id}`);
      driver.timeline.setState({ model: { ...model, name: model.id } });
      entered.resolve();
      await release.promise;
    };
    driver.setReasoning = async (level) => {
      calls.push(`level:${level}`);
      driver.timeline.setState({ reasoning: level });
    };
    const send = driver.send.bind(driver);
    driver.send = (text, mode) => {
      calls.push(`send:${text}`);
      return send(text, mode);
    };

    const session = subject("ordered", "claude");
    const pair = chat.setModel(session, { provider: null, id: "new" }, "high");
    await entered.promise;
    const message = chat.send(session, "next", "prompt");
    const level = chat.setReasoning(session, "low");
    expect(calls).toEqual(["model:new"]);
    release.resolve();
    await pair;
    await message;
    await level;
    await when(() => calls.includes("level:low"), "the later level at the boundary");
    expect(calls).toEqual(["model:new", "level:high", "send:next", "level:low"]);
    expect(driver.state.model?.id).toBe("new");
    expect(driver.state.reasoning).toBe("low");
  } finally {
    release.resolve();
    await chat.closeAll();
  }
});

test("a prompt sent as the turn settles starts instead of being refused for the finished attempt", async () => {
  const harness = boundaryRegistry();
  const chat = chatService(harness);
  try {
    await chat.launch(request("settled-prompt", "claude"));
    const driver = harness.started[0]!;
    const session = subject("settled-prompt", "claude");
    await chat.send(session, "First turn", "prompt");

    // The turn's state says settled before the driver answers with its own boundary, which is a
    // round trip away; the attempt of the finished turn is still the one the service holds.
    driver.timeline.setState({ turn: "settled" });
    await flushPasses();

    const next = chat.send(session, "after the turn", "prompt");
    driver.confirmBoundary();
    await expect(next).resolves.toBeTruthy();
    expect(driver.sent).toEqual(["First turn", "after the turn"]);
  } finally {
    await chat.closeAll();
  }
});

test("a queued entry starts before a prompt sent at the same settled boundary", async () => {
  const harness = boundaryRegistry();
  const chat = chatService(harness);
  try {
    await chat.launch(request("settled-queue", "claude"));
    const driver = harness.started[0]!;
    const session = subject("settled-queue", "claude");
    await chat.send(session, "First turn", "prompt");
    await chat.send(session, "queued first", "follow-up");
    driver.timeline.setState({ turn: "settled" });
    await flushPasses();

    // The order is the claim: the entry that was there first is the next writer, and it starts
    // before the newer prompt is refused rather than after it.
    const order: string[] = [];
    const send = driver.send.bind(driver);
    driver.send = (text, mode) => {
      order.push(`send:${text}`);
      return send(text, mode);
    };
    const late = chat.send(session, "too late", "prompt").catch((error: unknown) => {
      order.push(`refused:${error instanceof ChatUnavailableError ? error.reason : String(error)}`);
      return null;
    });
    driver.confirmBoundary();
    await late;
    expect(order).toEqual(["send:queued first", "refused:turn-unconfirmed"]);
    expect(driver.sent).toEqual(["First turn", "queued first"]);
  } finally {
    await chat.closeAll();
  }
});

test("a prompt is still refused while the settled turn's delivery is unconfirmed", async () => {
  const harness = boundaryRegistry();
  const chat = chatService(harness);
  try {
    await chat.launch(request("settled-undelivered", "claude"));
    const driver = harness.started[0]!;
    driver.holdDelivery = true;
    const session = subject("settled-undelivered", "claude");
    await chat.send(session, "First turn", "prompt");
    driver.confirmBoundary();
    driver.timeline.setState({ turn: "settled" });
    await flushPasses();

    // Delivery itself is what is missing, so nothing may treat the finished turn as a writer that
    // is gone; the same prompt is accepted once the receipt arrives.
    await expect(chat.send(session, "after the turn", "prompt")).rejects.toMatchObject({
      reason: "turn-unconfirmed",
    });
    driver.deliver();
    await when(() => (driver.state.queue?.length ?? 0) === 0, "the released attempt");
    await expect(chat.send(session, "after the turn", "prompt")).resolves.toBeTruthy();
    expect(driver.sent).toEqual(["First turn", "after the turn"]);
  } finally {
    await chat.closeAll();
  }
});

test("a boundary that never answers bounds the wait and then refuses the prompt", async () => {
  const harness = boundaryRegistry();
  const chat = chatService(harness, undefined, 25);
  try {
    await chat.launch(request("settled-stuck", "claude"));
    const driver = harness.started[0]!;
    const session = subject("settled-stuck", "claude");
    await chat.send(session, "First turn", "prompt");
    driver.timeline.setState({ turn: "settled" });
    await flushPasses();

    // The prompt does not hang on the agent's silence; the finished turn's attempt stays and the
    // refusal is the one a client already knows how to show.
    await expect(chat.send(session, "after the turn", "prompt")).rejects.toMatchObject({
      reason: "turn-unconfirmed",
    });
    expect(driver.sent).toEqual(["First turn"]);
  } finally {
    await chat.closeAll();
  }
});

test("steer does not wait for a stalled selection command", async () => {
  const harness = echoRegistry();
  const chat = chatService(harness);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    await chat.launch(request("steer-unblocked", "claude"));
    const driver = harness.started[0]!;
    const session = subject("steer-unblocked", "claude");
    driver.setModel = async (model) => {
      entered.resolve();
      await release.promise;
      driver.timeline.setState({ model: { ...model, name: model.id } });
    };
    const selection = chat.setModel(session, { provider: "stub", id: "b" });
    await entered.promise;
    expect(await settlesNow(chat.send(session, "steer", "steer"), "the steer")).toBe("echo-1");
    release.resolve();
    await selection;
  } finally {
    release.resolve();
    await chat.closeAll();
  }
});

test("a queued turn whose level disappears before its boundary is not run on another one", async () => {
  const harness = echoRegistry();
  const chat = chatService(harness);
  try {
    await chat.launch(request("queue-level", "claude"));
    const driver = harness.started[0]!;
    const offered = {
      provider: "stub",
      id: "m1",
      name: "M1",
      reasoningLevels: ["low", "high"],
    };
    driver.timeline.setState({
      models: [offered],
      model: { provider: "stub", id: "m1", name: "M1" },
      reasoningLevels: ["low", "high"],
      reasoningStatus: "ready",
      reasoning: "low",
    });
    const session = subject("queue-level", "claude");
    await chat.setReasoning(session, "high");
    // A follow-up waits behind a running turn; the boundary is what would run it.
    driver.timeline.setState({ turn: "working" });
    const id = await chat.send(session, "on high", "follow-up");
    // The next fresh report no longer offers the captured level, before that boundary arrives.
    driver.timeline.setState({
      models: [{ ...offered, reasoningLevels: ["low"] }],
      reasoningLevels: ["low"],
      reasoning: "low",
    });
    const sent: string[] = [];
    const send = driver.send.bind(driver);
    driver.send = (text, mode) => {
      sent.push(text);
      return send(text, mode);
    };
    driver.timeline.setState({ turn: "settled" });

    await expect
      .poll(() => driver.timeline.state.queue?.find((entry) => entry.id === id)?.status, {
        timeout: 2000,
        message: "the undelivered queue entry",
      })
      .toBe("undelivered");
    expect(sent).toEqual([]);
    expect(driver.timeline.state.followUp).toEqual([]);
    expect(
      driver.timeline.snapshot().items.find((item) => item.id === `chat:queue:${id}`),
    ).toMatchObject({ kind: "error" });
  } finally {
    await chat.closeAll();
  }
});

/** A frontend whose live report offers `max`, the starting point a stale level needs. */
async function maxFrontend(sessionId: string) {
  const harness = echoRegistry();
  const chat = chatService(harness);
  await chat.launch(request(sessionId, "claude"));
  const driver = harness.started[0]!;
  const model = { provider: "stub", id: "m1", name: "M1", reasoningLevels: ["low", "max"] };
  driver.timeline.setState({
    models: [model],
    model: { provider: "stub", id: "m1", name: "M1" },
    reasoningLevels: ["low", "max"],
    reasoningStatus: "ready",
    reasoning: "max",
  });
  const session = subject(sessionId, "claude");
  await chat.setReasoning(session, "max");
  return { chat, driver, session };
}

test("a cached level in a failed report is unconfirmed: not applied and not removed", async () => {
  const { chat, driver, session } = await maxFrontend("stale-level");
  const sent: string[] = [];
  const echoed = driver.send.bind(driver);
  driver.send = (text, mode) => {
    sent.push(text);
    return echoed(text, mode);
  };
  const applied: string[] = [];
  driver.setReasoning = async (level) => {
    applied.push(level);
    driver.timeline.setState({ reasoning: level });
  };
  try {
    // The list still holds max, but the refresh that would prove the model offers it failed.
    driver.timeline.setState({ reasoningStatus: "error" });
    await expect(chat.send(session, "on max?", "prompt")).rejects.toBeInstanceOf(
      ChatReasoningUnsupportedError,
    );
    // The choice is kept, and it is the cached list that is not evidence — neither of the level nor
    // of a removal.
    expect(driver.timeline.state.selection).toEqual({
      model: { provider: "stub", id: "m1" },
      level: "max",
    });
    expect(driver.timeline.state.selectionIssue).toEqual({ level: "max", reason: "unconfirmed" });
    expect(driver.timeline.state.reasoningLevels).toContain("max");
    expect(applied).toEqual([]);
    expect(sent).toEqual([]);

    // A refresh still in flight is the same: a cached level is not evidence until the report lands.
    driver.timeline.setState({ reasoningStatus: "loading" });
    await expect(chat.send(session, "on max now?", "prompt")).rejects.toBeInstanceOf(
      ChatReasoningUnsupportedError,
    );
    expect(driver.timeline.state.selectionIssue).toEqual({ level: "max", reason: "unconfirmed" });
    expect(sent).toEqual([]);
  } finally {
    await chat.closeAll();
  }
});

test("an unchanged fresh report clears a level refused while discovery was loading", async () => {
  const { chat, driver, session } = await maxFrontend("loading-level");
  try {
    await flushPasses();
    driver.timeline.setState({ reasoningStatus: "loading" });
    await expect(chat.send(session, "too early", "prompt")).rejects.toBeInstanceOf(
      ChatReasoningUnsupportedError,
    );
    expect(driver.timeline.state.selectionIssue?.reason).toBe("unconfirmed");
    driver.timeline.setState({ reasoningStatus: "ready" });
    await vi.waitFor(() => expect(driver.timeline.state.selectionIssue).toBeNull());
  } finally {
    await chat.closeAll();
  }
});

test("a fresh report decides the level: offering it runs the turn, a list without it is unavailable", async () => {
  const { chat, driver, session } = await maxFrontend("fresh-level");
  const sent: string[] = [];
  const echoed = driver.send.bind(driver);
  driver.send = (text, mode) => {
    sent.push(text);
    return echoed(text, mode);
  };
  try {
    driver.timeline.setState({ reasoningStatus: "error" });
    await expect(chat.send(session, "too early", "prompt")).rejects.toBeInstanceOf(
      ChatReasoningUnsupportedError,
    );
    // A fresh report that still offers the level returns the choice without a new user action.
    driver.timeline.setState({ reasoningStatus: "ready" });
    await chat.send(session, "on max", "prompt");
    expect(sent).toEqual(["on max"]);
    expect(driver.timeline.state.selectionIssue).toBeNull();

    // A fresh list that lacks it is an unavailable one, and the words do not leave.
    driver.timeline.setState({
      reasoningLevels: ["low"],
      reasoning: "low",
      reasoningStatus: "ready",
    });
    await expect(chat.send(session, "must not leave", "prompt")).rejects.toBeInstanceOf(
      ChatReasoningUnsupportedError,
    );
    expect(driver.timeline.state.selection).toEqual({
      model: { provider: "stub", id: "m1" },
      level: "max",
    });
    expect(driver.timeline.state.selectionIssue).toEqual({ level: "max", reason: "unavailable" });
    expect(sent).toEqual(["on max"]);
  } finally {
    await chat.closeAll();
  }
});

test("a degraded report does not make another model's cached list a fresh one", async () => {
  const harness = echoRegistry();
  const chat = chatService(harness);
  try {
    await chat.launch(request("other-model-level", "claude"));
    const driver = harness.started[0]!;
    const running = { provider: "stub", id: "m1", name: "M1", reasoningLevels: ["low"] };
    const other = { provider: "stub", id: "m2", name: "M2", reasoningLevels: ["low", "max"] };
    driver.timeline.setState({
      models: [running, other],
      model: { provider: "stub", id: "m1", name: "M1" },
      reasoningLevels: ["low"],
      reasoningStatus: "ready",
      reasoning: "low",
      turn: "working",
    });
    // The catalog still lists max on m2, but the live report that would prove the levels is failed.
    driver.timeline.setState({ reasoningStatus: "error" });
    await expect(
      chat.setModel(subject("other-model-level", "claude"), { provider: "stub", id: "m2" }, "max"),
    ).rejects.toBeInstanceOf(ChatReasoningUnsupportedError);
  } finally {
    await chat.closeAll();
  }
});

/** Waits for an observable state, failing on a deadline instead of hanging. */
async function when(predicate: () => boolean, description: string): Promise<void> {
  await expect.poll(predicate, { timeout: 2000, message: description }).toBe(true);
}

/** Fails the test instead of hanging when a call that must not wait never settles. */
function settlesNow<T>(promise: Promise<T>, description: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      setTimeout(
        () => reject(new Error(`${description} waited on a delivery receipt`)),
        1000,
      ).unref();
    }),
  ]);
}

test("an unconfirmed delivery does not hold a steer, a later choice or a stop", async () => {
  const harness = echoRegistry();
  const choices = new MemoryChatChoices();
  const chat = chatService(harness, choices);
  const outstanding = Promise.withResolvers<Error | null>();
  try {
    await chat.launch(request("pending-delivery", "claude"));
    const driver = harness.started[0]!;
    const session = subject("pending-delivery", "claude");
    const echoed = driver.send.bind(driver);
    const sent: string[] = [];
    driver.send = (text, mode) => {
      const receipt = echoed(text, mode);
      const first = sent.length === 0;
      sent.push(text);
      return first ? { ...receipt, outcome: outstanding.promise } : receipt;
    };

    const id = await chat.send(session, "queued one", "follow-up");
    await when(() => sent.length === 1, "the queued send");
    expect(driver.timeline.state.queue?.find((entry) => entry.id === id)?.status).toBe("sending");

    // The boundary pass released the serial queue, so nothing else waits on the receipt.
    await settlesNow(chat.send(session, "steer", "steer"), "the steer");
    await settlesNow(chat.setModel(session, { provider: "stub", id: "m2" }), "the later choice");
    await settlesNow(chat.stop("pending-delivery"), "the stop");

    // The stop already settled the attempt; its late answer cannot claim it was sent.
    outstanding.resolve(null);
    await when(
      () =>
        choices.queue("pending-delivery").find((entry) => entry.id === id)?.status === "uncertain",
      "the row the stop left uncertain",
    );
  } finally {
    outstanding.resolve(null);
    await chat.closeAll();
  }
});

test("the next queued entry waits for the first attempt's receipt, not just its visible turn", async () => {
  const harness = echoRegistry();
  const choices = new MemoryChatChoices();
  const chat = chatService(harness, choices);
  const outstanding = Promise.withResolvers<Error | null>();
  try {
    await chat.launch(request("pending-boundary", "claude"));
    const driver = harness.started[0]!;
    const session = subject("pending-boundary", "claude");
    const echoed = driver.send.bind(driver);
    const sent: string[] = [];
    driver.send = (text, mode) => {
      const receipt = echoed(text, mode);
      const first = sent.length === 0;
      sent.push(text);
      return first ? { ...receipt, outcome: outstanding.promise } : receipt;
    };

    const firstId = await chat.send(session, "first", "follow-up");
    await when(() => sent.length === 1, "the first send");
    await chat.send(session, "second", "follow-up");
    // A choice is a barrier on the same serial queue: when it settles, the pass the second entry
    // queued has already run and had its chance to send.
    await chat.setModel(session, { provider: "stub", id: "m2" });
    expect(sent).toEqual(["first"]);

    // The turn the first attempt opened is visible, and its settled boundary arrives before the
    // agent has named the message. The second entry must not run ahead of that unconfirmed one.
    driver.timeline.setState({ turn: "working" });
    driver.timeline.setState({ turn: "settled" });
    await chat.setModel(session, { provider: "stub", id: "m3" });
    expect(sent).toEqual(["first"]);
    expect(choices.queue("pending-boundary").find((entry) => entry.id === firstId)?.status).toBe(
      "sending",
    );

    outstanding.resolve(null);
    await when(() => sent.length === 2, "the second send after the first was confirmed");
    expect(sent).toEqual(["first", "second"]);
  } finally {
    outstanding.resolve(null);
    await chat.closeAll();
  }
});

test("an unknown delivery cannot release a later model or queued turn before delayed working", async () => {
  const harness = echoRegistry();
  const choices = new MemoryChatChoices();
  const chat = chatService(harness, choices);
  const outcome = Promise.withResolvers<Error | null>();
  try {
    await chat.launch(request("delayed-working", "claude"));
    const driver = harness.started[0]!;
    const session = subject("delayed-working", "claude");
    const models = [
      { provider: "stub", id: "a", name: "A" },
      { provider: "stub", id: "b", name: "B" },
    ];
    driver.timeline.setState({ model: models[0]!, models });
    const sent: string[] = [];
    driver.send = (text) => {
      sent.push(text);
      return { id: text, outcome: outcome.promise };
    };
    await chat.send(session, "A", "follow-up");
    await when(() => sent.length === 1, "A delivered to the fake transport");
    await chat.setModel(session, { provider: "stub", id: "b" });
    await chat.send(session, "B", "follow-up");
    outcome.resolve(new Error("connection lost after delivery"));
    await when(
      () => choices.queue("delayed-working").some((entry) => entry.status === "uncertain"),
      "A marked uncertain",
    );
    await chat.setModel(session, { provider: "stub", id: "a" });
    expect(sent).toEqual(["A"]);
    expect(driver.state.model?.id).toBe("a");
    driver.timeline.setState({ turn: "working" });
    expect(sent).toEqual(["A"]);
  } finally {
    outcome.resolve(null);
    await chat.closeAll();
  }
});

test.each(["error-first", "boundary-first"] as const)(
  "a correlated boundary recovers a lost receipt regardless of ordering: %s",
  async (order) => {
    const harness = echoRegistry();
    const choices = new MemoryChatChoices();
    const chat = chatService(harness, choices);
    const outcome = Promise.withResolvers<Error | null>();
    const boundary = Promise.withResolvers<"settled" | "aborted">();
    try {
      await chat.launch(request("recovered-delivery", "claude"));
      const driver = harness.started[0]!;
      const session = subject("recovered-delivery", "claude");
      const sent: string[] = [];
      driver.send = (text) => {
        sent.push(text);
        return sent.length === 1
          ? { id: text, outcome: outcome.promise, boundary: boundary.promise }
          : { id: text, outcome: Promise.resolve(null) };
      };
      await chat.send(session, "A", "prompt");
      await chat.send(session, "B", "follow-up");
      if (order === "error-first") {
        outcome.resolve(new Error("reply lost"));
        await when(
          () => choices.queue(session.sessionId)[0]?.status === "uncertain",
          "unknown delivery",
        );
      } else {
        boundary.resolve("settled");
        await Promise.resolve();
      }
      expect(sent).toEqual(["A"]);
      if (order === "error-first") boundary.resolve("settled");
      else outcome.resolve(new Error("reply lost"));
      await when(() => sent.length === 2, "the later turn after correlated evidence");
      expect(sent).toEqual(["A", "B"]);
    } finally {
      outcome.resolve(null);
      boundary.resolve("settled");
      await chat.closeAll();
    }
  },
);

test("an accepted queued prompt does not establish a turn boundary before working arrives", async () => {
  const harness = echoRegistry();
  const choices = new MemoryChatChoices();
  const chat = chatService(harness, choices);
  const outcome = Promise.withResolvers<Error | null>();
  try {
    await chat.launch(request("accepted-before-working", "claude"));
    const driver = harness.started[0]!;
    const session = subject("accepted-before-working", "claude");
    const models = [
      { provider: "stub", id: "a", name: "A" },
      { provider: "stub", id: "b", name: "B" },
    ];
    driver.timeline.setState({ model: models[0]!, models });
    const sent: string[] = [];
    driver.send = (text) => {
      sent.push(text);
      return { id: text, outcome: outcome.promise };
    };
    await chat.send(session, "A", "follow-up");
    await when(() => sent.length === 1, "A delivered to the fake transport");
    await chat.send(session, "B", "follow-up");
    outcome.resolve(null);
    await Promise.resolve();
    await chat.setModel(session, { provider: "stub", id: "b" });
    expect(sent).toEqual(["A"]);
    expect(driver.state.model?.id).toBe("a");
  } finally {
    outcome.resolve(null);
    await chat.closeAll();
  }
});

test("a direct prompt holds later model changes before working arrives", async () => {
  const harness = echoRegistry();
  const chat = chatService(harness);
  const outcome = Promise.withResolvers<Error | null>();
  try {
    await chat.launch(request("prompt-before-working", "claude"));
    const driver = harness.started[0]!;
    const session = subject("prompt-before-working", "claude");
    const models = [
      { provider: "stub", id: "a", name: "A" },
      { provider: "stub", id: "b", name: "B" },
    ];
    driver.timeline.setState({ model: models[0]!, models });
    driver.send = (text) => ({ id: text, outcome: outcome.promise });
    await chat.send(session, "A", "prompt");
    await chat.setModel(session, { provider: "stub", id: "b" });
    expect(driver.state.model?.id).toBe("a");
  } finally {
    outcome.resolve(null);
    await chat.closeAll();
  }
});

test("an accepted delivery releases the captured next turn only after its own working and settled events", async () => {
  const harness = echoRegistry();
  const chat = chatService(harness);
  const first = Promise.withResolvers<Error | null>();
  try {
    await chat.launch(request("accepted-boundary", "claude"));
    const driver = harness.started[0]!;
    const session = subject("accepted-boundary", "claude");
    const models = [
      { provider: "stub", id: "a", name: "A" },
      { provider: "stub", id: "b", name: "B" },
    ];
    driver.timeline.setState({ model: models[0]!, models });
    const sent: Array<{ text: string; model: string | undefined }> = [];
    driver.send = (text) => {
      sent.push({ text, model: driver.state.model?.id });
      return { id: text, outcome: sent.length === 1 ? first.promise : Promise.resolve(null) };
    };
    await chat.send(session, "A", "prompt");
    await chat.setModel(session, { provider: "stub", id: "b" });
    await chat.send(session, "B", "follow-up");
    first.resolve(null);
    await Promise.resolve();
    driver.timeline.setState({ turn: "working" });
    await chat.setModel(session, { provider: "stub", id: "a" });
    expect(sent).toEqual([{ text: "A", model: "a" }]);
    driver.timeline.setState({ turn: "settled" });
    await when(() => sent.length === 2, "the captured next turn");
    expect(sent).toEqual([
      { text: "A", model: "a" },
      { text: "B", model: "b" },
    ]);
  } finally {
    first.resolve(null);
    await chat.closeAll();
  }
});

test("an uncertain direct prompt survives restart and blocks both clients without blocking steer", async () => {
  const harness = echoRegistry();
  const choices = new MemoryChatChoices();
  const chat = chatService(harness, choices);
  const first = Promise.withResolvers<Error | null>();
  try {
    await chat.launch(request("unknown-restart", "claude"));
    const driver = harness.started[0]!;
    const session = subject("unknown-restart", "claude");
    const sent: string[] = [];
    driver.send = (text) => {
      sent.push(text);
      return { id: text, outcome: sent.length === 1 ? first.promise : Promise.resolve(null) };
    };
    await chat.send(session, "A", "prompt");
    first.resolve(new Error("lost after delivery"));
    await when(
      () => choices.queue(session.sessionId).some((e) => e.status === "uncertain"),
      "unknown delivery",
    );
    await chat.send(session, "steer", "steer");
    await chat.send(session, "B", "follow-up");
    driver.timeline.setState({ turn: "working" });
    driver.timeline.setState({ turn: "settled" });
    await chat.setModel(session, { provider: "stub", id: "b" });
    expect(sent).toEqual(["A", "steer"]);
    await chat.stop(session.sessionId);
    await chat.launch(request(session.sessionId, "claude"));
    const resumed = harness.started[1]!;
    const resumedSent: string[] = [];
    resumed.send = (text) => {
      resumedSent.push(text);
      return { id: text, outcome: Promise.resolve(null) };
    };
    resumed.timeline.setState({
      model: { provider: "stub", id: "a", name: "A" },
      models: [{ provider: "stub", id: "b", name: "B" }],
    });
    await chat.send(session, "C", "follow-up");
    await expect(chat.send(session, "D", "prompt")).rejects.toMatchObject({
      reason: "turn-unconfirmed",
    });
    expect(resumedSent).toEqual([]);
    expect(resumed.state.model?.id).toBe("a");
    expect(choices.queue(session.sessionId).find((entry) => entry.text === "A")?.status).toBe(
      "uncertain",
    );
    expect(
      resumed.timeline
        .snapshot()
        .items.some((item) => item.kind === "error" && item.text.includes("A")),
    ).toBe(true);
  } finally {
    first.resolve(null);
    await chat.closeAll();
  }
});

test("an initial prompt is recorded before delivery and is never replayed on resume", async () => {
  const choices = new MemoryChatChoices();
  const started: EchoDriver[] = [];
  const sent: string[] = [];
  const registration = echoRegistration(started);
  const chat = chatService(
    {
      started,
      registry: {
        claude: {
          ...registration,
          create: (launch) => {
            const driver = new EchoDriver({ ...launch, prompt: null });
            started.push(driver);
            const start = driver.start.bind(driver);
            driver.start = () => {
              start();
              launch.sendInitialPrompt?.(launch.prompt);
            };
            driver.send = (text) => {
              sent.push(text);
              driver.timeline.setState({ turn: "working" });
              driver.timeline.setState({ turn: "settled" });
              return { id: text, outcome: Promise.resolve(null) };
            };
            return driver;
          },
        },
      },
    },
    choices,
  );
  try {
    const launch = request("initial-once", "claude", "initial words");
    await chat.launch({ ...launch, how: "start" });
    await when(
      () => choices.queue(launch.sessionId).some((entry) => entry.status === "completed"),
      "the completed initial prompt",
    );
    expect(sent).toEqual(["initial words"]);
    await chat.stop(launch.sessionId);
    await chat.launch({ ...launch, how: "resume" });
    await when(
      () =>
        started[1]!.timeline
          .snapshot()
          .items.some((item) => item.kind === "error" && item.text.includes("not sent again")),
      "the withheld replay",
    );
    expect(sent).toEqual(["initial words"]);
  } finally {
    await chat.closeAll();
  }
});

test("a resumed frontend hands over a task prompt the agent never received", async () => {
  const choices = new MemoryChatChoices();
  const started: EchoDriver[] = [];
  const sent: string[] = [];
  const registration = echoRegistration(started);
  const chat = chatService(
    {
      started,
      registry: {
        claude: {
          ...registration,
          create: (launch) => {
            const driver = new EchoDriver({ ...launch, prompt: null });
            started.push(driver);
            const start = driver.start.bind(driver);
            driver.start = () => {
              start();
              launch.sendInitialPrompt?.(launch.prompt);
            };
            driver.send = (text) => {
              sent.push(text);
              driver.timeline.setState({ turn: "working" });
              driver.timeline.setState({ turn: "settled" });
              return { id: text, outcome: Promise.resolve(null) };
            };
            return driver;
          },
        },
      },
    },
    choices,
  );
  try {
    // The terminal that started the task left no chat record and the agent reports an empty
    // history: a resume is no evidence that the prompt was delivered.
    const launch = request("initial-handoff", "claude", "initial words");
    await chat.launch(launch);
    await when(
      () => choices.queue(launch.sessionId).some((entry) => entry.status === "completed"),
      "the handed-over prompt",
    );
    expect(sent).toEqual(["initial words"]);
    await chat.stop(launch.sessionId);
    await chat.launch(launch);
    await when(
      () =>
        started[1]!.timeline
          .snapshot()
          .items.some((item) => item.kind === "error" && item.text.includes("not sent again")),
      "the withheld replay",
    );
    expect(sent).toEqual(["initial words"]);
  } finally {
    await chat.closeAll();
  }
});

test("a both-live native terminal lets a plain prompt write without an override", async () => {
  const initial = { provider: "stub", id: "a", name: "A" };
  const harness = handoffRegistry(initial, initial);
  const chat = chatService(harness);
  let terminalLive = true;
  try {
    await chat.launch({
      ...request("native-writer", "claude"),
      terminalLive: () => terminalLive,
    });
    const driver = harness.started[0]!;
    const session = subject("native-writer", "claude");
    // No Corral choice is outstanding, so the prompt keeps the old shared path; its row must not
    // capture the driver's current model as an override the terminal never asked for.
    await expect(chat.send(session, "plain", "prompt")).resolves.toBeDefined();
    expect(driver.sentSelections).toEqual([null]);
    // A follow-up is Corral's queue and waits until the other writer leaves; a steer is unchanged.
    await expect(chat.send(session, "queued", "follow-up")).resolves.toBeDefined();
    await expect(chat.send(session, "steer", "steer")).resolves.toBeDefined();
  } finally {
    await chat.closeAll();
  }
});

test("a both-live native terminal refuses a prompt carrying a chat choice", async () => {
  const initial = { provider: "stub", id: "a", name: "A" };
  const chosen = { provider: "stub", id: "b", name: "B" };
  const harness = handoffRegistry(initial, initial);
  const chat = chatService(harness);
  let terminalLive = true;
  try {
    await chat.launch({
      ...request("native-choice", "claude"),
      terminalLive: () => terminalLive,
    });
    const driver = harness.started[0]!;
    const session = subject("native-choice", "claude");
    driver.timeline.setState({ models: [initial, chosen] });
    await chat.setModel(session, chosen);
    expect(driver.state.model?.id).toBe("a");
    // Applying the choice under the terminal would rewrite the model it may have set; sending
    // without it would run on the agent's default, which is not what the user chose.
    await expect(chat.send(session, "chosen", "prompt")).rejects.toThrow("previous turn");
    expect(driver.sent).toEqual([]);
    terminalLive = false;
    chat.terminalExited("native-choice");
    await vi.waitFor(() => expect(driver.state.model?.id).toBe("b"));
    await expect(chat.send(session, "after the terminal", "prompt")).resolves.toBeDefined();
    expect(driver.sentSelections.at(-1)).toMatchObject({
      model: { provider: "stub", id: "b" },
      level: null,
    });
  } finally {
    await chat.closeAll();
  }
});

test("a terminal opening while a prompt applies its choice refuses the prompt", async () => {
  const initial = { provider: "stub", id: "a", name: "A" };
  const chosen = { provider: "stub", id: "b", name: "B" };
  const harness = handoffRegistry(initial, initial);
  const chat = chatService(harness);
  let terminalLive = true;
  try {
    await chat.launch({
      ...request("native-race", "claude"),
      terminalLive: () => terminalLive,
    });
    const driver = harness.started[0]!;
    const session = subject("native-race", "claude");
    driver.timeline.setState({ models: [initial, chosen] });
    await chat.setModel(session, chosen);
    terminalLive = false;
    const applying = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    driver.setModel = async (model) => {
      applying.resolve();
      await release.promise;
      driver.timeline.setState({ model: { ...model, name: model.id } });
    };
    const sending = chat.send(session, "raced", "prompt");
    await applying.promise;
    // The terminal attaches while the choice is being written; the guard after that await must
    // still refuse to hand the words over.
    terminalLive = true;
    release.resolve();
    await expect(sending).rejects.toThrow("previous turn");
    expect(driver.sent).toEqual([]);
  } finally {
    await chat.closeAll();
  }
});

test("an agent without ordered turn boundaries cannot release a later turn on stale events", async () => {
  const started: EchoDriver[] = [];
  const choices = new MemoryChatChoices();
  const chat = chatService(
    {
      started,
      registry: {
        claude: { ...echoRegistration(started), orderedTurnBoundaries: false },
      },
    },
    choices,
  );
  try {
    await chat.launch(request("unverified-events", "claude"));
    const driver = started[0]!;
    const session = subject("unverified-events", "claude");
    const sent: string[] = [];
    driver.send = (text) => {
      sent.push(text);
      return { id: text, outcome: Promise.resolve(null) };
    };
    await chat.send(session, "A", "prompt");
    await when(
      () => choices.queue(session.sessionId)[0]?.status === "boundary-unverified",
      "the unsupported boundary",
    );
    await chat.send(session, "B", "follow-up");
    driver.timeline.setState({ turn: "working" });
    driver.timeline.setState({ turn: "settled" });
    await chat.setModel(session, { provider: "stub", id: "b" });
    expect(sent).toEqual(["A"]);
    expect(
      driver.timeline
        .snapshot()
        .items.some(
          (item) =>
            item.kind === "error" && item.text.includes("boundary cannot currently be confirmed"),
        ),
    ).toBe(true);
  } finally {
    await chat.closeAll();
  }
});

test("a late receipt after abort cannot release an uncertain attempt", async () => {
  const harness = echoRegistry();
  const choices = new MemoryChatChoices();
  const chat = chatService(harness, choices);
  const stale = Promise.withResolvers<Error | null>();
  try {
    await chat.launch(request("stale-receipt", "claude"));
    const driver = harness.started[0]!;
    const session = subject("stale-receipt", "claude");
    const echoed = driver.send.bind(driver);
    const sent: string[] = [];
    driver.send = (text, mode) => {
      const receipt = echoed(text, mode);
      const index = sent.length;
      sent.push(text);
      if (index === 0) return { ...receipt, outcome: stale.promise };
      return receipt;
    };

    const firstId = await chat.send(session, "first", "follow-up");
    await when(() => sent.length === 1, "the first send");
    driver.timeline.setState({ turn: "working" });
    await chat.abort(session);
    await when(
      () =>
        choices.queue("stale-receipt").find((entry) => entry.id === firstId)?.status ===
        "uncertain",
      "the halted attempt",
    );

    await chat.send(session, "second", "follow-up");
    stale.resolve(null);
    await Promise.resolve();
    await chat.send(session, "third", "follow-up");
    await chat.setModel(session, { provider: "stub", id: "m2" });
    expect(sent).toEqual(["first"]);
    expect(choices.queue("stale-receipt").find((entry) => entry.id === firstId)?.status).toBe(
      "uncertain",
    );
  } finally {
    stale.resolve(null);
    await chat.closeAll();
  }
});

test("an abort while a delivery is unconfirmed leaves it uncertain, and a late refusal cannot rewrite it", async () => {
  const harness = echoRegistry();
  const choices = new MemoryChatChoices();
  const chat = chatService(harness, choices);
  const outstanding = Promise.withResolvers<Error | null>();
  try {
    await chat.launch(request("abort-race", "claude"));
    const driver = harness.started[0]!;
    const session = subject("abort-race", "claude");
    const echoed = driver.send.bind(driver);
    driver.send = (text, mode) => ({ ...echoed(text, mode), outcome: outstanding.promise });

    const id = await chat.send(session, "racing", "follow-up");
    await when(
      () =>
        driver.timeline.state.queue?.some(
          (entry) => entry.id === id && entry.status === "sending",
        ) === true,
      "the attempt in flight",
    );
    // The turn the attempt opened is running when the user aborts it.
    driver.timeline.setState({ turn: "working" });
    await chat.abort(session);
    await when(
      () => choices.queue("abort-race").find((entry) => entry.id === id)?.status === "uncertain",
      "the aborted attempt",
    );

    // A refusal that arrives after the abort cannot downgrade the row to "certainly unsent".
    outstanding.resolve(new ChatRefusalError("the agent said no after the abort"));
    await new Promise((settle) => setTimeout(settle, 0));
    expect(choices.queue("abort-race").find((entry) => entry.id === id)?.status).toBe("uncertain");
  } finally {
    outstanding.resolve(new ChatRefusalError("cleanup"));
    await chat.closeAll();
  }
});

test("a model change completing after the frontend stops cannot append to its closed timeline", async () => {
  const harness = echoRegistry();
  const chat = chatService(harness);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    await chat.launch(request("stopped-during-choice", "claude"));
    const driver = harness.started[0]!;
    driver.setModel = async () => {
      entered.resolve();
      await release.promise;
    };
    const pair = chat.setModel(
      subject("stopped-during-choice", "claude"),
      { provider: null, id: "new" },
      "high",
    );
    await entered.promise;
    await chat.stop("stopped-during-choice");
    const lastSequence = driver.timeline.sequence;
    release.resolve();
    await expect(pair).rejects.toThrow("the chat frontend was stopped");
    expect(driver.timeline.sequence).toBe(lastSequence);
  } finally {
    release.resolve();
    await chat.closeAll();
  }
});

test("the registry refuses an agent kind this build has no driver for", async () => {
  const harness = echoRegistry();
  // A build without the Codex driver: the registry is the one fact the service consults.
  const registry = { ...harness.registry };
  delete registry.codex;
  const chat = chatService({ ...harness, registry });
  try {
    // `codex` is an agent kind without a driver here: the refusal names it, nothing is claimed.
    await expect(chat.launch(request("echo-2", "codex"))).rejects.toThrow(ChatLaunchError);
    await expect(chat.launch(request("echo-2", "codex"))).rejects.toThrow(
      "the codex agent has no chat driver in this build",
    );
    expect(harness.started).toHaveLength(0);
    // The build's own registry ships claude, codex, pi and opencode; the seam is what added claude.
    expect(recordsOf(chatService().capabilities())).toEqual([
      "claude:handoff-only:steer,followUp,approvals,modelSwitch,reasoningLevels",
      "codex:both-live:steer,followUp,approvals,modelSwitch,modelRefresh,reasoningLevels",
      "pi:handoff-only:steer,followUp,approvals,modelSwitch,reasoningLevels",
      "opencode:both-live:steer,followUp,approvals,modelSwitch,variants",
    ]);
  } finally {
    await chat.closeAll();
  }
});

test("one writer per session is the service's, and the driver only reports its process", async () => {
  const harness = echoRegistry();
  const chat = chatService(harness);
  // A writer record a previous server left, naming a live process with no readable identity: the
  // service stops it before any driver starts, and the driver never sees the record.
  const sleeper = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  try {
    recordWriter(writerPath(`${root}/chat`, "echo-3"), sleeper.pid!);
    await chat.launch(request("echo-3", "claude"));
    expect(await gone(sleeper)).toBe(true);
    expect(harness.started).toHaveLength(1);

    // The record this frontend lives under is the service's path, written by the service's
    // `record` with the pid the driver reported — the trivial driver has no record code of its own.
    const record: unknown = JSON.parse(
      await readFile(writerPath(`${root}/chat`, "echo-3"), "utf8"),
    );
    // The pid the driver reported and the start time the service read: one record, two facts.
    expect(record).toEqual({
      pid: harness.started[0]!.pid,
      startedAt: expect.any(Number),
      identity: expect.any(String),
    });

    // Two concurrent launches of one id: one frontend, one typed refusal, however the driver is
    // written — the claim is taken before the first await, inside the service.
    const results = await Promise.allSettled([
      chat.launch(request("echo-4", "claude")),
      chat.launch(request("echo-4", "claude")),
    ]);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({
      reason: expect.any(ChatLaunchError),
    });
    expect(harness.started).toHaveLength(2);

    // A stop releases the record through the same pair, so the next launch has nothing to kill.
    await chat.stop("echo-3");
    await expect(readFile(writerPath(`${root}/chat`, "echo-3"), "utf8")).rejects.toThrow(
      "no such file or directory",
    );
  } finally {
    kill(sleeper);
    await chat.closeAll();
  }
});

test("the timeline's start and the exit bookkeeping stay outside the driver", async () => {
  const harness = echoRegistry();
  const chat = chatService(harness);
  try {
    await chat.launch(request("echo-5", "claude"));
    // The service built the timeline from the reservation it persisted before the driver existed.
    expect(harness.started[0]!.timeline.sequence).toBe(0);
    expect(readFloor(floorPath(`${root}/chat`, "echo-5"))).toBe(SEQUENCE_BLOCK);

    await chat.send(subject("echo-5", "claude"), "one", "prompt");
    await chat.stop("echo-5");
    // The driver said only "I ended"; the service keeps the larger of its reservation and the
    // sequence the frontend actually emitted, so no cursor from it can replay into a new timeline.
    expect(readFloor(floorPath(`${root}/chat`, "echo-5"))).toBeGreaterThanOrEqual(
      harness.started[0]!.timeline.sequence + 1,
    );
    // And the refusal of a stopped frontend is the service's vocabulary, not the driver's.
    expect(() => chat.send(subject("echo-5", "claude"), "two", "prompt")).toThrow(
      ChatUnavailableError,
    );
  } finally {
    await chat.closeAll();
  }
});

test("a cursor held from a replaced frontend gets a snapshot, not a replay", async () => {
  const harness = echoRegistry();
  const chat = chatService(harness);
  try {
    await chat.launch(request("echo-6", "claude"));
    await chat.send(subject("echo-6", "claude"), "one", "prompt");
    await chat.send(subject("echo-6", "claude"), "two", "prompt");
    const cursor = harness.started[0]!.timeline.sequence;
    expect(cursor).toBeGreaterThan(0);
    await chat.stop("echo-6");

    // The session starts again (a restart, a handoff back, a server that came back): this timeline
    // is above the floor the first one reserved, so the old cursor is a hole — a snapshot.
    await chat.launch(request("echo-6", "claude"));
    // The client's symptom first: the stale cursor is answered with a snapshot, never silence.
    const first = await firstMessage(chat, "echo-6", "claude", cursor);
    expect(first?.type).toBe("snapshot");
    expect(first?.type === "snapshot" ? first.snapshot.sequence : -1).toBeGreaterThan(cursor);
    // And the mechanism: the new timeline starts above the floor the first frontend reserved.
    expect(harness.started[1]!.timeline.sequence).toBeGreaterThanOrEqual(SEQUENCE_BLOCK);
  } finally {
    await chat.closeAll();
  }
});

test("a driver that brings its own timeline is refused instead of replaying a stale cursor", async () => {
  const started: EchoDriver[] = [];
  const rogue: ChatDriverRegistration = {
    ...echoRegistration(started),
    // Ignores the timeline it was handed, as a driver that copied the old `startAt` would.
    create: (launch) => {
      const driver = new EchoDriver({ ...launch, timeline: new ChatTimeline(0) });
      started.push(driver);
      return driver;
    },
  };
  const chat = chatService({ registry: { ...CHAT_DRIVER_REGISTRY, claude: rogue }, started });
  try {
    await expect(chat.launch(request("echo-7", "claude"))).rejects.toThrow(
      "the claude chat driver did not use the timeline it was given",
    );
    // A refused launch leaves nothing behind: the same id may be launched again.
    await expect(chat.launch(request("echo-7", "claude"))).rejects.toThrow(
      "the claude chat driver did not use the timeline it was given",
    );
    expect(started).toHaveLength(2);
  } finally {
    await chat.closeAll();
  }
});

test("a driver whose start throws frees the session id and reports the reason", async () => {
  const broken: ChatDriverRegistration = {
    capabilities: {
      steer: false,
      followUp: false,
      approvals: false,
      modelSwitch: false,
      reasoningLevels: false,
      terminalView: "handoff-only",
    },
    args: () => [],
    create: (launch) => {
      const driver = new EchoDriver(launch);
      return Object.assign(driver, {
        start: () => {
          throw new Error("the driver fell over");
        },
      });
    },
  };
  const chat = chatService({ registry: { ...CHAT_DRIVER_REGISTRY, claude: broken }, started: [] });
  try {
    // A start that throws is an exit, not a stuck claim: the launch settles and the id is free.
    await chat.launch(request("echo-8", "claude"));
    await chat.launch(request("echo-8", "claude"));
    // The reason is what a client reads, with the service's own `exited` vocabulary.
    expect(() => chat.send(subject("echo-8", "claude"), "hello", "prompt")).toThrow(
      "the driver fell over",
    );
    expect(() => chat.send(subject("echo-8", "claude"), "hello", "prompt")).toThrow(
      ChatUnavailableError,
    );
  } finally {
    await chat.closeAll();
  }
});

/** Each capability record as one line, so a diff shows which driver changed what. */
function recordsOf(records: ChatDriverCapabilities[]): string[] {
  return records.map(({ kind, terminalView, ...flags }) => {
    const on = Object.entries(flags)
      .filter(([, value]) => value)
      .map(([name]) => name);
    return `${kind}:${terminalView}:${on.join(",")}`;
  });
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function kill(child: ChildProcess): void {
  try {
    if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
  } catch {
    // Already gone, or no group of its own.
  }
}

/** Whether the process is gone, polling briefly: the service awaits the exit itself. */
async function gone(child: ChildProcess): Promise<boolean> {
  if (hasExited(child)) return true;
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 1000);
    child.once("close", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}
