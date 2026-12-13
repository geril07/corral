import { expect, test } from "vite-plus/test";
import { ChatItem, ChatStreamMessage, ChatSubagentDescriptor } from "./chat.ts";

const assistant = { kind: "assistant-message", id: "a1", text: "Done", streaming: false };

const idle = {
  turn: "idle",
  turnStartedAt: null,
  turnEndedAt: null,
  steering: [],
  followUp: [],
  model: null,
  models: [],
  reasoning: null,
  reasoningLevels: [],
  selectionIssue: null,
  context: null,
} as const;

test("a snapshot carries the tail page, epoch, pagination metadata and the session state", () => {
  const message = ChatStreamMessage.parse({
    type: "snapshot",
    snapshot: {
      epoch: "epoch-1",
      sequence: 3,
      hasOlder: true,
      oldestSeq: 1,
      state: {
        turn: "working",
        turnStartedAt: 1_700_000_000_000,
        turnEndedAt: null,
        steering: ["use the smaller helper"],
        followUp: [],
        model: { provider: "anthropic", id: "claude-sonnet-4-5", name: "Sonnet 4.5" },
        models: [{ provider: "anthropic", id: "claude-sonnet-4-5", name: "Sonnet 4.5" }],
        reasoning: "high",
        reasoningLevels: ["low", "high"],
        selectionIssue: null,
        context: { usedTokens: 45_000, maxTokens: 200_000 },
      },
      subagents: [],
      items: [
        {
          seq: 1,
          item: {
            kind: "user-message",
            id: "u1",
            text: "Fix it",
            attachments: [
              { id: "att-1", mimeType: "image/png", filename: "shot.png", byteSize: 1024 },
            ],
          },
        },
        { seq: 2, item: assistant },
        { seq: 3, item: { kind: "reasoning", id: "r1", text: "Think", streaming: true } },
        {
          seq: 4,
          item: {
            kind: "tool-call",
            id: "t1",
            name: "edit",
            arguments: '{"path":"a.ts"}',
            status: "done",
            output: "edited",
            diff: { path: "a.ts", text: "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b\n" },
          },
        },
        {
          seq: 5,
          item: {
            kind: "user-request",
            id: "q1",
            request: "confirm",
            title: "Run the migration?",
            body: "It writes to the local database.",
            options: [],
            placeholder: null,
            prefill: null,
            expiresAt: 1_700_000_000_000,
            status: "answered",
            answer: true,
          },
        },
        { seq: 6, item: { kind: "notice", id: "n1", text: "compacted" } },
        { seq: 7, item: { kind: "error", id: "e1", text: "The provider refused the key." } },
      ],
    },
  });

  expect(message.type).toBe("snapshot");
});

test("events are distinguished by type and every item kind is accepted", () => {
  for (const kind of ["item", "delta", "state"]) {
    const event = ChatStreamMessage.parse({
      type: "event",
      sequence: 4,
      event:
        kind === "item"
          ? { type: "item", item: assistant }
          : kind === "delta"
            ? { type: "delta", itemId: "a1", text: "more" }
            : {
                type: "state",
                state: {
                  turn: "settled",
                  turnStartedAt: 1_700_000_000_000,
                  turnEndedAt: 1_700_000_012_000,
                  steering: [],
                  followUp: [],
                  model: null,
                  models: [],
                  reasoning: null,
                  reasoningLevels: [],
                  selectionIssue: null,
                  context: null,
                },
              },
    });
    expect(event).toMatchObject({ type: "event", sequence: 4 });
  }
});

test("a subagent descriptor travels as an event and a snapshot field", () => {
  const subagent = {
    id: "toolu_1",
    parentSubagentId: null,
    origin: "provider_native" as const,
    kind: "claude" as const,
    runId: null,
    toolCallId: "toolu_1",
    title: "Explore",
    subtitle: null,
    status: "running" as const,
    createdAt: 1,
    updatedAt: 2,
  };
  const event = ChatStreamMessage.parse({
    type: "event",
    sequence: 2,
    event: { type: "subagent", subagent },
  });
  expect(event).toMatchObject({ type: "event", event: { type: "subagent", subagent } });
  expect(
    ChatStreamMessage.parse({
      type: "snapshot",
      snapshot: {
        epoch: "epoch-1",
        sequence: 0,
        state: idle,
        items: [],
        hasOlder: false,
        oldestSeq: null,
        subagents: [subagent],
      },
    }),
  ).toMatchObject({ type: "snapshot", snapshot: { subagents: [subagent] } });
});

test("a plan item is not part of the contract yet", () => {
  expect(ChatItem.safeParse({ kind: "plan", id: "p1", steps: [] }).success).toBe(false);
});

test("a sequence must be a hole-free nonnegative integer where the stream needs one", () => {
  expect(
    ChatStreamMessage.safeParse({
      type: "event",
      sequence: 0,
      event: { type: "item", item: assistant },
    }).success,
  ).toBe(false);
  // Everything but the negative sequence is valid, so only the sequence can make this fail.
  expect(
    ChatStreamMessage.safeParse({
      type: "snapshot",
      snapshot: {
        epoch: "epoch-1",
        sequence: -1,
        state: idle,
        items: [],
        hasOlder: false,
        oldestSeq: null,
        subagents: [],
      },
    }).success,
  ).toBe(false);
});

test("legacy child scope descriptors remain readable without run metadata", () => {
  const legacy = {
    id: "c",
    parentSubagentId: null,
    origin: "provider_native",
    kind: "claude",
    runId: null,
    toolCallId: null,
    title: null,
    subtitle: null,
    status: "completed",
    createdAt: 1,
    updatedAt: 2,
  };
  expect(ChatSubagentDescriptor.parse(legacy)).toEqual(legacy);
});
