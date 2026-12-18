import { describe, expect, test } from "vite-plus/test";
import { detectComposerTrigger, isTriggerAtPromptStart } from "./composer-trigger.ts";

describe("detectComposerTrigger", () => {
  test.each(["\u3000"])("detects triggers after Unicode space %j", (space) => {
    for (const [token, kind, query] of [
      ["@src", "path", "src"],
      ["$review", "skill", "review"],
      ["/model", "slash-command", "model"],
    ] as const) {
      const prefix = `日本語${space}`;
      const text = `${prefix}${token}`;
      expect(detectComposerTrigger(text, text.length)).toEqual({
        kind,
        query,
        rangeStart: prefix.length,
        rangeEnd: text.length,
      });
    }
  });

  test("detects @ paths, including multi-word queries, after the boundary", () => {
    expect(detectComposerTrigger("@src", 4)).toEqual({
      kind: "path",
      query: "src",
      rangeStart: 0,
      rangeEnd: 4,
    });
    expect(detectComposerTrigger("@chat att", 9)).toEqual({
      kind: "path",
      query: "chat att",
      rangeStart: 0,
      rangeEnd: 9,
    });
    expect(detectComposerTrigger("请看，@src", "请看，@src".length)).toEqual({
      kind: "path",
      query: "src",
      rangeStart: "请看，".length,
      rangeEnd: "请看，@src".length,
    });
    expect(detectComposerTrigger("请看，@src/a.ts，@b", "请看，@src/a.ts，@b".length)).toEqual({
      kind: "path",
      query: "b",
      rangeStart: "请看，@src/a.ts，".length,
      rangeEnd: "请看，@src/a.ts，@b".length,
    });
    expect(detectComposerTrigger("@docs/说明，草稿", "@docs/说明，草稿".length)).toMatchObject({
      kind: "path",
      query: "docs/说明，草稿",
    });
    expect(detectComposerTrigger("Use @src/app.ts", "Use @src/app.ts".length)).toMatchObject({
      kind: "path",
      query: "src/app.ts",
      rangeStart: 4,
    });
  });

  test("rejects mid-word emails and line references for @", () => {
    for (const text of [
      "user@example.com",
      "mail user@example.com then",
      "@app.ts:42",
      "See @app.ts:42.",
      "@table.tsx:266-271",
      "Check @terminal-1:12",
      "@app/_components/table.tsx:266-271???",
    ]) {
      expect(detectComposerTrigger(text, text.length)).toBeNull();
    }
  });

  test("detects slash commands and rejects filesystem paths containing another slash", () => {
    expect(detectComposerTrigger("/model", 6)).toEqual({
      kind: "slash-command",
      query: "model",
      rangeStart: 0,
      rangeEnd: 6,
    });
    expect(detectComposerTrigger("Use /review", 11)).toEqual({
      kind: "slash-command",
      query: "review",
      rangeStart: 4,
      rangeEnd: 11,
    });
    for (const text of ["/src/a.ts", "Run /tmp/build.sh"]) {
      expect(detectComposerTrigger(text, text.length)).toBeNull();
    }
  });

  test("detects skill mentions and rejects currency amounts", () => {
    expect(detectComposerTrigger("Use $review", 11)).toEqual({
      kind: "skill",
      query: "review",
      rangeStart: 4,
      rangeEnd: 11,
    });
    expect(detectComposerTrigger("请用，$review", "请用，$review".length)).toEqual({
      kind: "skill",
      query: "review",
      rangeStart: "请用，".length,
      rangeEnd: "请用，$review".length,
    });
    expect(detectComposerTrigger("$", 1)).toMatchObject({ kind: "skill", query: "" });
    for (const text of [
      "$5",
      "$10k",
      "$1,000+",
      "$20/month",
      "($5)",
      "budget $9.99",
      "*about $20/month*",
      "**Total: $5**",
      "~~was $10~~",
      'it costs "around $5k"',
      "budget $5k…",
      "es kostet „rund €50“",
      "a £1.2bn",
      "about $40mn",
      "worth $3tn.",
      "only $5+tax",
      "£20+VAT/month",
    ]) {
      expect(detectComposerTrigger(text, text.length)).toBeNull();
    }
  });

  test("isTriggerAtPromptStart accepts leading whitespace only", () => {
    expect(isTriggerAtPromptStart("@src", 0)).toBe(true);
    expect(isTriggerAtPromptStart("  /model", 2)).toBe(true);
    expect(isTriggerAtPromptStart("\n\t$review", 2)).toBe(true);
    expect(isTriggerAtPromptStart("Use @src", 4)).toBe(false);
    expect(isTriggerAtPromptStart("Use @src", { rangeStart: 4 })).toBe(false);
  });
});
