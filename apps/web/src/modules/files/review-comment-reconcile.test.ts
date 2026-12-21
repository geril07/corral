import {
  MAX_REVIEW_COMMENT_CONTEXT,
  MAX_REVIEW_COMMENT_EXCERPT,
  MAX_REVIEW_COMMENT_TEXT,
  ReviewCommentRecord,
} from "@corral/protocol/composer-context";
import { describe, expect, test } from "vite-plus/test";
import {
  extractLineSlice,
  fenceLanguageForPath,
  reconcileReviewCommentsForFile,
  truncateReviewCommentContext,
  truncateReviewCommentExcerpt,
  truncateReviewCommentText,
} from "./review-comment-reconcile.ts";

function makeRecord(overrides: Partial<ReviewCommentRecord> = {}): ReviewCommentRecord {
  return {
    id: "rc_1",
    path: "src/app.ts",
    source: "file",
    scope: "selection",
    section: "File excerpt",
    comment: "Check this",
    excerpt: "const b = 2;",
    fenceLanguage: "ts",
    startLine: 2,
    endLine: 2,
    ...overrides,
  };
}

describe("fenceLanguageForPath", () => {
  test("maps common extensions and special basenames", () => {
    expect(fenceLanguageForPath("apps/web/src/index.ts")).toBe("ts");
    expect(fenceLanguageForPath("apps/web/src/App.tsx")).toBe("tsx");
    expect(fenceLanguageForPath("docs/README.MD")).toBe("md");
    expect(fenceLanguageForPath("Dockerfile")).toBe("dockerfile");
    expect(fenceLanguageForPath("Makefile")).toBe("makefile");
    expect(fenceLanguageForPath("noext")).toBe("");
    expect(fenceLanguageForPath("archive.unknownext")).toBe("");
  });
});

describe("extractLineSlice", () => {
  test("extracts exact lines and surrounding context with CRLF normalization", () => {
    const text = "line1\r\nline2\r\nline3\r\nline4\r\nline5\r\nline6\r\n";
    const slice = extractLineSlice(text, 3, 4, 2);
    expect(slice).toEqual({
      startLine: 3,
      endLine: 4,
      excerpt: "line3\nline4",
      contextBefore: "line1\nline2",
      contextAfter: "line5\nline6",
    });
  });

  test("omits empty context at file boundaries", () => {
    const slice = extractLineSlice("only\n", 1, 1, 3);
    expect(slice).toEqual({
      startLine: 1,
      endLine: 1,
      excerpt: "only",
    });
  });

  test("truncates oversized excerpt, surrounding context, and comment to pass ReviewCommentRecord schema", () => {
    const hugeBefore = `before_${"a".repeat(MAX_REVIEW_COMMENT_CONTEXT + 500)}`;
    const hugeTarget = `target_${"b".repeat(MAX_REVIEW_COMMENT_EXCERPT + 500)}`;
    const hugeAfter = `after_${"c".repeat(MAX_REVIEW_COMMENT_CONTEXT + 500)}`;
    const slice = extractLineSlice(`${hugeBefore}\n${hugeTarget}\n${hugeAfter}\n`, 2, 2, 1);

    expect(slice.excerpt.length).toBe(MAX_REVIEW_COMMENT_EXCERPT);
    expect(slice.contextBefore?.length).toBe(MAX_REVIEW_COMMENT_CONTEXT);
    expect(slice.contextAfter?.length).toBe(MAX_REVIEW_COMMENT_CONTEXT);

    const record = makeRecord({
      comment: truncateReviewCommentText("x".repeat(MAX_REVIEW_COMMENT_TEXT + 500)),
      excerpt: truncateReviewCommentExcerpt(slice.excerpt),
      contextBefore: truncateReviewCommentContext(hugeBefore, "end"),
      contextAfter: truncateReviewCommentContext(hugeAfter, "start"),
    });
    expect(record.comment.length).toBe(MAX_REVIEW_COMMENT_TEXT);
    expect(ReviewCommentRecord.safeParse(record).success).toBe(true);
  });
});

describe("reconcileReviewCommentsForFile", () => {
  test("keeps exact matches unchanged (normalizing CRLF)", () => {
    const record = makeRecord({
      excerpt: "const b = 2;\nconst c = 3;",
      startLine: 2,
      endLine: 3,
    });
    const result = reconcileReviewCommentsForFile(
      [record],
      "src/app.ts",
      "const a = 1;\r\nconst b = 2;\r\nconst c = 3;\r\n",
    );
    expect(result.changed).toBe(false);
    expect(result.updates).toEqual([]);
    expect(result.records).toEqual([record]);
  });

  test("relocates a uniquely shifted multi-line excerpt", () => {
    const record = makeRecord({
      excerpt: "const b = 2;\nconst c = 3;",
      startLine: 2,
      endLine: 3,
    });
    const shifted = [
      "// header 1",
      "// header 2",
      "const a = 1;",
      "const b = 2;",
      "const c = 3;",
      "const d = 4;",
    ].join("\n");
    const result = reconcileReviewCommentsForFile([record], "src/app.ts", shifted);
    expect(result.changed).toBe(true);
    expect(result.updates).toHaveLength(1);
    expect(result.records[0]).toMatchObject({
      id: "rc_1",
      startLine: 4,
      endLine: 5,
    });
    expect(result.records[0]?.outdated).toBeUndefined();
  });

  test("disambiguates multiple identical matches using contextBefore and contextAfter", () => {
    const record = makeRecord({
      excerpt: "return true;",
      startLine: 4,
      endLine: 4,
      contextBefore: "function second() {",
      contextAfter: "}",
    });
    const text = [
      "function first() {",
      "return true;",
      "}",
      "// inserted line",
      "// inserted line",
      "// inserted line",
      "function second() {",
      "return true;",
      "}",
    ].join("\n");
    const result = reconcileReviewCommentsForFile([record], "src/app.ts", text);
    expect(result.changed).toBe(true);
    expect(result.records[0]).toMatchObject({ startLine: 8, endLine: 8 });
    expect(result.records[0]?.outdated).toBeUndefined();
  });

  test("marks rewritten or deleted lines as outdated without dropping the record", () => {
    const record = makeRecord({
      excerpt: "const b = 2;",
      startLine: 2,
      endLine: 2,
    });
    const result = reconcileReviewCommentsForFile(
      [record],
      "src/app.ts",
      "const a = 1;\nconst b = 999;\n",
    );
    expect(result.changed).toBe(true);
    expect(result.records[0]).toMatchObject({
      id: "rc_1",
      startLine: 2,
      endLine: 2,
      outdated: true,
    });
  });

  test("marks completely ambiguous duplicate matches as outdated", () => {
    const record = makeRecord({
      excerpt: "noop();",
      startLine: 3,
      endLine: 3,
    });
    // Equidistant from line 3 (line 1 and line 5, distance 2 each) with no context.
    const text = ["noop();", "x();", "y();", "z();", "noop();"].join("\n");
    const result = reconcileReviewCommentsForFile([record], "src/app.ts", text);
    expect(result.changed).toBe(true);
    expect(result.records[0]?.outdated).toBe(true);
  });

  test("clears outdated when a previously outdated file reverts to match", () => {
    const record = makeRecord({
      excerpt: "const b = 2;",
      startLine: 2,
      endLine: 2,
      outdated: true,
    });
    const result = reconcileReviewCommentsForFile(
      [record],
      "src/app.ts",
      "const a = 1;\nconst b = 2;\n",
    );
    expect(result.changed).toBe(true);
    expect(result.records[0]?.outdated).toBeUndefined();
  });

  test("relocates and detects drift for markdown-preview comments", () => {
    const record = makeRecord({
      path: "docs/guide.md",
      source: "markdown-preview",
      section: "Markdown preview",
      fenceLanguage: "",
      excerpt: "Chat file references resolve in launch directory",
      startLine: 3,
      endLine: 3,
      contextBefore: "# Guide\n",
      contextAfter: "\nMore details",
    });

    const original =
      "# Guide\n\n**Chat file references** resolve in `launch directory`.\n\nMore details\n";
    expect(reconcileReviewCommentsForFile([record], "docs/guide.md", original).changed).toBe(false);

    const shifted =
      "Intro paragraph\n\n# Guide\n\n**Chat file references** resolve in `launch directory`.\n\nMore details\n";
    const relocated = reconcileReviewCommentsForFile([record], "docs/guide.md", shifted);
    expect(relocated.changed).toBe(true);
    expect(relocated.records[0]).toMatchObject({ startLine: 5, endLine: 5 });
    expect(relocated.records[0]?.outdated).toBeUndefined();

    const rewritten = "# Guide\n\nSomething completely different.\n\nMore details\n";
    const drifted = reconcileReviewCommentsForFile([record], "docs/guide.md", rewritten);
    expect(drifted.changed).toBe(true);
    expect(drifted.records[0]?.outdated).toBe(true);
  });

  test("ignores diff records and records belonging to other paths", () => {
    const otherFile = makeRecord({ id: "rc_other", path: "src/other.ts" });
    const diffRecord = makeRecord({ id: "rc_diff", path: "src/app.ts", source: "diff" });
    const result = reconcileReviewCommentsForFile([otherFile, diffRecord], "src/app.ts", "changed");
    expect(result.changed).toBe(false);
    expect(result.records).toEqual([diffRecord]);
  });

  test("preserves unmatched records beyond a truncated prefix while relocating matches in the prefix", () => {
    const inPrefix = makeRecord({
      id: "rc_prefix",
      excerpt: "const target = 2;",
      startLine: 2,
      endLine: 2,
    });
    const beyondPrefix = makeRecord({
      id: "rc_tail",
      excerpt: "const tailOnly = 999;",
      startLine: 5000,
      endLine: 5000,
    });
    const truncatedPrefix = ["// inserted header", "const a = 1;", "const target = 2;"].join("\n");

    const result = reconcileReviewCommentsForFile(
      [inPrefix, beyondPrefix],
      "src/app.ts",
      truncatedPrefix,
      { truncated: true },
    );

    expect(result.changed).toBe(true);
    expect(result.updates).toHaveLength(1);
    expect(result.records[0]).toMatchObject({ id: "rc_prefix", startLine: 3, endLine: 3 });
    expect(result.records[0]?.outdated).toBeUndefined();
    expect(result.records[1]).toBe(beyondPrefix);
    expect(result.records[1]?.outdated).toBeUndefined();
  });

  test("matches non-ASCII markdown-preview text with inline formatting without marking outdated", () => {
    const record = makeRecord({
      path: "docs/ru.md",
      source: "markdown-preview",
      section: "Markdown preview",
      fenceLanguage: "",
      excerpt: "Проверка пути с символами и кодом!",
      startLine: 2,
      endLine: 2,
    });
    const text = "# Заголовок\n**Проверка** _пути_ с `символами` и `кодом`!\n";

    const result = reconcileReviewCommentsForFile([record], "docs/ru.md", text);
    expect(result.changed).toBe(false);
    expect(result.records[0]?.outdated).toBeUndefined();
  });
});
