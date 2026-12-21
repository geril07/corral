import { expect, test, vi } from "vite-plus/test";
import { parseDiffPatch, placeholderFileDiff } from "./diff-patch.ts";

const PATCH = [
  "diff --git a/src/app.ts b/src/app.ts",
  "index 1111111..2222222 100644",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -120,3 +120,4 @@",
  " line-119",
  "-line-120",
  "+line-120-new",
  "+line-121-new",
  " line-121",
  "",
].join("\n");

test("parses a single-file patch as partial with clean zero-based render offsets", () => {
  const parsed = parseDiffPatch(PATCH, "test-prefix");
  expect(parsed.kind).toBe("diff");
  if (parsed.kind !== "diff") return;
  const { fileDiff } = parsed;
  expect(fileDiff.name).toBe("src/app.ts");
  expect(fileDiff.isPartial).toBe(true);
  const first = fileDiff.hunks[0];
  expect(first?.additionStart).toBe(120);
  expect(first?.deletionStart).toBe(120);
  expect(first?.collapsedBefore).toBe(0);
  expect(first?.unifiedLineStart).toBe(0);
  expect(first?.splitLineStart).toBe(0);
  expect(fileDiff.unifiedLineCount).toBe(first?.unifiedLineCount);
});

test("unparseable text falls back to raw without throwing", () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    expect(parseDiffPatch("not a patch at all\njust text\n", "bad")).toEqual({ kind: "raw" });
  } finally {
    error.mockRestore();
  }
});

test("the collapsed placeholder is an empty partial diff", () => {
  const placeholder = placeholderFileDiff("src/app.ts", "placeholder");
  expect(placeholder).toMatchObject({
    name: "src/app.ts",
    type: "change",
    hunks: [],
    isPartial: true,
    cacheKey: "placeholder",
  });
});
