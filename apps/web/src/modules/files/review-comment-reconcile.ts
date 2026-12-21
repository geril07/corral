import {
  MAX_REVIEW_COMMENT_CONTEXT,
  MAX_REVIEW_COMMENT_EXCERPT,
  MAX_REVIEW_COMMENT_TEXT,
  type ReviewCommentRecord,
} from "@corral/protocol/composer-context";

const EXTENSION_LANGUAGES: Readonly<Record<string, string>> = {
  ts: "ts",
  mts: "ts",
  cts: "ts",
  tsx: "tsx",
  js: "js",
  mjs: "js",
  cjs: "js",
  jsx: "jsx",
  json: "json",
  jsonc: "json",
  md: "md",
  mdx: "mdx",
  markdown: "md",
  css: "css",
  scss: "scss",
  less: "less",
  html: "html",
  htm: "html",
  xml: "xml",
  svg: "xml",
  py: "py",
  rs: "rs",
  go: "go",
  sh: "sh",
  bash: "sh",
  zsh: "sh",
  yml: "yaml",
  yaml: "yaml",
  toml: "toml",
  sql: "sql",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  java: "java",
  kt: "kotlin",
  rb: "rb",
  php: "php",
  swift: "swift",
  cs: "csharp",
  lua: "lua",
  zig: "zig",
  graphql: "graphql",
  gql: "graphql",
  vue: "vue",
  svelte: "svelte",
};

const BASENAME_LANGUAGES: Readonly<Record<string, string>> = {
  dockerfile: "dockerfile",
  makefile: "makefile",
  gnumakefile: "makefile",
};

/** Derives a code-fence language hint from a workspace-relative file path. */
export function fenceLanguageForPath(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const basename = normalized.slice(normalized.lastIndexOf("/") + 1);
  const lowerBase = basename.toLowerCase();
  const byName = BASENAME_LANGUAGES[lowerBase];
  if (byName !== undefined) return byName;
  const dot = lowerBase.lastIndexOf(".");
  if (dot <= 0) return "";
  return EXTENSION_LANGUAGES[lowerBase.slice(dot + 1)] ?? "";
}

/** Normalizes line endings to LF. */
function normalizeNewlines(value: string): string {
  return value.replace(/\r\n?/g, "\n");
}

/** Splits file text into 1-based lines without a phantom trailing line after a terminal LF. */
export function splitFileLines(text: string): string[] {
  if (text === "") return [];
  const normalized = normalizeNewlines(text);
  const lines = normalized.split("\n");
  if (normalized.endsWith("\n")) lines.pop();
  return lines;
}

export interface LineSliceResult {
  readonly startLine: number;
  readonly endLine: number;
  readonly excerpt: string;
  readonly contextBefore?: string | undefined;
  readonly contextAfter?: string | undefined;
}

/** Truncates a review comment body to the protocol maximum length. */
export function truncateReviewCommentText(text: string): string {
  return text.length <= MAX_REVIEW_COMMENT_TEXT ? text : text.slice(0, MAX_REVIEW_COMMENT_TEXT);
}

/** Truncates a review comment excerpt to the protocol maximum length. */
export function truncateReviewCommentExcerpt(excerpt: string): string {
  return excerpt.length <= MAX_REVIEW_COMMENT_EXCERPT
    ? excerpt
    : excerpt.slice(0, MAX_REVIEW_COMMENT_EXCERPT);
}

/** Truncates surrounding context text to the protocol maximum length. */
export function truncateReviewCommentContext(
  context: string,
  keep: "start" | "end" = "start",
): string {
  if (context.length <= MAX_REVIEW_COMMENT_CONTEXT) return context;
  return keep === "end"
    ? context.slice(context.length - MAX_REVIEW_COMMENT_CONTEXT)
    : context.slice(0, MAX_REVIEW_COMMENT_CONTEXT);
}

/** Extracts a 1-based inclusive line slice plus ±`contextLines` surrounding lines for drift checks. */
export function extractLineSlice(
  text: string,
  startLine: number,
  endLine: number,
  contextLines = 3,
): LineSliceResult {
  const lines = splitFileLines(text);
  if (lines.length === 0) {
    return {
      startLine: Math.max(1, Math.floor(startLine)),
      endLine: Math.max(1, Math.floor(endLine)),
      excerpt: "",
    };
  }
  const clampedStart = Math.min(Math.max(1, Math.floor(startLine)), lines.length);
  const clampedEnd = Math.min(Math.max(clampedStart, Math.floor(endLine)), lines.length);
  const excerpt = truncateReviewCommentExcerpt(
    lines.slice(clampedStart - 1, clampedEnd).join("\n"),
  );
  const beforeStart = Math.max(0, clampedStart - 1 - contextLines);
  const beforeSlice = lines.slice(beforeStart, clampedStart - 1);
  const afterSlice = lines.slice(clampedEnd, clampedEnd + contextLines);
  return {
    startLine: clampedStart,
    endLine: clampedEnd,
    excerpt,
    ...(beforeSlice.length > 0
      ? { contextBefore: truncateReviewCommentContext(beforeSlice.join("\n"), "end") }
      : {}),
    ...(afterSlice.length > 0
      ? { contextAfter: truncateReviewCommentContext(afterSlice.join("\n"), "start") }
      : {}),
  };
}

/** Extracts only the surrounding context lines around a 1-based line range (used by Markdown Preview). */
export function extractSurroundingContext(
  text: string,
  startLine: number,
  endLine: number,
  contextLines = 3,
): { contextBefore?: string | undefined; contextAfter?: string | undefined } {
  const { contextBefore, contextAfter } = extractLineSlice(text, startLine, endLine, contextLines);
  return {
    ...(contextBefore === undefined ? {} : { contextBefore }),
    ...(contextAfter === undefined ? {} : { contextAfter }),
  };
}

/** Generates a protocol-safe review comment ID matching `/^[a-z0-9_-]{1,128}$/i`. */
export function createReviewCommentId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `rc_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  }
  return `rc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function scoreContextMatch(
  lines: readonly string[],
  candStart: number,
  candEnd: number,
  contextBefore: string | undefined,
  contextAfter: string | undefined,
): number {
  let score = 0;
  if (contextBefore !== undefined && contextBefore.length > 0) {
    const beforeLines = normalizeNewlines(contextBefore).split("\n");
    // Compare outward from the line immediately preceding `candStart`.
    for (let offset = 1; offset <= beforeLines.length; offset += 1) {
      const fileIndex = candStart - 1 - offset;
      const ctxIndex = beforeLines.length - offset;
      if (fileIndex < 0) break;
      if (lines[fileIndex] === beforeLines[ctxIndex]) {
        score += 1;
      }
    }
  }
  if (contextAfter !== undefined && contextAfter.length > 0) {
    const afterLines = normalizeNewlines(contextAfter).split("\n");
    for (let offset = 0; offset < afterLines.length; offset += 1) {
      const fileIndex = candEnd + offset;
      if (fileIndex >= lines.length) break;
      if (lines[fileIndex] === afterLines[offset]) {
        score += 1;
      }
    }
  }
  return score;
}

function clearOutdated(record: ReviewCommentRecord): ReviewCommentRecord {
  if (record.outdated !== true) return record;
  const { outdated: _outdated, ...rest } = record;
  return rest;
}

function markOutdated(record: ReviewCommentRecord): ReviewCommentRecord {
  if (record.outdated === true) return record;
  return { ...record, outdated: true };
}

function relocateRecord(
  record: ReviewCommentRecord,
  startLine: number,
  endLine: number,
): ReviewCommentRecord {
  const base = clearOutdated(record);
  if (base.startLine === startLine && base.endLine === endLine) return base;
  return { ...base, startLine, endLine };
}

interface CandidateMatch {
  readonly startLine: number;
  readonly endLine: number;
  readonly contextScore: number;
  readonly distance: number;
}

function pickBestCandidate(candidates: CandidateMatch[]): CandidateMatch | undefined {
  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) return candidates[0];
  const sorted = candidates.toSorted((a, b) => {
    if (b.contextScore !== a.contextScore) return b.contextScore - a.contextScore;
    return a.distance - b.distance;
  });
  const best = sorted[0]!;
  const second = sorted[1]!;
  if (best.contextScore > second.contextScore) return best;
  if (best.distance < second.distance) return best;
  // Tied on both context score and distance: ambiguous.
  return undefined;
}

function reconcileSourceRecord(
  record: ReviewCommentRecord,
  lines: readonly string[],
  truncated: boolean,
): ReviewCommentRecord {
  if (record.startLine === undefined) return record;
  const origStart = record.startLine;
  const origEnd = record.endLine ?? origStart;
  const normalizedExcerpt = normalizeNewlines(record.excerpt);
  const excerptLines = normalizedExcerpt.split("\n");

  if (origStart >= 1 && origEnd <= lines.length) {
    const currentSlice = lines.slice(origStart - 1, origEnd).join("\n");
    if (currentSlice === normalizedExcerpt) {
      return clearOutdated(record);
    }
  }

  const candidates: CandidateMatch[] = [];
  const lastStart = lines.length - excerptLines.length;
  for (let index = 0; index <= lastStart; index += 1) {
    let matches = true;
    for (let offset = 0; offset < excerptLines.length; offset += 1) {
      if (lines[index + offset] !== excerptLines[offset]) {
        matches = false;
        break;
      }
    }
    if (!matches) continue;
    const candStart = index + 1;
    const candEnd = candStart + excerptLines.length - 1;
    candidates.push({
      startLine: candStart,
      endLine: candEnd,
      contextScore: scoreContextMatch(
        lines,
        candStart,
        candEnd,
        record.contextBefore,
        record.contextAfter,
      ),
      distance: Math.abs(candStart - origStart),
    });
  }

  const best = pickBestCandidate(candidates);
  if (best === undefined) return truncated ? record : markOutdated(record);
  return relocateRecord(record, best.startLine, best.endLine);
}

/** Strips common Markdown syntax so raw source lines can be compared against rendered text. */
function normalizeMarkdownForMatch(raw: string): string {
  return normalizeNewlines(raw)
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+|\d+\.[ \t]+)/gm, "")
    .replace(/[`*_~|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function normalizePlainForMatch(text: string): string {
  return normalizeNewlines(text).replace(/\s+/g, " ").trim().toLowerCase();
}

function matchesMarkdownSpan(rawSpan: string, excerpt: string): boolean {
  const normExcerpt = normalizePlainForMatch(excerpt);
  if (normExcerpt.length === 0) return true;
  const normRaw = normalizeMarkdownForMatch(rawSpan);
  if (normRaw.includes(normExcerpt)) return true;

  // Fallback: check ordered token containment (handles minor inline punctuation/escape differences).
  const tokens = normExcerpt.split(/[^\p{L}\p{N}]+/u).filter((token) => token.length >= 2);
  if (tokens.length === 0) return false;
  let cursor = 0;
  let matched = 0;
  for (const token of tokens) {
    const found = normRaw.indexOf(token, cursor);
    if (found !== -1) {
      matched += 1;
      cursor = found + token.length;
    }
  }
  return matched / tokens.length >= 0.8;
}

function reconcileMarkdownPreviewRecord(
  record: ReviewCommentRecord,
  lines: readonly string[],
  truncated: boolean,
): ReviewCommentRecord {
  if (record.startLine === undefined) return record;
  const origStart = record.startLine;
  const origEnd = record.endLine ?? origStart;
  const spanLen = Math.max(1, origEnd - origStart + 1);

  if (origStart >= 1 && origEnd <= lines.length) {
    const currentRaw = lines.slice(origStart - 1, origEnd).join("\n");
    if (matchesMarkdownSpan(currentRaw, record.excerpt)) {
      return clearOutdated(record);
    }
  }

  const candidates: CandidateMatch[] = [];
  const lastStart = lines.length - spanLen;
  for (let index = 0; index <= lastStart; index += 1) {
    const rawSpan = lines.slice(index, index + spanLen).join("\n");
    if (!matchesMarkdownSpan(rawSpan, record.excerpt)) continue;
    const candStart = index + 1;
    const candEnd = candStart + spanLen - 1;
    candidates.push({
      startLine: candStart,
      endLine: candEnd,
      contextScore: scoreContextMatch(
        lines,
        candStart,
        candEnd,
        record.contextBefore,
        record.contextAfter,
      ),
      distance: Math.abs(candStart - origStart),
    });
  }

  const best = pickBestCandidate(candidates);
  if (best === undefined) return truncated ? record : markOutdated(record);
  return relocateRecord(record, best.startLine, best.endLine);
}

export interface ReconcileFileReviewCommentsOptions {
  readonly truncated?: boolean | undefined;
}

export interface ReconcileFileReviewCommentsResult {
  readonly records: ReviewCommentRecord[];
  readonly updates: ReviewCommentRecord[];
  readonly changed: boolean;
}

/**
 * Reconciles pending review comments for `path` against refreshed file text.
 * Relocates cleanly shifted anchors, marks rewritten/deleted or ambiguous anchors `outdated: true`
 * (never dropping them), and clears `outdated` if the file reverts to match again.
 * When `options.truncated` is true, unmatched comments stay unchanged because their anchor may lie
 * beyond the loaded prefix.
 */
export function reconcileReviewCommentsForFile(
  records: readonly ReviewCommentRecord[],
  path: string,
  fileText: string,
  options?: ReconcileFileReviewCommentsOptions,
): ReconcileFileReviewCommentsResult {
  const forPath = records.filter((record) => record.path === path);
  if (forPath.length === 0) {
    return { records: [], updates: [], changed: false };
  }
  const truncated = options?.truncated === true;
  const lines = splitFileLines(fileText);
  const nextRecords: ReviewCommentRecord[] = [];
  const updates: ReviewCommentRecord[] = [];

  for (const record of forPath) {
    let updated = record;
    if (record.source === "file") {
      updated = reconcileSourceRecord(record, lines, truncated);
    } else if (record.source === "markdown-preview") {
      updated = reconcileMarkdownPreviewRecord(record, lines, truncated);
    }
    nextRecords.push(updated);
    if (updated !== record) {
      updates.push(updated);
    }
  }

  return {
    records: nextRecords,
    updates,
    changed: updates.length > 0,
  };
}
