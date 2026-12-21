import { parsePatchFiles, type FileDiffMetadata } from "@pierre/diffs";

export type DiffPatchParseResult =
  | { readonly kind: "diff"; readonly fileDiff: FileDiffMetadata }
  | { readonly kind: "raw" };

/**
 * `parsePatchFiles` in `@pierre/diffs@1.6.2` takes positional arguments. A single file's patch is
 * parsed as a partial diff (`isPartial`), so its first hunk's leading gap is compacted off before
 * rendering.
 */
export function parseDiffPatch(text: string, cacheKeyPrefix: string): DiffPatchParseResult {
  const patches = parsePatchFiles(text, cacheKeyPrefix, false);
  const fileDiff = patches[0]?.files[0];
  if (fileDiff === undefined || fileDiff.name === "" || fileDiff.hunks.length === 0) {
    return { kind: "raw" };
  }
  return { kind: "diff", fileDiff: compactPartialHunkOffsets(fileDiff) };
}

/**
 * `@pierre/diffs@1.6.2` has no exported `compactPartialHunkOffsets`. The parser records the real
 * starting line of the first hunk as its `collapsedBefore`, which renders an empty leading
 * unchanged-context separator for a single-file patch whose base lines are elsewhere in the file.
 * Remove that leading offset from the render offsets while keeping the real line numbers.
 */
export function compactPartialHunkOffsets(fileDiff: FileDiffMetadata): FileDiffMetadata {
  if (!fileDiff.isPartial) return fileDiff;
  const first = fileDiff.hunks[0];
  if (first === undefined || first.collapsedBefore <= 0) return fileDiff;
  const shift = first.collapsedBefore;
  first.collapsedBefore = 0;
  for (const hunk of fileDiff.hunks) {
    hunk.unifiedLineStart = Math.max(0, hunk.unifiedLineStart - shift);
    hunk.splitLineStart = Math.max(0, hunk.splitLineStart - shift);
  }
  fileDiff.unifiedLineCount = Math.max(0, fileDiff.unifiedLineCount - shift);
  fileDiff.splitLineCount = Math.max(0, fileDiff.splitLineCount - shift);
  return fileDiff;
}

/** The empty collapsed placeholder rendered for a file whose patch is not loaded yet. */
export function placeholderFileDiff(name: string, cacheKey: string): FileDiffMetadata {
  return {
    name,
    type: "change",
    hunks: [],
    splitLineCount: 0,
    unifiedLineCount: 0,
    isPartial: true,
    additionLines: [],
    deletionLines: [],
    additionCharacterCount: 0,
    deletionCharacterCount: 0,
    cacheKey,
  };
}
