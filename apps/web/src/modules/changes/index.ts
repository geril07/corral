export { DiffViewer, type DiffReveal, type DiffViewerProps } from "./diff-viewer.tsx";
export {
  AUTO_COLLAPSE_FILE_LIMIT,
  AUTO_COLLAPSE_LINE_LIMIT,
  PATCH_BATCH_SIZE,
  compareKey,
  createConcurrencyLimiter,
  initialExpandedPaths,
  scopeKeyFor,
  shouldAutoCollapse,
  type ConcurrencyLimiter,
} from "./changes-model.ts";
export {
  extractDiffExcerpt,
  reconcileDiffCommentsForFile,
  reconcileDiffCommentsForSnapshot,
  type DiffExcerptResult,
  type ReconcileDiffCommentsOptions,
  type ReconcileDiffCommentsResult,
} from "./diff-comment-reconcile.ts";
export {
  PATCH_CACHE_MAX_BYTES,
  PATCH_CACHE_MAX_FILES,
  ParsedPatchCache,
  patchTextBytes,
  type ParsedPatchCacheEntry,
} from "./patch-cache.ts";
