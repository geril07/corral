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

  test("sizes budget from target model context window with sensible default and bounds", () => {
    expect(handoffBudgetForWindow(null)).toBe(DEFAULT_HANDOFF_BUDGET_CHARS);
    expect(handoffBudgetForWindow(undefined)).toBe(DEFAULT_HANDOFF_BUDGET_CHARS);
    expect(handoffBudgetForWindow(200_000)).toBe(200_000);
    expect(handoffBudgetForWindow(4_000)).toBe(8 * 1024);
    expect(handoffBudgetForWindow(2_000_000)).toBe(256 * 1024);
  });
});
