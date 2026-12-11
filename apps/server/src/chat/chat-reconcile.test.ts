import type { ChatItem, ChatUserMessage } from "@corral/protocol/chat";
import { expect, test } from "vite-plus/test";
import {
  nativeTurnsFromItems,
  reconcileNativeHistory,
  type ChatActiveItem,
  type ChatNativeHistory,
  type ChatNativeTurn,
} from "./chat-reconcile.ts";

function prompt(id: string, text: string): ChatUserMessage {
  return { kind: "user-message", id, text };
}

function answer(id: string, text: string): ChatItem {
  return { kind: "assistant-message", id, text, streaming: false };
}

function turn(nativeId: string | null, text: string, items: ChatItem[]): ChatNativeTurn {
  return { prompt: prompt(`native-${nativeId ?? text}`, text), nativeId, items };
}

function native(...turns: ChatNativeTurn[]): ChatNativeHistory {
  return { turns };
}

function stored(nativeId: string | null, text: string): ChatActiveItem {
  return { item: prompt(`stored-${nativeId ?? text}`, text), nativeId };
}

test("turns split at each user prompt and ignore anything before the first one", () => {
  const history = nativeTurnsFromItems(
    [
      { seq: 1, item: answer("a", "orphan") },
      { seq: 2, item: prompt("p1", "first") },
      { seq: 3, item: answer("b", "one") },
      { seq: 4, item: prompt("p2", "second") },
      { seq: 5, item: answer("c", "two") },
    ],
    (item) => item.id,
  );
  expect(history.turns.map((entry) => entry.prompt.text)).toEqual(["first", "second"]);
  expect(history.turns.map((entry) => entry.items.map((item) => item.id))).toEqual([["b"], ["c"]]);
  expect(history.turns.map((entry) => entry.nativeId)).toEqual(["p1", "p2"]);
});

test("a matched prefix appends only the trailing turns' items", () => {
  const result = reconcileNativeHistory(
    [stored("p1", "first"), stored("p2", "second")],
    native(
      turn("p1", "first", [answer("a1", "one")]),
      turn("p2", "second", [answer("a2", "two")]),
      turn("p3", "external", [answer("a3", "three")]),
    ),
  );
  expect(result).toMatchObject({ status: "appended" });
  if (result.status !== "appended") return;
  expect(result.items.map((entry) => entry.item.id)).toEqual(["native-p3", "a3"]);
  expect(result.items[0]?.nativeId).toBe("p3");
});

test("equal prompts with no trailing turn are unchanged", () => {
  expect(
    reconcileNativeHistory(
      [stored("p1", "first")],
      native(turn("p1", "first", [answer("a", "one")])),
    ),
  ).toEqual({ status: "unchanged" });
});

test("a changed prompt diverges and reports which one", () => {
  expect(
    reconcileNativeHistory(
      [stored("p1", "first"), stored(null, "second")],
      native(turn("p1", "first", []), turn("p2", "edited", [])),
    ),
  ).toEqual({ status: "diverged", reason: "prompt 2 differs from the agent's history" });
});

test("a native history shorter than the saved prompts diverges", () => {
  expect(
    reconcileNativeHistory(
      [stored("p1", "first"), stored("p2", "second")],
      native(turn("p1", "first", [])),
    ),
  ).toEqual({
    status: "diverged",
    reason: "the agent's history has 1 of the 2 saved prompts",
  });
});

test("native ids decide a match when both sides have one", () => {
  expect(
    reconcileNativeHistory(
      [stored("p1", "the text the user typed")],
      native(turn("p1", "the same prompt, now rendered differently", [])),
    ),
  ).toEqual({ status: "unchanged" });
});

test("prompt text is the identity when either side has no native id, ignoring whitespace", () => {
  const result = reconcileNativeHistory(
    [stored(null, "  first\n  question ")],
    native(turn("provider-id", "first question", []), turn(null, "follow-up", [])),
  );
  expect(result).toMatchObject({ status: "appended" });
  if (result.status !== "appended") return;
  expect(result.items.map((entry) => entry.item.id)).toEqual(["native-follow-up"]);
});

test("a saved segment with items but no prompt cannot be matched", () => {
  expect(
    reconcileNativeHistory(
      [{ item: answer("a", "orphan"), nativeId: null }],
      native(turn("p1", "first", [])),
    ),
  ).toEqual({ status: "diverged", reason: "the saved timeline has no prompt to match" });
});
