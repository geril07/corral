import {
  MAX_REVIEW_COMMENT_CONTEXT,
  MAX_REVIEW_COMMENT_EXCERPT,
  ReviewCommentRecord,
} from "@corral/protocol/composer-context";
import { describe, expect, test } from "vite-plus/test";
import {
  extractDiffExcerpt,
  reconcileDiffCommentsForFile,
  reconcileDiffCommentsForSnapshot,
} from "./diff-comment-reconcile.ts";

const DIFF = [
  "diff --git a/src/app.ts b/src/app.ts",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -1,5 +1,5 @@",
  " const a = 1;",
  " const b = 2;",
  "-const c = 3;",
  "+const c = 30;",
  " const d = 4;",
  " const e = 5;",
].join("\n");

function makeDiffRecord(overrides: Partial<ReviewCommentRecord> = {}): ReviewCommentRecord {
  return {
    id: "rc_1",
    path: "src/app.ts",
    source: "diff",
    scope: "selection",
    section: "Uncommitted",
    comment: "Check this",
    excerpt: extractDiffExcerpt(DIFF, 3, 3, "new").excerpt,
    fenceLanguage: "diff",
    startLine: 3,
    endLine: 3,
    diffSide: "new",
    ...overrides,
  };
}

describe("extractDiffExcerpt", () => {
  test("extracts old-side deletion lines with hunk header and surrounding context", () => {
    const slice = extractDiffExcerpt(DIFF, 3, 3, "old");
    expect(slice).toEqual({
      excerpt: [
        "@@ -1,5 +1,5 @@",
        " const a = 1;",
        " const b = 2;",
        "-const c = 3;",
        "+const c = 30;",
        " const d = 4;",
        " const e = 5;",
      ].join("\n"),
      contextBefore: "const a = 1;\nconst b = 2;",
      contextAfter: "const d = 4;\nconst e = 5;",
    });
  });

  test("extracts new-side additions and multi-line ranges", () => {
    const single = extractDiffExcerpt(DIFF, 3, 3, "new");
    expect(single.excerpt).toContain("@@ -1,5 +1,5 @@");
    expect(single.excerpt).toContain("+const c = 30;");
    expect(single.contextBefore).toBe("const a = 1;\nconst b = 2;");
    expect(single.contextAfter).toBe("const d = 4;\nconst e = 5;");

    const range = extractDiffExcerpt(DIFF, 3, 4, "new");
    expect(range.excerpt).toContain("+const c = 30;");
    expect(range.excerpt).toContain(" const d = 4;");
    expect(range.contextBefore).toBe("const a = 1;\nconst b = 2;");
    expect(range.contextAfter).toBe("const e = 5;");
  });

  test("returns an empty excerpt when no line on that side matches", () => {
    expect(extractDiffExcerpt(DIFF, 99, 99, "new")).toEqual({ excerpt: "" });
  });

  test("marks ambiguous ties outdated and takes multi-hunk contextAfter with a capped joined excerpt", () => {
    const tied = [
      "diff --git a/src/tie.ts b/src/tie.ts",
      "--- a/src/tie.ts",
      "+++ b/src/tie.ts",
      "@@ -10,1 +10,1 @@",
      "-old line",
      "+new line",
      "@@ -20,1 +20,1 @@",
      "-old line",
      "+new line",
    ].join("\n");
    const record = makeDiffRecord({
      path: "src/tie.ts",
      excerpt: "new line",
      startLine: 15,
      endLine: 15,
      diffSide: "new",
    });
    const tie = reconcileDiffCommentsForFile([record], "src/tie.ts", "Uncommitted", tied);
    expect(tie.changed).toBe(true);
    expect(tie.records[0]).toMatchObject({
      startLine: 15,
      endLine: 15,
      excerpt: "new line",
      outdated: true,
    });

    const multiHunk = [
      "diff --git a/src/multi.ts b/src/multi.ts",
      "--- a/src/multi.ts",
      "+++ b/src/multi.ts",
      "@@ -1,4 +1,5 @@",
      "+add one",
      " ctx a",
      " ctx b",
      " ctx c",
      " ctx d",
      "@@ -20,4 +20,4 @@",
      "-del two",
      "+add two",
      " ctx e",
      " ctx f",
      " ctx g",
    ].join("\n");

    const multi = extractDiffExcerpt(multiHunk, 2, 21, "new");
    expect(multi.contextBefore).toBe("add one");
    expect(multi.contextAfter).toBe("ctx f\nctx g");
    expect(multi.excerpt).toContain("@@ -1,4 +1,5 @@");
    expect(multi.excerpt).toContain("@@ -20,4 +20,4 @@");
    expect(multi.excerpt).toContain("+add two");

    const hugeA = "a".repeat(40_000);
    const hugeB = "b".repeat(40_000);
    const hugeDiff = [
      "diff --git a/src/huge.ts b/src/huge.ts",
      "--- a/src/huge.ts",
      "+++ b/src/huge.ts",
      "@@ -1,1 +1,1 @@",
      "-old a",
      `+${hugeA}`,
      "@@ -10,1 +10,1 @@",
      "-old b",
      `+${hugeB}`,
    ].join("\n");
    const capped = extractDiffExcerpt(hugeDiff, 1, 10, "new");
    expect(capped.excerpt.length).toBeLessThanOrEqual(MAX_REVIEW_COMMENT_EXCERPT);
    expect(capped.excerpt.startsWith("@@ -1,1 +1,1 @@")).toBe(true);
  });

  test("truncates oversized excerpt and context within protocol bounds", () => {
    const hugeBefore = `before_${"a".repeat(MAX_REVIEW_COMMENT_CONTEXT + 200)}`;
    const hugeTarget = `target_${"b".repeat(MAX_REVIEW_COMMENT_EXCERPT + 200)}`;
    const hugeAfter = `after_${"c".repeat(MAX_REVIEW_COMMENT_CONTEXT + 200)}`;
    const diff = [
      "@@ -1,3 +1,4 @@",
      ` ${hugeBefore}`,
      " keep",
      `+${hugeTarget}`,
      ` ${hugeAfter}`,
      " tail",
    ].join("\n");

    const slice = extractDiffExcerpt(diff, 3, 3, "new");
    expect(slice.excerpt.length).toBeLessThanOrEqual(MAX_REVIEW_COMMENT_EXCERPT);
    expect(slice.excerpt.startsWith("@@ -1,3 +1,4 @@")).toBe(true);
    expect(slice.excerpt).toContain("target_");
    expect((slice.contextBefore ?? "").length).toBeLessThanOrEqual(MAX_REVIEW_COMMENT_CONTEXT);
    expect((slice.contextAfter ?? "").length).toBeLessThanOrEqual(MAX_REVIEW_COMMENT_CONTEXT);

    const record = makeDiffRecord({
      excerpt: slice.excerpt,
      contextBefore: slice.contextBefore,
      contextAfter: slice.contextAfter,
    });
    expect(ReviewCommentRecord.safeParse(record).success).toBe(true);
  });
});

describe("reconcileDiffCommentsForFile", () => {
  test("keeps exact matches unchanged", () => {
    const selection = extractDiffExcerpt(DIFF, 3, 3, "new");
    const record = makeDiffRecord({
      excerpt: selection.excerpt,
      contextBefore: selection.contextBefore,
      contextAfter: selection.contextAfter,
    });
    const result = reconcileDiffCommentsForFile([record], "src/app.ts", "Uncommitted", DIFF);
    expect(result.changed).toBe(false);
    expect(result.records).toEqual([record]);
    expect(result.updates).toEqual([]);
  });

  test("relocates a shifted hunk and refreshes its hunk header and context", () => {
    const record = makeDiffRecord({
      ...extractDiffExcerpt(DIFF, 3, 3, "new"),
      startLine: 3,
      endLine: 3,
    });
    const shifted = [
      "diff --git a/src/app.ts b/src/app.ts",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -11,5 +11,5 @@",
      " const a = 1;",
      " const b = 2;",
      "-const c = 3;",
      "+const c = 30;",
      " const d = 4;",
      " const e = 5;",
    ].join("\n");
    const result = reconcileDiffCommentsForFile([record], "src/app.ts", "Uncommitted", shifted);
    expect(result.changed).toBe(true);
    expect(result.updates).toHaveLength(1);
    expect(result.records[0]).toMatchObject({
      id: "rc_1",
      startLine: 13,
      endLine: 13,
      fenceLanguage: "diff",
      contextBefore: "const a = 1;\nconst b = 2;",
      contextAfter: "const d = 4;\nconst e = 5;",
    });
    expect(result.records[0]?.outdated).toBeUndefined();
    expect(result.records[0]?.excerpt).toContain("@@ -11,5 +11,5 @@");
    expect(result.records[0]?.excerpt).toContain("+const c = 30;");

    // Re-reconciling the refreshed record against the same diff is a no-op.
    const second = reconcileDiffCommentsForFile(
      result.records,
      "src/app.ts",
      "Uncommitted",
      shifted,
    );
    expect(second.changed).toBe(false);
    expect(second.records[0]).toBe(result.records[0]);
  });

  test("ignores no-newline markers inside hunks during extraction and reconciliation", () => {
    const noNewline = [
      "diff --git a/src/noeol.ts b/src/noeol.ts",
      "--- a/src/noeol.ts",
      "+++ b/src/noeol.ts",
      "@@ -1,2 +1,2 @@",
      " const a = 1;",
      "-const b = 2;",
      "\\ No newline at end of file",
      "+const b = 20;",
      "\\ No newline at end of file",
    ].join("\n");

    const oldSlice = extractDiffExcerpt(noNewline, 2, 2, "old");
    expect(oldSlice.excerpt).toContain("@@ -1,2 +1,2 @@");
    expect(oldSlice.excerpt).toContain("-const b = 2;");
    expect(oldSlice.contextBefore).toBe("const a = 1;");
    expect(oldSlice.contextAfter).toBeUndefined();

    const newSlice = extractDiffExcerpt(noNewline, 2, 2, "new");
    expect(newSlice.excerpt).toContain("+const b = 20;");
    expect(newSlice.excerpt).not.toContain("No newline");

    const record = makeDiffRecord({
      ...newSlice,
      path: "src/noeol.ts",
      startLine: 2,
      endLine: 2,
      diffSide: "new",
    });
    const unchanged = reconcileDiffCommentsForFile(
      [record],
      "src/noeol.ts",
      "Uncommitted",
      noNewline,
    );
    expect(unchanged.changed).toBe(false);
    expect(unchanged.records[0]?.outdated).toBeUndefined();

    const shifted = noNewline.replace("@@ -1,2 +1,2 @@", "@@ -11,2 +11,2 @@");
    const relocated = reconcileDiffCommentsForFile(
      [record],
      "src/noeol.ts",
      "Uncommitted",
      shifted,
    );
    expect(relocated.changed).toBe(true);
    expect(relocated.records[0]).toMatchObject({ startLine: 12, endLine: 12 });
    expect(relocated.records[0]?.outdated).toBeUndefined();
    expect(relocated.records[0]?.excerpt).toContain("@@ -11,2 +11,2 @@");
    expect(relocated.records[0]?.excerpt).toContain("+const b = 20;");
  });

  test("uses contextBefore/contextAfter to disambiguate duplicate matches", () => {
    const record = makeDiffRecord({
      excerpt: [
        "@@ -3,3 +3,3 @@",
        " function second() {",
        "-return old;",
        "+return true;",
        " }",
      ].join("\n"),
      startLine: 4,
      endLine: 4,
      contextBefore: "function second() {",
      contextAfter: "}",
    });
    const updated = [
      "diff --git a/src/app.ts b/src/app.ts",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -1,3 +1,3 @@",
      " function first() {",
      "-return old;",
      "+return true;",
      " }",
      "@@ -20,3 +20,3 @@",
      " function second() {",
      "-return old;",
      "+return true;",
      " }",
    ].join("\n");
    const result = reconcileDiffCommentsForFile([record], "src/app.ts", "Uncommitted", updated);
    expect(result.changed).toBe(true);
    expect(result.records[0]).toMatchObject({ startLine: 21, endLine: 21 });
    expect(result.records[0]?.outdated).toBeUndefined();
  });

  test("marks rewritten or deleted anchors outdated without dropping them", () => {
    const record = makeDiffRecord({
      ...extractDiffExcerpt(DIFF, 3, 3, "new"),
      startLine: 3,
      endLine: 3,
    });
    const rewritten = DIFF.replace("+const c = 30;", "+const c = 999;");
    const result = reconcileDiffCommentsForFile([record], "src/app.ts", "Uncommitted", rewritten);
    expect(result.changed).toBe(true);
    expect(result.records).toHaveLength(1);
    expect(result.records[0]).toMatchObject({
      id: "rc_1",
      startLine: 3,
      endLine: 3,
      outdated: true,
    });
    expect(result.records[0]?.excerpt).toBe(record.excerpt);
    expect(result.updates).toHaveLength(1);
  });

  test("clears outdated when the diff reverts to match again", () => {
    const record = makeDiffRecord({
      ...extractDiffExcerpt(DIFF, 3, 3, "new"),
      startLine: 3,
      endLine: 3,
      outdated: true,
    });
    const result = reconcileDiffCommentsForFile([record], "src/app.ts", "Uncommitted", DIFF);
    expect(result.changed).toBe(true);
    expect(result.updates).toHaveLength(1);
    expect(result.records[0]?.outdated).toBeUndefined();
    expect("outdated" in (result.records[0] ?? {})).toBe(false);
  });

  test("truncated diffs preserve unmatched records while still relocating matches", () => {
    const unmatched = makeDiffRecord({
      id: "rc_tail",
      excerpt: ["@@ -500,3 +500,3 @@", "-missing", "+missing new"].join("\n"),
      startLine: 500,
      endLine: 500,
    });
    const shiftedRecord = makeDiffRecord({
      id: "rc_shift",
      ...extractDiffExcerpt(DIFF, 3, 3, "new"),
      startLine: 3,
      endLine: 3,
    });
    const shifted = DIFF.replace("@@ -1,5 +1,5 @@", "@@ -11,5 +11,5 @@");
    const result = reconcileDiffCommentsForFile(
      [unmatched, shiftedRecord],
      "src/app.ts",
      "Uncommitted",
      shifted,
      { truncated: true },
    );
    expect(result.changed).toBe(true);
    expect(result.records[0]).toBe(unmatched);
    expect(result.records[0]?.outdated).toBeUndefined();
    expect(result.records[1]).toMatchObject({ id: "rc_shift", startLine: 13, endLine: 13 });
  });

  test("isolates path, comparison section, and source kinds", () => {
    const matching = makeDiffRecord({ id: "rc_match" });
    const otherSection = makeDiffRecord({
      id: "rc_other_section",
      section: "Branch vs main",
    });
    const fileSource = makeDiffRecord({
      id: "rc_file",
      source: "file",
      section: "Uncommitted",
    });
    const markdownSource = makeDiffRecord({
      id: "rc_md",
      source: "markdown-preview",
      section: "Uncommitted",
    });
    const otherPath = makeDiffRecord({ id: "rc_path", path: "src/other.ts" });
    const rewritten = DIFF.replace("+const c = 30;", "+const c = 999;");

    const result = reconcileDiffCommentsForFile(
      [matching, otherSection, fileSource, markdownSource, otherPath],
      "src/app.ts",
      "Uncommitted",
      rewritten,
    );
    expect(result.records.map((record) => record.id)).toEqual(["rc_match"]);
    expect(result.updates.map((record) => record.id)).toEqual(["rc_match"]);
    expect(result.updates[0]?.outdated).toBe(true);
    expect(otherSection.outdated).toBeUndefined();
    expect(fileSource.outdated).toBeUndefined();
    expect(markdownSource.outdated).toBeUndefined();
    expect(otherPath.outdated).toBeUndefined();
  });

  test("reconciles file-level comments by clearing outdated when the diff exists", () => {
    const fileComment = makeDiffRecord({
      scope: "file",
      comment: "Whole file note",
      excerpt: "src/app.ts",
      fenceLanguage: "",
      startLine: undefined,
      endLine: undefined,
      diffSide: undefined,
      outdated: true,
    });
    const cleared = reconcileDiffCommentsForFile([fileComment], "src/app.ts", "Uncommitted", DIFF);
    expect(cleared.changed).toBe(true);
    expect(cleared.records[0]?.outdated).toBeUndefined();
    expect(ReviewCommentRecord.safeParse(cleared.records[0]).success).toBe(true);

    const missing = reconcileDiffCommentsForFile(
      [{ ...fileComment, outdated: undefined }],
      "src/app.ts",
      "Uncommitted",
      "",
    );
    expect(missing.changed).toBe(true);
    expect(missing.records[0]?.outdated).toBe(true);

    const truncatedMissing = reconcileDiffCommentsForFile(
      [{ ...fileComment, outdated: undefined }],
      "src/app.ts",
      "Uncommitted",
      "",
      { truncated: true },
    );
    expect(truncatedMissing.changed).toBe(false);
  });
});

describe("reconcileDiffCommentsForSnapshot", () => {
  test("marks disappeared files outdated without touching other sections or sources", () => {
    const present = makeDiffRecord({ id: "rc_present", path: "src/app.ts" });
    const missing = makeDiffRecord({ id: "rc_missing", path: "src/gone.ts" });
    const alreadyOutdated = makeDiffRecord({
      id: "rc_outdated",
      path: "src/gone.ts",
      outdated: true,
    });
    const otherSection = makeDiffRecord({
      id: "rc_branch",
      path: "src/gone.ts",
      section: "Branch vs main",
    });
    const fileSource = makeDiffRecord({
      id: "rc_file",
      path: "src/gone.ts",
      source: "file",
    });

    const result = reconcileDiffCommentsForSnapshot(
      [present, missing, alreadyOutdated, otherSection, fileSource],
      "Uncommitted",
      new Set(["src/app.ts"]),
    );
    expect(result.changed).toBe(true);
    expect(result.records.map((record) => record.id)).toEqual([
      "rc_present",
      "rc_missing",
      "rc_outdated",
    ]);
    expect(result.updates).toEqual([{ ...missing, outdated: true }]);
    expect(subject(result.records, "rc_missing")).toMatchObject({ outdated: true });
    expect(subject(result.records, "rc_outdated")).toBe(alreadyOutdated);
    expect(subject(result.records, "rc_branch")?.outdated).toBeUndefined();
  });

  test("truncated snapshots leave unseen paths untouched", () => {
    const missing = makeDiffRecord({ id: "rc_missing", path: "src/gone.ts" });
    const result = reconcileDiffCommentsForSnapshot([missing], "Uncommitted", new Set(), {
      truncated: true,
    });
    expect(result.changed).toBe(false);
    expect(result.updates).toEqual([]);
    expect(result.records).toEqual([missing]);
  });
});

function subject(
  records: readonly ReviewCommentRecord[],
  id: string,
): ReviewCommentRecord | undefined {
  return records.find((record) => record.id === id);
}
