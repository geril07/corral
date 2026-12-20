import type {
  ChatAssistantMessage,
  ChatItem,
  ChatReasoning,
  ChatSessionState,
  ChatStreamMessage,
  ChatSubagentDescriptor,
  ChatToolCall,
} from "@corral/protocol/chat";
import type { ChatHistoryOutput, ChatWatchInput } from "@corral/protocol/rpc";
import { ORPCError } from "@orpc/client";
import { expect, test, vi } from "vite-plus/test";
import {
  queuedEntrySendNowState,
  recoveryQueueEntries,
  visibleQueuedEntries,
} from "./chat-state.ts";
import { createChatStore, type ChatSource } from "./chat-store.ts";
import type { ConnectionState } from "./connection-state.ts";
import { Store } from "./store.ts";

const SESSION = "session-1";
const REFUSAL = "This server has no chat driver for any session yet.";

/** The shape a real refused `chat.watch` takes: the sentence lives in `data.message`, not `message`. */
function chatRefusal(reason: "no-driver" | "not-started" | "exited" = "no-driver") {
  return new ORPCError("CHAT_UNAVAILABLE", {
    defined: true,
    data: { message: REFUSAL, reason },
  });
}

const idle: ChatSessionState = {
  turn: "idle",
  turnStartedAt: null,
  turnEndedAt: null,
  steering: [],
  queue: [],
  model: null,
  models: [],
  reasoning: null,
  reasoningLevels: [],
  context: null,
};

const user: ChatItem = { kind: "user-message", id: "u1", text: "Fix the flaky test" };

function assistant(text: string, streaming: boolean): ChatAssistantMessage {
  return { kind: "assistant-message", id: "a1", text, streaming };
}

function reasoning(text: string, streaming: boolean): ChatReasoning {
  return { kind: "reasoning", id: "r1", text, streaming };
}

const tool: ChatToolCall = {
  kind: "tool-call",
  id: "t1",
  name: "bash",
  arguments: '{"command":"pnpm test"}',
  status: "running",
  output: null,
  diff: null,
};

/** A watch whose messages the test pushes: one stream per `chat.watch` call. */
class FakeWatch implements AsyncIterable<ChatStreamMessage> {
  readonly #messages: ChatStreamMessage[] = [];
  #notify: (() => void) | undefined;
  #ended = false;
  /** Messages the store pulled; the signal a test waits on after `close()`. */
  pulled = 0;

  push(...messages: ChatStreamMessage[]): void {
    this.#messages.push(...messages);
    this.#notify?.();
  }

  end(): void {
    this.#ended = true;
    this.#notify?.();
  }

  [Symbol.asyncIterator](): AsyncIterator<ChatStreamMessage> {
    return {
      next: async (): Promise<IteratorResult<ChatStreamMessage>> => {
        for (;;) {
          const message = this.#messages.shift();
          if (message !== undefined) {
            this.pulled += 1;
            return { done: false, value: message };
          }
          if (this.#ended) return { done: true, value: undefined };
          // One message at a time, in order: a fake stream, not a batch to run in parallel.
          // oxlint-disable-next-line eslint/no-await-in-loop -- one message per pull, in order
          await new Promise<void>((resolve) => {
            this.#notify = resolve;
          });
          this.#notify = undefined;
        }
      },
      return: async (): Promise<IteratorResult<ChatStreamMessage>> => {
        this.end();
        return { done: true, value: undefined };
      },
    };
  }
}

/**
 * A store on a fake stream: the server half of `chat.watch` arrives in B1, so these tests drive
 * its messages directly and inspect what the store asks for on each (re)connection. `reject`
 * makes every watch call fail, which is how a refusal (`CHAT_UNAVAILABLE`) is exercised.
 */
function fakeChat(
  options: {
    reject?: Error;
    refusals?: number;
    history?: ChatSource["history"];
    watch?: boolean;
  } = {},
) {
  const state = new Store<ConnectionState>({ status: "connected" });
  const calls: ChatWatchInput[] = [];
  const streams: FakeWatch[] = [];
  let refusals = options.reject ? (options.refusals ?? Number.POSITIVE_INFINITY) : 0;
  const source: ChatSource = {
    state,
    ...(options.history && { history: options.history }),
    watch: (input) => {
      calls.push(input);
      if (options.reject && refusals > 0) {
        refusals -= 1;
        return Promise.reject(options.reject);
      }
      const stream = new FakeWatch();
      streams.push(stream);
      return Promise.resolve(stream);
    },
  };
  const store = createChatStore(source, SESSION, { watch: options.watch ?? true });
  const stop = () => {
    store.close();
    for (const stream of streams) stream.end();
  };
  return { state, calls, streams, store, stop };
}

const waitFor = (assertion: () => void) => vi.waitFor(assertion, { timeout: 2_000, interval: 10 });

const snapshot = (
  sequence: number,
  state: ChatSessionState,
  items: ChatItem[],
  options: {
    epoch?: string;
    hasOlder?: boolean;
    oldestSeq?: number | null;
    subagents?: ChatSubagentDescriptor[];
  } = {},
): ChatStreamMessage => ({
  type: "snapshot",
  snapshot: {
    epoch: options.epoch ?? "epoch-1",
    sequence,
    state,
    items: items.map((item, index) => ({ seq: index + (options.oldestSeq ?? 1), item })),
    hasOlder: options.hasOlder ?? false,
    oldestSeq: options.oldestSeq ?? (items.length > 0 ? 1 : null),
    subagents: options.subagents ?? [],
  },
});

const event = (
  sequence: number,
  value: Extract<ChatStreamMessage, { type: "event" }>["event"],
): ChatStreamMessage => ({
  type: "event",
  sequence,
  event: value,
});

test("a snapshot fills the store, then events apply by sequence and item id", async () => {
  const chat = fakeChat();
  try {
    await waitFor(() => expect(chat.calls).toHaveLength(1));
    expect(chat.calls[0]).toEqual({ sessionId: SESSION });
    expect(chat.store.getSnapshot().loaded).toBe(false);

    chat.streams[0]!.push(snapshot(1, { ...idle, turn: "working" }, [user, assistant("", true)]));
    await waitFor(() => expect(chat.store.getSnapshot().loaded).toBe(true));

    chat.streams[0]!.push(
      event(2, { type: "delta", itemId: "a1", text: "Look" }),
      event(3, { type: "item", item: tool }),
      event(4, { type: "item", item: { ...tool, status: "done", output: "ok" } }),
      event(5, { type: "state", state: { ...idle, turn: "settled" } }),
    );

    await waitFor(() => {
      const state = chat.store.getSnapshot();
      expect(state.sequence).toBe(5);
      expect(state.items).toEqual([
        user,
        assistant("Look", true),
        { ...tool, status: "done", output: "ok" },
      ]);
      expect(state.state.turn).toBe("settled");
    });
  } finally {
    chat.stop();
  }
});

test("turn timing follows the opener across steering, streaming and a tail resync", async () => {
  const chat = fakeChat();
  const opener = { ...user, acceptedAt: 10_000 };
  const steer = { ...user, id: "u2", steer: true, acceptedAt: 62_000 } as const;
  const turn = { startedAt: 60_000, endedAt: 132_000, outcome: "settled" } as const;
  const settled = {
    ...idle,
    turn: "settled",
    turnStartedAt: turn.startedAt,
    turnEndedAt: turn.endedAt,
  } as const;
  try {
    await waitFor(() => expect(chat.calls).toHaveLength(1));
    const stream = chat.streams[0]!;
    stream.push(
      snapshot(1, idle, [opener]),
      event(2, {
        type: "state",
        state: { ...idle, turn: "working", turnStartedAt: turn.startedAt },
        turnUpdate: { itemId: user.id, turn: { startedAt: turn.startedAt } },
      }),
      event(3, { type: "item", item: steer }),
      event(4, { type: "item", item: assistant("", true) }),
      event(5, { type: "delta", itemId: "a1", text: "Done" }),
    );
    await waitFor(() => expect(chat.store.getSnapshot().sequence).toBe(5));
    expect(chat.store.getSnapshot().items).toEqual([
      { ...opener, turn: { startedAt: turn.startedAt } },
      steer,
      assistant("Done", true),
    ]);
    const reply = { ...assistant("Done", false), receivedAt: 130_000 };
    stream.push(
      event(6, { type: "item", item: reply }),
      event(7, { type: "state", state: settled, turnUpdate: { itemId: user.id, turn } }),
      snapshot(8, settled, [reply], { hasOlder: true, oldestSeq: 3 }),
    );
    await waitFor(() => expect(chat.store.getSnapshot().sequence).toBe(8));
    expect(chat.store.getSnapshot().items).toEqual([{ ...opener, turn }, steer, reply]);
  } finally {
    chat.stop();
  }
});

test("settling a paged-out prompt patches the pending page without inserting a tail item", async () => {
  const page = Promise.withResolvers<ChatHistoryOutput>();
  const chat = fakeChat({ history: () => page.promise });
  try {
    await waitFor(() => expect(chat.calls).toHaveLength(1));
    const reply = assistant("Done", false);
    chat.streams[0]!.push(
      snapshot(1, { ...idle, turn: "working" }, [reply], { hasOlder: true, oldestSeq: 3 }),
    );
    await waitFor(() => expect(chat.store.getSnapshot().loaded).toBe(true));
    const loading = chat.store.loadOlder();
    const turn = { startedAt: 10, endedAt: 20, outcome: "settled" } as const;
    chat.streams[0]!.push(
      event(2, {
        type: "state",
        state: { ...idle, turn: "settled" },
        turnUpdate: { itemId: user.id, turn },
      }),
    );
    await waitFor(() => expect(chat.store.getSnapshot().sequence).toBe(2));
    expect(chat.store.getSnapshot().items).toEqual([reply]);
    expect(chat.store.getSnapshot().state.turn).toBe("settled");
    const legacy = { ...user, id: "legacy" };
    page.resolve({
      epoch: "epoch-1",
      items: [
        { seq: 1, item: legacy },
        { seq: 2, item: { ...user, turn: { startedAt: 10 } } },
      ],
      hasOlder: false,
      oldestSeq: 1,
      newestSeq: 2,
    });
    await loading;
    chat.streams[0]!.push(snapshot(3, idle, [reply], { hasOlder: true, oldestSeq: 3 }));
    await waitFor(() => expect(chat.store.getSnapshot().sequence).toBe(3));
    expect(chat.store.getSnapshot().items).toEqual([legacy, { ...user, turn }, reply]);
  } finally {
    chat.stop();
  }
});

test("a failed older page is surfaced and cleared before the next attempt", async () => {
  let fail = true;
  const chat = fakeChat({
    watch: false,
    history: async (input) => {
      if (input.beforeSeq === undefined) {
        return {
          epoch: "epoch-1",
          items: [{ seq: 3, item: assistant("Done", false) }],
          hasOlder: true,
          oldestSeq: 3,
          newestSeq: 3,
        };
      }
      if (fail)
        throw new ORPCError("CHAT_UNAVAILABLE", {
          defined: true,
          data: { message: REFUSAL, reason: "exited" },
        });
      return {
        epoch: "epoch-1",
        items: [{ seq: 1, item: user }],
        hasOlder: false,
        oldestSeq: 1,
        newestSeq: 1,
      };
    },
  });
  try {
    await waitFor(() => expect(chat.store.getSnapshot().loaded).toBe(true));
    await chat.store.loadOlder();

    expect(chat.store.getSnapshot()).toMatchObject({
      loadingOlder: false,
      olderFailure: { code: "CHAT_UNAVAILABLE", message: REFUSAL, reason: "exited" },
    });
    expect(chat.store.getSnapshot().items).toHaveLength(1);

    fail = false;
    const retry = chat.store.loadOlder();
    expect(chat.store.getSnapshot().olderFailure).toBeNull();
    await retry;
    expect(chat.store.getSnapshot().olderFailure).toBeNull();
    expect(chat.store.getSnapshot().items.map((item) => item.id)).toEqual(["u1", "a1"]);
  } finally {
    chat.stop();
  }
});

test("a watch failure survives older pages and a racing history reload", async () => {
  const older = Promise.withResolvers<ChatHistoryOutput>();
  const reload = Promise.withResolvers<ChatHistoryOutput>();
  const chat = fakeChat({
    history: (input) => (input.beforeSeq === undefined ? reload.promise : older.promise),
  });
  try {
    await waitFor(() => expect(chat.calls).toHaveLength(1));
    chat.streams[0]!.push(snapshot(1, idle, [user], { hasOlder: true, oldestSeq: 2 }));
    await waitFor(() => expect(chat.store.getSnapshot().loaded).toBe(true));

    // Two clean stream ends exhaust the retry and leave the failure banner on the store.
    chat.streams[0]!.end();
    await waitFor(() => expect(chat.calls).toHaveLength(2));
    chat.streams[1]!.end();
    await waitFor(() => expect(chat.store.getSnapshot().failure?.code).toBe("CHAT_STREAM_ENDED"));
    const failure = chat.store.getSnapshot().failure;

    const loadingOlder = chat.store.loadOlder();
    older.resolve({
      epoch: "epoch-1",
      items: [{ seq: 1, item: assistant("Older", false) }],
      hasOlder: false,
      oldestSeq: 1,
      newestSeq: 1,
    });
    await loadingOlder;
    expect(chat.store.getSnapshot().failure).toEqual(failure);

    const reloading = chat.store.reloadHistory();
    reload.resolve({
      epoch: "epoch-1",
      items: [{ seq: 2, item: assistant("Fresh", false) }],
      hasOlder: false,
      oldestSeq: 2,
      newestSeq: 2,
    });
    await reloading;
    expect(chat.store.getSnapshot().failure).toEqual(failure);
  } finally {
    chat.stop();
  }
});

test("reloadHistory joins an in-flight history fetch and a reconnect retry clears its failure", async () => {
  const first = Promise.withResolvers<ChatHistoryOutput>();
  const second = Promise.withResolvers<ChatHistoryOutput>();
  let calls = 0;
  const chat = fakeChat({
    watch: false,
    history: () => (++calls === 1 ? first.promise : second.promise),
  });
  try {
    await waitFor(() => expect(calls).toBe(1));
    first.reject(chatRefusal("exited"));
    await waitFor(() => expect(chat.store.getSnapshot().failure?.message).toBe(REFUSAL));

    chat.state.set({ status: "disconnected", attempt: 1, startedAt: Date.now() });
    chat.state.set({ status: "connected" });
    await waitFor(() => expect(calls).toBe(2));
    let reloaded = false;
    const reload = chat.store.reloadHistory().then(() => {
      reloaded = true;
    });
    await Promise.resolve();
    expect(calls).toBe(2);
    expect(reloaded).toBe(false);

    second.resolve({
      epoch: "epoch-1",
      items: [{ seq: 1, item: user }],
      hasOlder: false,
      oldestSeq: 1,
      newestSeq: 1,
    });
    await reload;
    expect(calls).toBe(2);
    expect(chat.store.getSnapshot()).toMatchObject({
      loaded: true,
      failure: null,
      items: [user],
    });
  } finally {
    chat.stop();
  }
});

test("stopping a watch refreshes the history tail so a late divider becomes visible", async () => {
  const divider: ChatItem = {
    kind: "provider-switch",
    id: "sw-fail",
    fromKind: "pi",
    fromModel: null,
    toKind: "claude",
    toModel: null,
    handoff: { includedItems: 1, omittedItems: 0, truncated: false, charCount: 20 },
    status: "failed",
    error: "switch failed",
  };
  const chat = fakeChat({
    history: async () => ({
      epoch: "epoch-1",
      items: [
        { seq: 1, item: user },
        { seq: 2, item: divider },
      ],
      hasOlder: false,
      oldestSeq: 1,
      newestSeq: 2,
    }),
  });
  try {
    await waitFor(() => expect(chat.calls).toHaveLength(1));
    chat.streams[0]!.push(snapshot(1, idle, [user]));
    await waitFor(() => expect(chat.store.getSnapshot().loaded).toBe(true));
    expect(chat.store.getSnapshot().items).toEqual([user]);

    chat.store.setWatching(false);
    await waitFor(() => expect(chat.store.getSnapshot().items).toContainEqual(divider));
  } finally {
    chat.stop();
  }
});

test("cold history applies the root session's next-turn selection and older pages keep it", async () => {
  const selection = {
    model: { provider: "stub", id: "stub-1" },
    level: null,
  };
  const chat = fakeChat({
    watch: false,
    history: async (input) => ({
      epoch: "epoch-1",
      items: input.beforeSeq === undefined ? [{ seq: 2, item: assistant("Done", false) }] : [],
      hasOlder: input.beforeSeq === undefined,
      oldestSeq: input.beforeSeq === undefined ? 2 : null,
      newestSeq: input.beforeSeq === undefined ? 2 : null,
      selection:
        input.beforeSeq === undefined
          ? selection
          : { model: { provider: "stub", id: "stub-2" }, level: "high" },
    }),
  });
  try {
    await waitFor(() => expect(chat.store.getSnapshot().loaded).toBe(true));
    expect(chat.store.getSnapshot().state.selection).toEqual(selection);
    await chat.store.loadOlder();
    expect(chat.store.getSnapshot().state.selection).toEqual(selection);
  } finally {
    chat.stop();
  }
});

test("a delayed search page cannot restore rows after a rewind", async () => {
  const page = Promise.withResolvers<ChatHistoryOutput>();
  const chat = fakeChat({ history: () => page.promise });
  try {
    const stream = chat.streams[0]!;
    stream.push(snapshot(1, idle, [assistant("Done", false)], { hasOlder: true, oldestSeq: 2 }));
    await waitFor(() => expect(chat.store.getSnapshot().loaded).toBe(true));
    const loading = chat.store.loadWindow(1);
    stream.push(snapshot(2, idle, [], { epoch: "epoch-2" }));
    await waitFor(() => expect(chat.store.getSnapshot().epoch).toBe("epoch-2"));
    page.resolve({
      epoch: "epoch-1",
      items: [{ seq: 1, item: user }],
      hasOlder: false,
      oldestSeq: 1,
      newestSeq: 1,
    });
    await loading;
    expect(chat.store.getSnapshot()).toMatchObject({ epoch: "epoch-2", items: [] });
  } finally {
    chat.stop();
  }
});

test("streamed assistant and reasoning text is assembled from deltas", async () => {
  const chat = fakeChat();
  try {
    await waitFor(() => expect(chat.calls).toHaveLength(1));
    chat.streams[0]!.push(
      snapshot(1, { ...idle, turn: "working" }, [assistant("", true), reasoning("", true)]),
    );
    await waitFor(() => expect(chat.store.getSnapshot().loaded).toBe(true));

    chat.streams[0]!.push(
      event(2, { type: "delta", itemId: "a1", text: "Hel" }),
      event(3, { type: "delta", itemId: "a1", text: "lo" }),
      event(4, { type: "delta", itemId: "r1", text: "Think" }),
      // The agent's final text is authoritative: it replaces the assembled text and ends streaming.
      event(5, { type: "item", item: assistant("Hello", false) }),
    );

    await waitFor(() => {
      expect(chat.store.getSnapshot().items).toEqual([
        assistant("Hello", false),
        reasoning("Think", true),
      ]);
    });
  } finally {
    chat.stop();
  }
});

test("a reconnect asks for the events after the last sequence and applies them", async () => {
  const chat = fakeChat();
  try {
    await waitFor(() => expect(chat.calls).toHaveLength(1));
    chat.streams[0]!.push(snapshot(5, idle, [user]));
    await waitFor(() => expect(chat.store.getSnapshot().sequence).toBe(5));

    chat.state.set({ status: "disconnected", attempt: 1, startedAt: Date.now() });
    chat.streams[0]!.end();
    chat.state.set({ status: "connected" });

    await waitFor(() => expect(chat.calls).toHaveLength(2));
    expect(chat.calls[1]).toEqual({ sessionId: SESSION, after: 5, epoch: "epoch-1" });

    // What the server recorded while this client was away: no snapshot, just the missing events.
    chat.streams[1]!.push(event(6, { type: "item", item: assistant("done", false) }));

    await waitFor(() => {
      const state = chat.store.getSnapshot();
      expect(state.sequence).toBe(6);
      expect(state.items).toEqual([user, assistant("done", false)]);
    });
  } finally {
    chat.stop();
  }
});

test("a sequence gap makes the store ask for a snapshot and rebuild the timeline", async () => {
  const chat = fakeChat();
  try {
    await waitFor(() => expect(chat.calls).toHaveLength(1));
    chat.streams[0]!.push(snapshot(5, idle, [user]));
    await waitFor(() => expect(chat.store.getSnapshot().sequence).toBe(5));

    chat.state.set({ status: "disconnected", attempt: 1, startedAt: Date.now() });
    chat.streams[0]!.end();
    chat.state.set({ status: "connected" });
    await waitFor(() => expect(chat.calls).toHaveLength(2));
    expect(chat.calls[1]).toEqual({ sessionId: SESSION, after: 5, epoch: "epoch-1" });

    // The server no longer has 6 and 7, but this client asked for 6: the stream jumps to 8.
    chat.streams[1]!.push(event(8, { type: "item", item: assistant("late", false) }));

    await waitFor(() => expect(chat.calls).toHaveLength(3));
    // Without `after`, the server must start with a snapshot instead of replaying.
    expect(chat.calls[2]).toEqual({ sessionId: SESSION });

    chat.streams[2]!.push(snapshot(9, { ...idle, turn: "settled" }, [user, tool]));
    await waitFor(() => {
      const state = chat.store.getSnapshot();
      expect(state.sequence).toBe(9);
      expect(state.items).toEqual([user, tool]);
    });

    // The rebuilt timeline keeps growing from the snapshot's sequence.
    chat.streams[2]!.push(event(10, { type: "item", item: assistant("after", false) }));
    await waitFor(() => {
      const state = chat.store.getSnapshot();
      expect(state.sequence).toBe(10);
      expect(state.items).toHaveLength(3);
    });
  } finally {
    chat.stop();
  }
});

test("an event before any snapshot is treated as a gap and asks for one", async () => {
  const chat = fakeChat();
  try {
    await waitFor(() => expect(chat.calls).toHaveLength(1));
    chat.streams[0]!.push(event(1, { type: "item", item: user }));

    await waitFor(() => expect(chat.calls).toHaveLength(2));
    expect(chat.calls[1]).toEqual({ sessionId: SESSION });

    chat.streams[1]!.push(snapshot(2, idle, [user]));
    await waitFor(() => {
      expect(chat.store.getSnapshot().loaded).toBe(true);
      expect(chat.store.getSnapshot().sequence).toBe(2);
    });
  } finally {
    chat.stop();
  }
});

test("a clean end of the stream watches again once instead of freezing", async () => {
  const chat = fakeChat();
  try {
    await waitFor(() => expect(chat.calls).toHaveLength(1));
    chat.streams[0]!.push(snapshot(5, idle, [user]));
    await waitFor(() => expect(chat.store.getSnapshot().sequence).toBe(5));

    // The server may end a watch; that is not the end of the chat.
    chat.streams[0]!.end();
    await waitFor(() => expect(chat.calls).toHaveLength(2));
    expect(chat.calls[1]).toEqual({ sessionId: SESSION, after: 5, epoch: "epoch-1" });

    chat.streams[1]!.push(event(6, { type: "item", item: assistant("still here", false) }));
    await waitFor(() => expect(chat.store.getSnapshot().sequence).toBe(6));
    expect(chat.store.getSnapshot().failure).toBeNull();

    // The retry ended too: record why and wait for the next connection change, not another call.
    chat.streams[1]!.end();
    await waitFor(() => expect(chat.store.getSnapshot().failure?.code).toBe("CHAT_STREAM_ENDED"));
    expect(chat.calls).toHaveLength(2);
  } finally {
    chat.stop();
  }
});

test("a refused watch is reported on the store instead of disappearing", async () => {
  const chat = fakeChat({ reject: chatRefusal() });
  try {
    // One refusal is retried immediately; after the second, the failure stays on the store.
    await waitFor(() =>
      expect(chat.store.getSnapshot().failure).toEqual({
        code: "CHAT_UNAVAILABLE",
        message: REFUSAL,
        reason: "no-driver",
      }),
    );
    expect(chat.calls).toHaveLength(2);
  } finally {
    chat.stop();
  }
});

test("a retry that is accepted clears the refusal before any message arrives", async () => {
  const chat = fakeChat({ reject: chatRefusal(), refusals: 1 });
  try {
    // The first call is refused, the immediate retry is accepted. No message has been applied yet,
    // so only the accepted call can have cleared the refusal.
    await waitFor(() => expect(chat.streams).toHaveLength(1));
    expect(chat.calls).toHaveLength(2);
    expect(chat.store.getSnapshot().failure).toBeNull();
    expect(chat.store.getSnapshot().loaded).toBe(false);

    chat.streams[0]!.push(snapshot(1, idle, [user]));
    await waitFor(() => expect(chat.store.getSnapshot().loaded).toBe(true));
  } finally {
    chat.stop();
  }
});

test("close stops the watch and no message is applied afterwards", async () => {
  const chat = fakeChat();
  try {
    await waitFor(() => expect(chat.calls).toHaveLength(1));
    chat.streams[0]!.push(snapshot(5, idle, [user]));
    await waitFor(() => expect(chat.store.getSnapshot().sequence).toBe(5));

    chat.store.close();
    const stream = chat.streams[0]!;
    const pulled = stream.pulled;
    stream.push(event(6, { type: "item", item: assistant("late", false) }));

    // The store pulls the message and then drops it because the store is closed; no retry either.
    await waitFor(() => expect(stream.pulled).toBe(pulled + 1));
    expect(chat.store.getSnapshot().sequence).toBe(5);
    expect(chat.calls).toHaveLength(1);
  } finally {
    chat.stop();
  }
});

test("close aborts the live watch instead of leaving its iterator waiting", async () => {
  const state = new Store<ConnectionState>({ status: "connected" });
  let signal: AbortSignal | undefined;
  const watch = (input: ChatWatchInput, nextSignal?: AbortSignal) => {
    void input;
    signal = nextSignal;
    const iterator = {
      next: () =>
        new Promise<IteratorResult<ChatStreamMessage>>((_, reject) => {
          nextSignal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    };
    return Promise.resolve({ [Symbol.asyncIterator]: () => iterator });
  };
  const store = createChatStore({ state, watch }, SESSION);
  await waitFor(() => expect(signal).toBeDefined());
  store.close();
  expect(signal?.aborted).toBe(true);
});

test("cold open loads persisted history without calling chat.watch, supports loadOlder with deduplication, and transitions to live watch", async () => {
  const state = new Store<ConnectionState>({ status: "connected" });
  const watchCalls: ChatWatchInput[] = [];
  const historyCalls: Array<{ sessionId: string; beforeSeq?: number | undefined }> = [];
  const streams: FakeWatch[] = [];
  const store = createChatStore(
    {
      state,
      watch: (input) => {
        watchCalls.push(input);
        const stream = new FakeWatch();
        streams.push(stream);
        return Promise.resolve(stream);
      },
      history: async (input) => {
        historyCalls.push(input);
        if (input.beforeSeq === undefined) {
          return {
            epoch: "epoch-1",
            items: [
              { seq: 3, item: { kind: "user-message", id: "u3", text: "Third" } },
              {
                seq: 4,
                item: { kind: "assistant-message", id: "a4", text: "Fourth", streaming: false },
              },
            ],
            hasOlder: true,
            oldestSeq: 3,
            newestSeq: 4,
          };
        }
        // Include overlapping id `u3` to verify deduplication.
        return {
          epoch: "epoch-1",
          items: [
            { seq: 1, item: { kind: "user-message", id: "u1", text: "First" } },
            {
              seq: 2,
              item: { kind: "assistant-message", id: "a2", text: "Second", streaming: false },
            },
            { seq: 3, item: { kind: "user-message", id: "u3", text: "Stale duplicate" } },
          ],
          hasOlder: false,
          oldestSeq: 1,
          newestSeq: 3,
        };
      },
    },
    SESSION,
    { watch: false },
  );
  try {
    await waitFor(() => expect(store.getSnapshot().loaded).toBe(true));
    expect(watchCalls).toHaveLength(0);
    expect(historyCalls).toEqual([{ sessionId: SESSION }]);
    expect(store.getSnapshot().items.map((i) => i.id)).toEqual(["u3", "a4"]);
    expect(store.getSnapshot().hasOlder).toBe(true);
    expect(store.getSnapshot().oldestSeq).toBe(3);

    await store.loadOlder();
    expect(historyCalls).toEqual([{ sessionId: SESSION }, { sessionId: SESSION, beforeSeq: 3 }]);
    expect(store.getSnapshot().items.map((i) => i.id)).toEqual(["u1", "a2", "u3", "a4"]);
    // Kept the newer copy of `u3`.
    expect(store.getSnapshot().items[2]).toMatchObject({ id: "u3", text: "Third" });
    expect(store.getSnapshot().hasOlder).toBe(false);
    expect(store.getSnapshot().oldestSeq).toBe(1);

    // Transition to live watch (e.g. after auto-resume on send).
    store.setWatching(true);
    await waitFor(() => expect(watchCalls).toHaveLength(1));
    streams[0]!.push(
      snapshot(
        10,
        { ...idle, turn: "working" },
        [
          { kind: "user-message", id: "u3", text: "Third" },
          { kind: "assistant-message", id: "a4", text: "Fourth", streaming: false },
          { kind: "user-message", id: "u5", text: "Resumed prompt" },
        ],
        { epoch: "epoch-1", hasOlder: true, oldestSeq: 3 },
      ),
    );
    await waitFor(() => expect(store.getSnapshot().live).toBe(true));
    // Older loaded items (u1, a2) are preserved when the tail snapshot arrives within the same epoch.
    expect(store.getSnapshot().items.map((i) => i.id)).toEqual(["u1", "a2", "u3", "a4", "u5"]);
    expect(store.getSnapshot().hasOlder).toBe(false);
    expect(store.getSnapshot().oldestSeq).toBe(1);
  } finally {
    store.close();
    for (const s of streams) s.end();
  }
});

test("subagent snapshot entries and events keep the descriptors current", async () => {
  const chat = fakeChat();
  try {
    await waitFor(() => expect(chat.calls).toHaveLength(1));
    const running: ChatSubagentDescriptor = {
      id: "toolu_1",
      parentSubagentId: null,
      origin: "provider_native",
      kind: "claude",
      runId: null,
      toolCallId: "toolu_1",
      title: "Explore",
      subtitle: null,
      status: "running",
      createdAt: 1,
      updatedAt: 1,
    };
    const waitingOnSubagents = { startedAt: 1, subagentIds: [running.id] };
    chat.streams[0]!.push(
      snapshot(1, { ...idle, waitingOnSubagents }, [], {
        subagents: [{ ...running, startedAt: 1, model: "opus" }],
      }),
    );
    await waitFor(() => expect(chat.store.getSnapshot().loaded).toBe(true));
    expect(chat.store.getSnapshot().state.waitingOnSubagents).toEqual(waitingOnSubagents);

    chat.streams[0]!.push(
      event(2, {
        type: "subagent",
        subagent: { ...running, status: "completed", updatedAt: 2 },
      }),
    );
    await waitFor(() => expect(chat.store.getSnapshot().subagents[0]?.status).toBe("completed"));
    expect(chat.store.getSnapshot().subagents).toMatchObject([{ startedAt: 1, model: "opus" }]);
    const result: ChatItem = {
      kind: "subagent-result",
      id: "result",
      subagentId: running.id,
      agentKind: running.kind,
      origin: running.origin,
      title: running.title,
      status: "completed",
      endedAt: 2,
      resultPreview: "Done",
    };
    chat.streams[0]!.push(event(3, { type: "item", item: result }));
    chat.streams[0]!.push(event(4, { type: "item", item: result }));
    chat.streams[0]!.push(snapshot(5, idle, [result]));
    await waitFor(() => expect(chat.store.getSnapshot().items).toEqual([result]));
  } finally {
    chat.store.close();
    for (const stream of chat.streams) stream.end();
  }
});

test("queue selectors separate visible queued entries from recovery entries", () => {
  const state: ChatSessionState = {
    ...idle,
    queue: [
      { id: "q1", text: "pending", selection: null, status: "queued" },
      { id: "q2", text: "sending", selection: null, status: "sending" },
      { id: "q3", text: "accepted", selection: null, status: "accepted" },
      { id: "q4", text: "failed", selection: null, status: "undelivered" },
      { id: "q5", text: "uncertain", selection: null, status: "uncertain-idle" },
      { id: "q6", text: "done", selection: null, status: "completed" },
    ],
  };
  expect(visibleQueuedEntries(state).map((entry) => entry.id)).toEqual(["q1"]);
  expect(recoveryQueueEntries(state).map((entry) => entry.id)).toEqual(["q4", "q5"]);
});

test("queuedEntrySendNowState matches server steer and idle-prompt rules", () => {
  const model = { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet" };
  const entry = {
    id: "q1",
    text: "follow up",
    selection: {
      kind: "pi" as const,
      profileId: null,
      profileRevision: null,
      model: { provider: "anthropic", id: "claude-sonnet" },
      level: "high",
    },
    status: "queued" as const,
  };
  const workingState: ChatSessionState = {
    ...idle,
    turn: "working",
    model,
    reasoning: "high",
    sendBlocked: { reason: "dispatching", message: "Delivering", queueId: "q0" },
  };
  expect(queuedEntrySendNowState(entry, workingState, { steer: true })).toEqual({
    available: true,
    mode: "steer",
  });
  expect(queuedEntrySendNowState(entry, workingState, { steer: false })).toEqual({
    available: false,
    mode: null,
    reason: "steer-unsupported",
  });
  expect(
    queuedEntrySendNowState(entry, { ...workingState, reasoning: "low" }, { steer: true }),
  ).toEqual({
    available: false,
    mode: null,
    reason: "target-mismatch",
  });
  expect(
    queuedEntrySendNowState(
      {
        ...entry,
        switchTarget: {
          kind: "claude",
          profileId: null,
          profileRevision: null,
          model: null,
          level: null,
        },
      },
      workingState,
      { steer: true },
    ),
  ).toEqual({
    available: false,
    mode: null,
    reason: "switch-cannot-steer",
  });

  // Idle mode allows prompt when unblocked, and blocks when sendBlocked is set.
  expect(queuedEntrySendNowState(entry, { ...idle, sendBlocked: null }, { steer: false })).toEqual({
    available: true,
    mode: "prompt",
  });
  expect(
    queuedEntrySendNowState(
      entry,
      { ...idle, sendBlocked: { reason: "delivery-uncertain", message: "Uncertain" } },
      { steer: true },
    ),
  ).toEqual({
    available: false,
    mode: null,
    reason: "blocked",
  });
});
