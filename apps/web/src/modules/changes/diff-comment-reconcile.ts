import {
  MAX_REVIEW_COMMENT_EXCERPT,
  truncateReviewCommentContext,
  truncateReviewCommentExcerpt,
  type ReviewCommentRecord,
  type ReviewCommentDiffSide,
} from "@corral/protocol/composer-context";

const EXCERPT_CONTEXT_LINES = 3;

interface ParsedDiffRow {
  readonly raw: string;
  readonly type: "context" | "delete" | "insert";
  readonly content: string;
  readonly oldLine?: number;
  readonly newLine?: number;
}

interface ParsedDiffHunk {
  readonly header: string;
  readonly oldStart: number;
  readonly newStart: number;
  readonly rows: readonly ParsedDiffRow[];
}

interface SideLine {
  readonly content: string;
  readonly raw: string;
  readonly lineNumber: number;
}

function normalizeNewlines(value: string): string {
  return value.replace(/\r\n?/g, "\n");
}

function parseUnifiedDiff(diffText: string): ParsedDiffHunk[] {
  const lines = normalizeNewlines(diffText).split("\n");
  const hunks: ParsedDiffHunk[] = [];
  let index = 0;
  while (index < lines.length) {
    const header = lines[index] ?? "";
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(header);
    if (match === null) {
      index += 1;
      continue;
    }
    const oldStart = Number(match[1]);
    const oldCount = match[2] === undefined ? 1 : Number(match[2]);
    const newStart = Number(match[3]);
    const newCount = match[4] === undefined ? 1 : Number(match[4]);
    let oldRemaining = oldCount;
    let newRemaining = newCount;
    let oldLine = oldStart;
    let newLine = newStart;
    const rows: ParsedDiffRow[] = [];
    index += 1;
    while (index < lines.length && (oldRemaining > 0 || newRemaining > 0)) {
      const raw = lines[index] ?? "";
      if (raw.startsWith("@@") || raw.startsWith("diff --git ")) break;
      if (raw.startsWith("\\")) {
        index += 1;
        continue;
      }
      const marker = raw[0];
      if (marker === " ") {
        if (oldRemaining <= 0 || newRemaining <= 0) break;
        rows.push({
          raw,
          type: "context",
          content: raw.slice(1),
          oldLine,
          newLine,
        });
        oldLine += 1;
        newLine += 1;
        oldRemaining -= 1;
        newRemaining -= 1;
      } else if (marker === "-") {
        if (oldRemaining <= 0) break;
        rows.push({
          raw,
          type: "delete",
          content: raw.slice(1),
          oldLine,
        });
        oldLine += 1;
        oldRemaining -= 1;
      } else if (marker === "+") {
        if (newRemaining <= 0) break;
        rows.push({
          raw,
          type: "insert",
          content: raw.slice(1),
          newLine,
        });
        newLine += 1;
        newRemaining -= 1;
      } else {
        break;
      }
      index += 1;
    }
    if (rows.length > 0) {
      hunks.push({ header, oldStart, newStart, rows });
    }
  }
  return hunks;
}

function sideLineNumber(row: ParsedDiffRow, side: ReviewCommentDiffSide): number | undefined {
  return side === "old" ? row.oldLine : row.newLine;
}

function sideLinesForHunk(hunk: ParsedDiffHunk, side: ReviewCommentDiffSide): SideLine[] {
  const result: SideLine[] = [];
  for (const row of hunk.rows) {
    const lineNumber = sideLineNumber(row, side);
    if (lineNumber === undefined) continue;
    result.push({ content: row.content, raw: row.raw, lineNumber });
  }
  return result;
}

export interface DiffExcerptResult {
  readonly excerpt: string;
  readonly contextBefore?: string | undefined;
  readonly contextAfter?: string | undefined;
}

function buildExcerptText(
  header: string,
  beforeRows: readonly string[],
  coreRows: readonly string[],
  afterRows: readonly string[],
): string {
  let before = [...beforeRows];
  let after = [...afterRows];
  const join = () => [header, ...before, ...coreRows, ...after].join("\n");
  let text = join();
  while (text.length > MAX_REVIEW_COMMENT_EXCERPT && (before.length > 0 || after.length > 0)) {
    // Prefer keeping the selected lines over surrounding context when the excerpt is oversized.
    if (after.length > 0) after = after.slice(0, -1);
    else before = before.slice(1);
    text = join();
  }
  return truncateReviewCommentExcerpt(text);
}

/**
 * Extracts a unified diff hunk slice (hunk header + selected lines and ±3 surrounding diff lines)
 * for a selected line range on one side of the diff, plus surrounding source context lines.
 */
export function extractDiffExcerpt(
  diffText: string,
  startLine: number,
  endLine: number,
  diffSide: ReviewCommentDiffSide,
): DiffExcerptResult {
  const normalizedStart = Math.min(startLine, endLine);
  const normalizedEnd = Math.max(startLine, endLine);
  const hunks = parseUnifiedDiff(diffText);
  const excerptParts: string[] = [];
  let contextBefore: string[] | undefined;
  let contextAfter: string[] | undefined;

  for (const hunk of hunks) {
    const selectedIndexes: number[] = [];
    for (const [index, row] of hunk.rows.entries()) {
      const lineNumber = sideLineNumber(row, diffSide);
      if (
        lineNumber !== undefined &&
        lineNumber >= normalizedStart &&
        lineNumber <= normalizedEnd
      ) {
        selectedIndexes.push(index);
      }
    }
    if (selectedIndexes.length === 0) continue;
    const first = selectedIndexes[0]!;
    const last = selectedIndexes.at(-1)!;
    const sliceStart = Math.max(0, first - EXCERPT_CONTEXT_LINES);
    const sliceEnd = Math.min(hunk.rows.length - 1, last + EXCERPT_CONTEXT_LINES);
    const beforeRows = hunk.rows.slice(sliceStart, first).map((row) => row.raw);
    const coreRows = hunk.rows.slice(first, last + 1).map((row) => row.raw);
    const afterRows = hunk.rows.slice(last + 1, sliceEnd + 1).map((row) => row.raw);
    excerptParts.push(buildExcerptText(hunk.header, beforeRows, coreRows, afterRows));

    const sideLines = sideLinesForHunk(hunk, diffSide);
    const firstSideIndex = sideLines.findIndex((line) => line.lineNumber === normalizedStart);
    const resolvedFirstSide =
      firstSideIndex === -1
        ? sideLines.findIndex(
            (line) => line.lineNumber >= normalizedStart && line.lineNumber <= normalizedEnd,
          )
        : firstSideIndex;
    if (resolvedFirstSide !== -1) {
      let lastSideIndex = resolvedFirstSide;
      for (let index = resolvedFirstSide; index < sideLines.length; index += 1) {
        if (sideLines[index]!.lineNumber <= normalizedEnd) lastSideIndex = index;
      }
      if (contextBefore === undefined) {
        contextBefore = sideLines
          .slice(Math.max(0, resolvedFirstSide - EXCERPT_CONTEXT_LINES), resolvedFirstSide)
          .map((line) => line.content);
      }
      contextAfter = sideLines
        .slice(lastSideIndex + 1, lastSideIndex + 1 + EXCERPT_CONTEXT_LINES)
        .map((line) => line.content);
    }
  }

  const excerpt = truncateReviewCommentExcerpt(excerptParts.join("\n"));
  const beforeText =
    contextBefore === undefined || contextBefore.length === 0
      ? undefined
      : truncateReviewCommentContext(contextBefore.join("\n"), "end");
  const afterText =
    contextAfter === undefined || contextAfter.length === 0
      ? undefined
      : truncateReviewCommentContext(contextAfter.join("\n"), "start");

  return {
    excerpt,
    ...(beforeText === undefined ? {} : { contextBefore: beforeText }),
    ...(afterText === undefined ? {} : { contextAfter: afterText }),
  };
}

function parseExcerptSideContents(
  excerpt: string,
  side: ReviewCommentDiffSide,
): { readonly hadDiffHunk: boolean; readonly sideContents: string[] } {
  const hunks = parseUnifiedDiff(excerpt);
  if (hunks.length > 0) {
    return {
      hadDiffHunk: true,
      sideContents: hunks.flatMap((hunk) =>
        sideLinesForHunk(hunk, side).map((line) => line.content),
      ),
    };
  }
  const lines = normalizeNewlines(excerpt).split("\n");
  if (lines.length === 1 && lines[0] === "") {
    return { hadDiffHunk: false, sideContents: [] };
  }
  const markers = side === "old" ? ["-", " "] : ["+", " "];
  const diffMarked = lines.every(
    (line) => line.length === 0 || markers.includes(line[0] ?? "") || line.startsWith("\\"),
  );
  if (diffMarked) {
    return {
      hadDiffHunk: false,
      sideContents: lines
        .filter((line) => line.length > 0 && markers.includes(line[0] ?? ""))
        .map((line) => line.slice(1)),
    };
  }
  return { hadDiffHunk: false, sideContents: lines };
}

function parseExcerptCoreLines(record: ReviewCommentRecord): string[] {
  const side: ReviewCommentDiffSide = record.diffSide === "old" ? "old" : "new";
  const rows = parseExcerptSideContents(record.excerpt, side);
  if (!rows.hadDiffHunk) return rows.sideContents;
  const sideContents = rows.sideContents;
  const start = record.startLine;
  const end = record.endLine ?? start;
  if (start !== undefined && end !== undefined) {
    const coreLength = Math.max(1, end - start + 1);
    if (coreLength <= sideContents.length) {
      const maxBefore = Math.min(EXCERPT_CONTEXT_LINES, sideContents.length - coreLength);
      const candidates: Array<{
        readonly before: number;
        readonly exact: boolean;
      }> = [];
      for (let before = 0; before <= maxBefore; before += 1) {
        const joinedBefore = sideContents.slice(0, before).join("\n");
        const matchesBefore =
          record.contextBefore === undefined
            ? before === 0
            : joinedBefore === record.contextBefore ||
              record.contextBefore.endsWith(joinedBefore) ||
              joinedBefore.endsWith(record.contextBefore);
        if (!matchesBefore) continue;
        const afterCount = sideContents.length - before - coreLength;
        if (afterCount < 0 || afterCount > EXCERPT_CONTEXT_LINES) continue;
        const joinedAfter = sideContents.slice(before + coreLength).join("\n");
        const matchesAfter =
          record.contextAfter === undefined
            ? afterCount === 0
            : joinedAfter === record.contextAfter ||
              record.contextAfter.startsWith(joinedAfter) ||
              joinedAfter.startsWith(record.contextAfter);
        if (!matchesAfter) continue;
        candidates.push({
          before,
          exact:
            joinedBefore === (record.contextBefore ?? "") &&
            joinedAfter === (record.contextAfter ?? ""),
        });
      }
      if (candidates.length > 0) {
        const chosen = candidates.find((candidate) => candidate.exact) ?? candidates[0]!;
        return sideContents.slice(chosen.before, chosen.before + coreLength);
      }
    }
  }
  const hunks = parseUnifiedDiff(record.excerpt);
  if (hunks.length > 0) {
    const targeted: string[] = [];
    for (const hunk of hunks) {
      for (const row of hunk.rows) {
        const lineNumber = sideLineNumber(row, side);
        if (lineNumber === undefined) continue;
        if (start !== undefined && end !== undefined && lineNumber >= start && lineNumber <= end) {
          targeted.push(row.content);
        }
      }
    }
    if (targeted.length > 0) return targeted;
  }
  return sideContents;
}

function sliceAtAnchor(
  hunks: readonly ParsedDiffHunk[],
  side: ReviewCommentDiffSide,
  startLine: number,
  endLine: number,
): string[] | undefined {
  for (const hunk of hunks) {
    const sideLines = sideLinesForHunk(hunk, side);
    const startIndex = sideLines.findIndex((line) => line.lineNumber === startLine);
    if (startIndex === -1) continue;
    const endIndex = startIndex + (endLine - startLine);
    const endLineRow = sideLines[endIndex];
    if (endLineRow === undefined || endLineRow.lineNumber !== endLine) continue;
    return sideLines.slice(startIndex, endIndex + 1).map((line) => line.content);
  }
  return undefined;
}

function scoreDiffContext(
  sideLines: readonly SideLine[],
  startIndex: number,
  endIndex: number,
  contextBefore: string | undefined,
  contextAfter: string | undefined,
): number {
  let score = 0;
  if (contextBefore !== undefined && contextBefore.length > 0) {
    const beforeLines = normalizeNewlines(contextBefore).split("\n");
    for (let offset = 1; offset <= beforeLines.length; offset += 1) {
      const sideIndex = startIndex - offset;
      const contextIndex = beforeLines.length - offset;
      if (sideIndex < 0) break;
      if (sideLines[sideIndex]?.content === beforeLines[contextIndex]) score += 1;
    }
  }
  if (contextAfter !== undefined && contextAfter.length > 0) {
    const afterLines = normalizeNewlines(contextAfter).split("\n");
    for (let offset = 0; offset < afterLines.length; offset += 1) {
      const sideIndex = endIndex + 1 + offset;
      if (sideIndex >= sideLines.length) break;
      if (sideLines[sideIndex]?.content === afterLines[offset]) score += 1;
    }
  }
  return score;
}

interface DiffCandidateMatch {
  readonly startLine: number;
  readonly endLine: number;
  readonly contextScore: number;
  readonly distance: number;
}

function pickBestDiffCandidate(candidates: DiffCandidateMatch[]): DiffCandidateMatch | undefined {
  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) return candidates[0];
  const sorted = candidates.toSorted((left, right) => {
    if (right.contextScore !== left.contextScore) {
      return right.contextScore - left.contextScore;
    }
    return left.distance - right.distance;
  });
  const best = sorted[0]!;
  const second = sorted[1]!;
  if (best.contextScore > second.contextScore) return best;
  if (best.distance < second.distance) return best;
  return undefined;
}

function markOutdated(record: ReviewCommentRecord): ReviewCommentRecord {
  return record.outdated === true ? record : { ...record, outdated: true };
}

function clearOutdated(record: ReviewCommentRecord): ReviewCommentRecord {
  if (record.outdated !== true) return record;
  const { outdated: _outdated, ...rest } = record;
  return rest;
}

function relocateRecord(
  record: ReviewCommentRecord,
  diffText: string,
  side: ReviewCommentDiffSide,
  startLine: number,
  endLine: number,
): ReviewCommentRecord {
  const fresh = extractDiffExcerpt(diffText, startLine, endLine, side);
  const {
    outdated: _outdated,
    contextBefore: _contextBefore,
    contextAfter: _contextAfter,
    ...rest
  } = record;
  return {
    ...rest,
    startLine,
    endLine,
    ...(fresh.excerpt.length > 0 ? { excerpt: fresh.excerpt } : {}),
    ...(fresh.contextBefore === undefined ? {} : { contextBefore: fresh.contextBefore }),
    ...(fresh.contextAfter === undefined ? {} : { contextAfter: fresh.contextAfter }),
  };
}

function reconcileSelectionRecord(
  record: ReviewCommentRecord,
  hunks: readonly ParsedDiffHunk[],
  diffText: string,
  truncated: boolean,
): ReviewCommentRecord {
  const side: ReviewCommentDiffSide = record.diffSide === "old" ? "old" : "new";
  if (record.startLine === undefined) return record;
  const originalStart = record.startLine;
  const originalEnd = record.endLine ?? originalStart;
  const coreLines = parseExcerptCoreLines(record);
  if (coreLines.length === 0) return record;

  const currentSlice = sliceAtAnchor(hunks, side, originalStart, originalEnd);
  if (
    currentSlice !== undefined &&
    currentSlice.length === coreLines.length &&
    currentSlice.every((line, index) => line === coreLines[index])
  ) {
    return clearOutdated(record);
  }

  const candidates: DiffCandidateMatch[] = [];
  for (const hunk of hunks) {
    const sideLines = sideLinesForHunk(hunk, side);
    const limit = sideLines.length - coreLines.length;
    for (let index = 0; index <= limit; index += 1) {
      let matches = true;
      for (let offset = 0; offset < coreLines.length; offset += 1) {
        if (sideLines[index + offset]?.content !== coreLines[offset]) {
          matches = false;
          break;
        }
      }
      if (!matches) continue;
      const startLine = sideLines[index]!.lineNumber;
      const endLine = sideLines[index + coreLines.length - 1]!.lineNumber;
      candidates.push({
        startLine,
        endLine,
        contextScore: scoreDiffContext(
          sideLines,
          index,
          index + coreLines.length - 1,
          record.contextBefore,
          record.contextAfter,
        ),
        distance: Math.abs(startLine - originalStart),
      });
    }
  }

  const best = pickBestDiffCandidate(candidates);
  if (best === undefined) return truncated ? record : markOutdated(record);
  return relocateRecord(record, diffText, side, best.startLine, best.endLine);
}

export interface ReconcileDiffCommentsOptions {
  readonly truncated?: boolean | undefined;
}

export interface ReconcileDiffCommentsResult {
  readonly records: ReviewCommentRecord[];
  readonly updates: ReviewCommentRecord[];
  readonly changed: boolean;
}

/**
 * Reconciles pending `source: "diff"` comments for one file and comparison section against its
 * refreshed diff text. Cleanly shifted anchors are relocated (updating hunk header/context),
 * rewritten/deleted/ambiguous anchors are marked `outdated: true` (unless `truncated` leaves
 * unmatched records untouched), and file-level comments clear `outdated` when the diff exists.
 */
export function reconcileDiffCommentsForFile(
  records: readonly ReviewCommentRecord[],
  path: string,
  section: string,
  diffText: string,
  options?: ReconcileDiffCommentsOptions,
): ReconcileDiffCommentsResult {
  const truncated = options?.truncated === true;
  const hunks = parseUnifiedDiff(diffText);
  const diffPresent = normalizeNewlines(diffText).trim().length > 0;
  const matched: ReviewCommentRecord[] = [];
  const updates: ReviewCommentRecord[] = [];

  for (const record of records) {
    if (record.source !== "diff" || record.path !== path || record.section !== section) {
      continue;
    }
    let updated = record;
    if (record.scope === "file") {
      if (diffPresent) updated = clearOutdated(record);
      else updated = truncated ? record : markOutdated(record);
    } else {
      updated = reconcileSelectionRecord(record, hunks, diffText, truncated);
    }
    matched.push(updated);
    if (updated !== record) updates.push(updated);
  }

  return { records: matched, updates, changed: updates.length > 0 };
}

/**
 * Marks `source: "diff"` comments in `section` whose files disappeared from the comparison as
 * `outdated: true`. When the comparison file list itself was truncated, unseen paths are left as-is.
 */
export function reconcileDiffCommentsForSnapshot(
  records: readonly ReviewCommentRecord[],
  section: string,
  presentPaths: ReadonlySet<string>,
  options?: ReconcileDiffCommentsOptions,
): ReconcileDiffCommentsResult {
  const truncated = options?.truncated === true;
  const matched: ReviewCommentRecord[] = [];
  const updates: ReviewCommentRecord[] = [];

  for (const record of records) {
    if (record.source !== "diff" || record.section !== section) continue;
    let updated = record;
    if (!presentPaths.has(record.path) && !truncated) {
      updated = markOutdated(record);
    }
    matched.push(updated);
    if (updated !== record) updates.push(updated);
  }

  return { records: matched, updates, changed: updates.length > 0 };
}
