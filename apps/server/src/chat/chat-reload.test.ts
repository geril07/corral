import type { ChatItem, ChatModelRef, ChatSessionState } from "@corral/protocol/chat";
import type { AgentKind, ChatSendMode } from "@corral/protocol/rpc";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { CHAT_DRIVER_REGISTRY } from "./chat-drivers.ts";
import type {
  ChatDriver,
  ChatDriverRegistration,
  ChatDriverRegistry,
  ChatDriverStart,
  ChatLaunchFacts,
  ChatSendReceipt,
} from "./chat-driver.ts";
import { ChatTurnActiveError, type ChatSubject } from "./chat-errors.ts";
import type { ChatNativeHistory } from "./chat-reconcile.ts";
import { ChatService } from "./chat-service.ts";
import type { ChatTimeline } from "./timeline.ts";

/** A driver that echoes prompts and hands the test its native history on demand. */
class ReconcileDriver implements ChatDriver {
  readonly timeline: ChatTimeline;
  readonly #launch: ChatDriverStart;
  #closed = false;
  #items = 0;
  nativeHistory: ChatNativeHistory | null = null;

  constructor(start: ChatDriverStart) {
    this.#launch = start;
    this.timeline = start.timeline;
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

  start(): void {}

  async stop(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.timeline.close();
    this.#launch.onExit(null);
  }

  send(text: string, mode: ChatSendMode): ChatSendReceipt {
    if (mode === "prompt") this.timeline.setState({ turn: "working" });
    this.#items += 1;
    const id = `live-${this.#items}`;
    this.timeline.put({ kind: "user-message", id, text });
    this.timeline.put({
      kind: "assistant-message",
      id: `${id}-answer`,
      text: `echo: ${text}`,
      streaming: false,
    });
    if (mode === "prompt") this.timeline.setState({ turn: "settled" });
    return { id, outcome: Promise.resolve(null) };
  }

  readHistory(): Promise<ChatNativeHistory | null> {
    return Promise.resolve(this.nativeHistory);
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

function registration(started: ReconcileDriver[]): ChatDriverRegistration {
  return {
    capabilities: {
      steer: false,
      followUp: false,
      approvals: false,
      modelSwitch: true,
      reasoningLevels: true,
    },
    args: (_facts: ChatLaunchFacts) => ["--reconcile"],
    create: (start) => {
      const driver = new ReconcileDriver(start);
      started.push(driver);
      return driver;
    },
  };
}

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "corral-chat-reload-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function serviceFor(kind: AgentKind, started: ReconcileDriver[]): ChatService {
  const registry: ChatDriverRegistry = { ...CHAT_DRIVER_REGISTRY, [kind]: registration(started) };
  return new ChatService({
    dataDir: root,
    drivers: registry,
    timeouts: { readyTimeoutMs: 2000, exitGraceMs: 500, writerWaitMs: 1000 },
  });
}

async function startDriver(
  service: ChatService,
  started: ReconcileDriver[],
  kind: AgentKind,
  sessionId: string,
): Promise<ReconcileDriver> {
  await service.launch({
    sessionId,
    kind,
    command: "agent",
    cwd: root,
    env: {},
    model: null,
    provider: null,
    agentSessionId: "conversation-1",
    how: "resume",
    prompt: null,
    onStatus: () => undefined,
    onExit: () => undefined,
  });
  return started.at(-1)!;
}

function subject(sessionId: string, kind: AgentKind): ChatSubject {
  return { sessionId, view: "chat", kind, state: "running" };
}

function prompt(id: string, text: string): ChatItem {
  return { kind: "user-message", id, text };
}

function answer(id: string, text: string): ChatItem {
  return { kind: "assistant-message", id, text, streaming: false };
}

function native(
  ...turns: { nativeId: string | null; text: string; items?: ChatItem[] }[]
): ChatNativeHistory {
  return {
    turns: turns.map((turn) => ({
      prompt: { kind: "user-message", id: `native-${turn.nativeId ?? turn.text}`, text: turn.text },
      nativeId: turn.nativeId,
      items: turn.items ?? [],
    })),
  };
}

for (const kind of ["opencode", "claude"] as const) {
  test(`${kind}: reload appends only trailing native turns once`, async () => {
    const started: ReconcileDriver[] = [];
    const chat = serviceFor(kind, started);
    try {
      const driver = await startDriver(chat, started, kind, `reload-append-${kind}`);
      driver.timeline.put(prompt("stored-p1", "first"));
      driver.timeline.put(answer("stored-a1", "one"));
      driver.nativeHistory = native(
        { nativeId: "p1", text: "first", items: [answer("native-a1", "one")] },
        { nativeId: "p2", text: "external", items: [answer("native-a2", "two")] },
      );

      expect(await chat.reload(subject(driver.sessionId, kind))).toEqual({
        status: "appended",
        addedCount: 2,
      });
      const items = driver.timeline.snapshot().items.map((entry) => entry.item);
      expect(items.map((item) => item.id)).toEqual([
        "stored-p1",
        "stored-a1",
        "native-p2",
        "native-a2",
      ]);
      expect(
        chat.history(subject(driver.sessionId, kind)).items.map((entry) => entry.item.id),
      ).toEqual(["stored-p1", "stored-a1", "native-p2", "native-a2"]);

      // The appended items are now part of the active segment, so the same history adds nothing.
      expect(await chat.reload(subject(driver.sessionId, kind))).toEqual({
        status: "unchanged",
        addedCount: 0,
      });
      expect(chat.history(subject(driver.sessionId, kind)).items).toHaveLength(4);
    } finally {
      await chat.closeAll();
    }
  });

  test(`${kind}: a diverged native prefix leaves the saved timeline untouched`, async () => {
    const started: ReconcileDriver[] = [];
    const chat = serviceFor(kind, started);
    try {
      const driver = await startDriver(chat, started, kind, `reload-diverge-${kind}`);
      driver.timeline.put(prompt("stored-p1", "first"));
      driver.timeline.put(answer("stored-a1", "one"));
      const before = chat.history(subject(driver.sessionId, kind));
      driver.nativeHistory = native({ nativeId: "p1", text: "edited externally" });

      expect(await chat.reload(subject(driver.sessionId, kind))).toEqual({
        status: "diverged",
        reason: "prompt 1 differs from the agent's history",
      });
      expect(chat.history(subject(driver.sessionId, kind))).toEqual(before);
    } finally {
      await chat.closeAll();
    }
  });
}

test("reload refuses a working turn without touching it", async () => {
  const started: ReconcileDriver[] = [];
  const chat = serviceFor("claude", started);
  try {
    const driver = await startDriver(chat, started, "claude", "reload-working");
    driver.timeline.put(prompt("stored-p1", "first"));
    driver.timeline.setState({ turn: "working" });
    driver.nativeHistory = native({ nativeId: "p1", text: "first" });

    await expect(chat.reload(subject(driver.sessionId, "claude"))).rejects.toBeInstanceOf(
      ChatTurnActiveError,
    );
    expect(driver.timeline.state.turn).toBe("working");
    expect(chat.history(subject(driver.sessionId, "claude")).items).toHaveLength(1);
  } finally {
    await chat.closeAll();
  }
});

test("a driver without native history reports a refresh with nothing compared", async () => {
  const started: ReconcileDriver[] = [];
  const chat = serviceFor("opencode", started);
  try {
    const driver = await startDriver(chat, started, "opencode", "reload-no-history");
    Object.assign(driver, { readHistory: undefined });
    expect(await chat.reload(subject(driver.sessionId, "opencode"))).toEqual({
      status: "reloaded-no-history",
    });
  } finally {
    await chat.closeAll();
  }
});
