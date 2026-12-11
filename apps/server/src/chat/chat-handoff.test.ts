import type { ChatItem } from "@corral/protocol/chat";
import { describe, expect, test } from "vite-plus/test";
import {
  buildChatHandoff,
  composeHandoffPrompt,
  DEFAULT_HANDOFF_BUDGET_CHARS,
  handoffBudgetForWindow,
  redactHandoffText,
  stripHandoffWrapper,
} from "./chat-handoff.ts";

describe("chat-handoff", () => {
  test("skips wrapper when conversation has no prior items and no task prompt", () => {
    const result = buildChatHandoff({
      items: [],
      fromKind: "claude",
      toKind: "opencode",
    });
    expect(result.text).toBeNull();
    expect(result.stats).toEqual({
      includedItems: 0,
      omittedItems: 0,
      truncated: false,
      charCount: 0,
      budgetChars: DEFAULT_HANDOFF_BUDGET_CHARS,
    });
    expect(composeHandoffPrompt(result.text, "Hello there")).toBe("Hello there");
  });

  test("prepends taskPrompt only when not already the first user message", () => {
    const items: ChatItem[] = [
      { kind: "assistant-message", id: "a1", text: "On it.", streaming: false },
    ];
    const withTask = buildChatHandoff({
      items,
      fromKind: "claude",
      toKind: "pi",
      taskPrompt: "Fix the login bug",
    });
    expect(withTask.text).toContain("User: Fix the login bug");
    expect(withTask.text).toContain("Assistant: On it.");
    expect(withTask.stats.includedItems).toBe(2);

    const alreadyPresent = buildChatHandoff({
      items: [{ kind: "user-message", id: "u1", text: "Fix the login bug" }, ...items],
      fromKind: "claude",
      toKind: "pi",
      taskPrompt: "Fix the login bug",
    });
    expect(alreadyPresent.stats.includedItems).toBe(2);
    expect(alreadyPresent.text?.match(/Fix the login bug/g)).toHaveLength(1);
  });

  test("omits reasoning and strips prior handoff wrappers so switch chains never nest", () => {
    const priorWrapped = composeHandoffPrompt(
      "<chat-history-summary>\nOld summary from Claude to OpenCode\n\nUser: First\n</chat-history-summary>",
      "Continue in OpenCode",
    );
    const items: ChatItem[] = [
      { kind: "user-message", id: "u1", text: "First" },
      { kind: "reasoning", id: "r1", text: "Secret chain of thought", streaming: false },
      { kind: "assistant-message", id: "a1", text: "Done first.", streaming: false },
      {
        kind: "provider-switch",
        id: "sw1",
        fromKind: "claude",
        fromModel: { provider: null, id: "sonnet" },
        toKind: "opencode",
        toModel: { provider: "openai", id: "gpt-5" },
        handoff: { includedItems: 2, omittedItems: 0, truncated: false, charCount: 120 },
      },
      { kind: "user-message", id: "u2", text: priorWrapped },
      { kind: "assistant-message", id: "a2", text: "Done second.", streaming: false },
    ];

    const result = buildChatHandoff({
      items,
      fromKind: "opencode",
      toKind: "claude",
    });

    expect(result.text).not.toBeNull();
    expect(result.text).not.toContain("Secret chain of thought");
    expect(result.text).not.toContain("Old summary from Claude to OpenCode");
    expect(result.text?.match(/<chat-history-summary>/g)).toHaveLength(1);
    expect(result.text).toContain("User: Continue in OpenCode");
    expect(result.text).toContain("[Switched provider: claude (sonnet) → opencode (openai/gpt-5)]");
    expect(result.stats.includedItems).toBe(5);
    expect(stripHandoffWrapper(priorWrapped)).toBe("Continue in OpenCode");
  });

  test("redacts token-shaped strings and keeps only safe tool summaries with workspace-relative paths", () => {
    const secretText = [
      "Anthropic sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234",
      "GitHub ghp_1234567890abcdef1234567890abcdef1234",
      "AWS AKIAIOSFODNN7EXAMPLE",
      "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123456",
      "API_KEY=super_secret_value_9999",
    ].join("\n");
    const redacted = redactHandoffText(secretText);
    expect(redacted).not.toContain("sk-ant-");
    expect(redacted).not.toContain("ghp_");
    expect(redacted).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(redacted).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(redacted).not.toContain("super_secret_value_9999");

    const items: ChatItem[] = [
      {
        kind: "tool-call",
        id: "t1",
        name: "read_file",
        arguments: JSON.stringify({ path: "/workspace/src/app.ts" }),
        status: "done",
        output: "export const token = 'ghp_1234567890abcdef1234567890abcdef1234';",
        diff: null,
      },
      {
        kind: "tool-call",
        id: "t2",
        name: "read_binary",
        arguments: JSON.stringify({ path: "/workspace/assets/logo.png" }),
        status: "done",
        output: "\u0000\u0001\u0002binary-data",
        diff: null,
      },
    ];
    const result = buildChatHandoff({
      items,
      fromKind: "pi",
      toKind: "claude",
      workspacePath: "/workspace",
    });
    expect(result.text).toContain("Tool read_file (done) [src/app.ts]");
    expect(result.text).not.toContain("ghp_1234567890");
    expect(result.text).toContain("Tool read_binary (done) [assets/logo.png]");
    expect(result.text).not.toContain("binary-data");
  });

  test("preserves first prompt and newest tail within budget, trimming oldest middle turns first", () => {
    const items: ChatItem[] = [
      { kind: "user-message", id: "u1", text: "ORIGINAL TASK PROMPT" },
      {
        kind: "assistant-message",
        id: "a1",
        text: `Middle 1 ${"x".repeat(200)}`,
        streaming: false,
      },
      { kind: "user-message", id: "u2", text: `Middle 2 ${"y".repeat(200)}` },
      {
        kind: "assistant-message",
        id: "a2",
        text: `Middle 3 ${"z".repeat(200)}`,
        streaming: false,
      },
      { kind: "user-message", id: "u3", text: "NEWEST USER TURN" },
      { kind: "assistant-message", id: "a3", text: "NEWEST ASSISTANT TURN", streaming: false },
    ];

    const result = buildChatHandoff({
      items,
      fromKind: "claude",
      toKind: "pi",
      budgetChars: 360,
    });

    expect(result.text).not.toBeNull();
    expect(result.text!.length).toBeLessThanOrEqual(360);
    expect(result.text).toContain("ORIGINAL TASK PROMPT");
    expect(result.text).toContain("NEWEST ASSISTANT TURN");
    expect(result.text).toContain("[Earlier chat history omitted:");
    expect(result.stats.truncated).toBe(true);
    expect(result.stats.omittedItems).toBeGreaterThan(0);
    expect(result.stats.includedItems + result.stats.omittedItems).toBe(items.length);
  });

  test("truncated handoffs name the omitted items and the read tool; a full handoff has no hint", () => {
    const items: ChatItem[] = [
      { kind: "user-message", id: "u1", text: "TASK" },
      {
        kind: "assistant-message",
        id: "a1",
        text: `Middle one ${"a".repeat(100)}`,
        streaming: false,
      },
      { kind: "user-message", id: "u2", text: `Middle two ${"b".repeat(100)}` },
      {
        kind: "assistant-message",
        id: "a2",
        text: `Middle three ${"c".repeat(100)}`,
        streaming: false,
      },
      { kind: "user-message", id: "u3", text: "NEWEST TURN" },
    ];

    const truncated = buildChatHandoff({
      items,
      fromKind: "claude",
      toKind: "pi",
      budgetChars: 303,
    });
    expect(truncated.stats.truncated).toBe(true);
    expect(truncated.stats.omittedItems).toBe(3);
    expect(truncated.text).toContain("Earlier chat history omitted: 3 items");
    expect(truncated.text).toContain("recent item ids: a1, u2, a2");
    expect(truncated.text).toContain("corral_read_history");
    expect(truncated.text).not.toContain("Middle two");
    expect(truncated.text).toContain("NEWEST TURN");

    const full = buildChatHandoff({ items, fromKind: "claude", toKind: "pi" });
    expect(full.stats.truncated).toBe(false);
    expect(full.text).not.toContain("corral_read_history");
    expect(full.text).not.toContain("[Earlier chat history omitted");
  });

  test("a short rejected tail turn joins the omitted list without duplicating or losing the newest", () => {
    // The oldest tail turn is short but has a long id: including it costs more than listing it, so
    // the final marker grows past the last accepted trial and the shed path must drop that turn,
    // never the newest one.
    const items: ChatItem[] = [
      { kind: "user-message", id: "first-task", text: "TASK" },
      {
        kind: "assistant-message",
        id: "middle-assistant",
        text: `MIDDLE-ONE ${"a".repeat(40)}`,
        streaming: false,
      },
      { kind: "user-message", id: "middle-user", text: `MIDDLE-TWO ${"b".repeat(40)}` },
      { kind: "user-message", id: "very-long-omitted-id", text: `SHORT ${"c".repeat(10)}` },
      {
        kind: "assistant-message",
        id: "old-kept",
        text: `OLD-KEPT ${"d".repeat(40)}`,
        streaming: false,
      },
      { kind: "user-message", id: "newest-turn", text: "NEWEST KEEP" },
    ];

    const result = buildChatHandoff({
      items,
      fromKind: "claude",
      toKind: "pi",
      budgetChars: 292,
    });

    expect(result.text!.length).toBeLessThanOrEqual(292);
    expect(result.text).toContain("NEWEST KEEP");
    expect(result.text).not.toContain("OLD-KEPT");
    expect(result.text).toContain("recent item ids: middle-assistant, middle-user");
    expect(result.text).toContain("very-long-omitted-id, old-kept");
    expect(result.text).not.toContain("newest-turn");
    expect(result.text).not.toContain("first-task");
    expect(result.stats).toMatchObject({ includedItems: 2, omittedItems: 4, truncated: true });
  });

  test("a single oversized item is shortened and names itself for a full read", () => {
    const result = buildChatHandoff({
      items: [{ kind: "assistant-message", id: "huge", text: "x".repeat(2000), streaming: false }],
      fromKind: "pi",
      toKind: "claude",
      budgetChars: 300,
    });
    expect(result.stats.truncated).toBe(true);
    expect(result.text).toContain('itemId="huge"');
    expect(result.text).toContain("corral_read_history");
    expect(result.text!.length).toBeLessThanOrEqual(300);
  });

  test("sizes budget from target model context window with sensible default and bounds", () => {
    expect(handoffBudgetForWindow(null)).toBe(DEFAULT_HANDOFF_BUDGET_CHARS);
    expect(handoffBudgetForWindow(undefined)).toBe(DEFAULT_HANDOFF_BUDGET_CHARS);
    expect(handoffBudgetForWindow(200_000)).toBe(200_000);
    expect(handoffBudgetForWindow(4_000)).toBe(8 * 1024);
    expect(handoffBudgetForWindow(2_000_000)).toBe(256 * 1024);
  });
});

test("an attachment-only user turn names its files instead of disappearing", () => {
  const result = buildChatHandoff({
    items: [
      {
        kind: "user-message",
        id: "u1",
        text: "",
        attachments: [
          { id: "att-1", mimeType: "image/png", filename: "shot.png", byteSize: 12 },
          { id: "att-2", mimeType: "text/plain", filename: "notes.txt", byteSize: 5 },
        ],
      },
    ],
    fromKind: "claude",
    toKind: "pi",
  });
  expect(result.text).toContain("User: [Attachments: shot.png, notes.txt]");
  expect(result.stats.includedItems).toBe(1);
});
