import type { ChatItem, ChatSequencedItem } from "@corral/protocol/chat";
import { expect, test } from "vite-plus/test";
import { renderChatHistoryRead } from "./chat-history-read.ts";

function entry(seq: number, item: ChatItem): ChatSequencedItem {
  return { seq, item };
}

test("redacts secrets and strips prior handoff wrappers from a read", () => {
  const wrapper =
    "<chat-history-summary>\nOld summary\n\nUser: hidden\n</chat-history-summary>\n\nContinue please";
  const result = renderChatHistoryRead({
    items: [
      entry(1, { kind: "user-message", id: "u1", text: wrapper }),
      entry(2, {
        kind: "tool-call",
        id: "t1",
        name: "bash",
        arguments: '{"cmd":"cat .env"}',
        status: "done",
        output: "GITHUB_TOKEN=ghp_1234567890abcdef1234567890abcdef1234",
        diff: null,
      }),
    ],
    hasMore: false,
  });

  expect(result.items.map((item) => item.itemId)).toEqual(["u1", "t1"]);
  expect(result.items[0]!.text).toBe("Continue please");
  expect(result.items[1]!.text).toContain("Tool bash (done)");
  expect(result.items[1]!.text).not.toContain("ghp_1234567890");
  expect(result.next).toBeNull();
  expect(result.hasMore).toBe(false);
});

test("chunks one long item by textOffset and names the continuation", () => {
  const text = "abcdefghij".repeat(30);
  const items = [entry(4, { kind: "assistant-message", id: "a1", text, streaming: false })];

  const first = renderChatHistoryRead({ items, hasMore: false }, { maxChars: 120 });
  expect(first.items[0]).toMatchObject({
    seq: 4,
    itemId: "a1",
    kind: "assistant-message",
    textOffset: 0,
    nextTextOffset: 120,
  });
  expect(first.items[0]!.text).toBe(text.slice(0, 120));
  expect(first.next).toEqual({ itemId: "a1", textOffset: 120 });
  expect(first.hasMore).toBe(true);

  const second = renderChatHistoryRead(
    { items, hasMore: false },
    { maxChars: 120, textOffset: 120 },
  );
  expect(second.items[0]).toMatchObject({ textOffset: 120, nextTextOffset: 240 });
  expect(second.items[0]!.text).toBe(text.slice(120, 240));
});

test("spends the text budget forward and continues a fromSeq page at the next item", () => {
  const result = renderChatHistoryRead(
    {
      items: [
        entry(1, { kind: "user-message", id: "u1", text: "a".repeat(50) }),
        entry(2, { kind: "user-message", id: "u2", text: "b".repeat(50) }),
      ],
      hasMore: false,
    },
    { maxChars: 50 },
  );

  expect(result.items.map((item) => item.itemId)).toEqual(["u1"]);
  expect(result.items[0]!.nextTextOffset).toBeNull();
  // A forward page must resume at the first unread row, not at a single-item cursor that would
  // strand the rows after it.
  expect(result.next).toEqual({ fromSeq: 2 });
  expect(result.hasMore).toBe(true);
});

test("reports a forward cursor when the store page has more rows", () => {
  const result = renderChatHistoryRead({
    items: [entry(7, { kind: "notice", id: "n1", text: "note" })],
    hasMore: true,
  });

  expect(result.items[0]!.nextTextOffset).toBeNull();
  expect(result.next).toEqual({ fromSeq: 8 });
  expect(result.hasMore).toBe(true);
});

test("an empty read has no items and no cursor", () => {
  expect(renderChatHistoryRead({ items: [], hasMore: false })).toEqual({
    items: [],
    hasMore: false,
    next: null,
  });
});
