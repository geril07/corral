/*
 * Shared pure helpers for `corral-context://v1/<kind>/<id>` inline attachment references.
 * Protocol format and provider projection rules adapted from T3 Code (MIT License):
 * packages/shared/src/composerContextReferences.ts.
 */

import { z } from "zod";

export const COMPOSER_INLINE_ATTACHMENTS = "composer.inlineAttachments.v1";
export const COMPOSER_REVIEW_COMMENTS = "composer.reviewComments.v1";
export const CORRAL_CONTEXT_PROTOCOL = "corral-context:";
export const CORRAL_CONTEXT_HREF_PREFIX = `${CORRAL_CONTEXT_PROTOCOL}//v1/`;

export const MAX_REVIEW_COMMENTS_PER_MESSAGE = 50;
export const MAX_REVIEW_COMMENT_TEXT = 16_384;
export const MAX_REVIEW_COMMENT_EXCERPT = 65_536;
export const MAX_REVIEW_COMMENT_CONTEXT = 8_192;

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

/** Truncates surrounding review-comment context to the protocol maximum length. */
export function truncateReviewCommentContext(
  context: string,
  keep: "start" | "end" = "start",
): string {
  if (context.length <= MAX_REVIEW_COMMENT_CONTEXT) return context;
  return keep === "end"
    ? context.slice(context.length - MAX_REVIEW_COMMENT_CONTEXT)
    : context.slice(0, MAX_REVIEW_COMMENT_CONTEXT);
}

export const ReviewCommentSource = z.enum(["file", "markdown-preview", "diff"]);
export type ReviewCommentSource = z.infer<typeof ReviewCommentSource>;

export const ReviewCommentScope = z.enum(["selection", "file"]);
export type ReviewCommentScope = z.infer<typeof ReviewCommentScope>;

export const ReviewCommentDiffSide = z.enum(["old", "new"]);
export type ReviewCommentDiffSide = z.infer<typeof ReviewCommentDiffSide>;

export const ReviewCommentRecord = z
  .object({
    id: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[a-z0-9_-]{1,128}$/i),
    path: z.string().min(1).max(4096),
    source: ReviewCommentSource,
    scope: ReviewCommentScope,
    section: z.string().max(256),
    comment: z.string().max(MAX_REVIEW_COMMENT_TEXT),
    excerpt: z.string().max(MAX_REVIEW_COMMENT_EXCERPT),
    fenceLanguage: z.string().max(64),
    startLine: z.number().int().positive().optional(),
    endLine: z.number().int().positive().optional(),
    diffSide: ReviewCommentDiffSide.optional(),
    contextBefore: z.string().max(MAX_REVIEW_COMMENT_CONTEXT).optional(),
    contextAfter: z.string().max(MAX_REVIEW_COMMENT_CONTEXT).optional(),
    outdated: z.boolean().optional(),
  })
  .refine(
    (record) =>
      record.startLine === undefined ||
      record.endLine === undefined ||
      record.endLine >= record.startLine,
    { message: "endLine must be greater than or equal to startLine", path: ["endLine"] },
  );
export type ReviewCommentRecord = z.infer<typeof ReviewCommentRecord>;

export const ReviewCommentsList = z
  .array(ReviewCommentRecord)
  .max(MAX_REVIEW_COMMENTS_PER_MESSAGE)
  .refine((records) => new Set(records.map((record) => record.id)).size === records.length, {
    message: "review comment ids must be unique",
  });
export type ReviewCommentsList = z.infer<typeof ReviewCommentsList>;

export type ComposerContextKind = string;

export interface ComposerContextReferenceOccurrence {
  readonly kind: ComposerContextKind;
  readonly contextId: string;
  readonly label: string;
  readonly image: boolean;
  readonly source: string;
  readonly start: number;
  readonly end: number;
}

export interface ProjectableAttachmentMetadata {
  readonly id: string;
  readonly filename?: string | null | undefined;
  readonly mimeType: string;
  readonly byteSize: number;
}

const CONTEXT_KIND_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;
const CONTEXT_ID_PATTERN = /^[a-z0-9_-]{1,128}$/i;
const MAX_LINK_LABEL_LENGTH = 512;
const MAX_CONTEXT_LABEL_CHARS = 160;
const CONTEXT_LINK_REGEX = new RegExp(
  String.raw`(!?)\[([^[\]\n]{0,${MAX_LINK_LABEL_LENGTH}})\]\((${CORRAL_CONTEXT_HREF_PREFIX}[^\s)]{1,200})\)`,
  "g",
);

const CONTEXT_ENVELOPE_TAG = "corral_context";
const CONTEXT_ENTRY_TAG = "context";
const ENVELOPE_TAG_ESCAPE_REGEX = new RegExp(
  String.raw`<(?=/?(?:${CONTEXT_ENVELOPE_TAG}|${CONTEXT_ENTRY_TAG})\b)`,
  "gi",
);
const FENCE_OPENER_REGEX = /^[ \t]{0,3}(`{3,}|~{3,})/;

export function sanitizeComposerContextLabel(label: string, kind: ComposerContextKind): string {
  const normalized = label
    .replace(/[[\]\\\r\n]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const safe = normalized.length > 0 ? normalized : kind;
  if (safe.length <= MAX_CONTEXT_LABEL_CHARS) return safe;
  return safe.slice(0, MAX_CONTEXT_LABEL_CHARS).trimEnd() || kind;
}

export function formatComposerContextHref(kind: ComposerContextKind, contextId: string): string {
  return `${CORRAL_CONTEXT_HREF_PREFIX}${kind}/${contextId}`;
}

export function parseComposerContextHref(
  href: string,
): { kind: ComposerContextKind; contextId: string } | null {
  if (!href.startsWith(CORRAL_CONTEXT_HREF_PREFIX)) return null;
  const rest = href.slice(CORRAL_CONTEXT_HREF_PREFIX.length);
  const parts = rest.split("/");
  if (parts.length !== 2) return null;
  const [kind, contextId] = parts;
  if (
    kind === undefined ||
    contextId === undefined ||
    !CONTEXT_KIND_PATTERN.test(kind) ||
    !CONTEXT_ID_PATTERN.test(contextId)
  ) {
    return null;
  }
  return { kind, contextId };
}

export function formatComposerContextReference(reference: {
  readonly kind: ComposerContextKind;
  readonly contextId: string;
  readonly label: string;
}): string {
  const label = sanitizeComposerContextLabel(reference.label, reference.kind);
  const href = formatComposerContextHref(reference.kind, reference.contextId);
  return `${reference.kind === "image" ? "!" : ""}[${label}](${href})`;
}

/** Finds closed fenced code block ranges so literal example links inside fences are not rewritten. */
function closedFenceRanges(text: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  if (!text.includes("```") && !text.includes("~~~")) return ranges;
  let openChar: string | null = null;
  let openLen = 0;
  let openStart = 0;
  let offset = 0;
  while (offset < text.length) {
    const newline = text.indexOf("\n", offset);
    const lineEnd = newline === -1 ? text.length : newline;
    const rawLine = text.slice(offset, lineEnd);
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (openChar === null) {
      const opener = FENCE_OPENER_REGEX.exec(line)?.[1];
      if (opener !== undefined) {
        openChar = opener[0] ?? null;
        openLen = opener.length;
        openStart = offset;
      }
    } else {
      const closer = new RegExp(`^[ \\t]{0,3}${openChar}{${openLen},}[ \\t]*$`);
      if (closer.test(line)) {
        ranges.push({ start: openStart, end: lineEnd });
        openChar = null;
        openLen = 0;
      }
    }
    offset = newline === -1 ? text.length : newline + 1;
  }
  return ranges;
}

export function collectComposerContextReferences(
  text: string,
): ComposerContextReferenceOccurrence[] {
  if (!text.includes(`](${CORRAL_CONTEXT_PROTOCOL}`)) return [];
  const occurrences: ComposerContextReferenceOccurrence[] = [];
  const fences = closedFenceRanges(text);
  let fenceIndex = 0;
  for (const match of text.matchAll(CONTEXT_LINK_REGEX)) {
    const start = match.index ?? 0;
    const source = match[0];
    const end = start + source.length;
    while (fenceIndex < fences.length && (fences[fenceIndex]?.end ?? 0) <= start) {
      fenceIndex += 1;
    }
    const fence = fences[fenceIndex];
    if (fence !== undefined && end > fence.start && start < fence.end) continue;
    const href = match[3];
    if (href === undefined) continue;
    const parsed = parseComposerContextHref(href);
    if (parsed === null) continue;
    occurrences.push({
      kind: parsed.kind,
      contextId: parsed.contextId,
      label: sanitizeComposerContextLabel(match[2] ?? "", parsed.kind),
      image: match[1] === "!",
      source,
      start,
      end,
    });
  }
  return occurrences;
}

export function replaceComposerContextReferences(
  text: string,
  replace: (occurrence: ComposerContextReferenceOccurrence) => string,
): string {
  const occurrences = collectComposerContextReferences(text);
  if (occurrences.length === 0) return text;
  let result = "";
  let cursor = 0;
  for (const occurrence of occurrences) {
    result += text.slice(cursor, occurrence.start) + replace(occurrence);
    cursor = occurrence.end;
  }
  return result + text.slice(cursor);
}

/** Unique inline context IDs referenced in `text`, in order of first appearance. */
export function collectInlineContextIds(text: string): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const ref of collectComposerContextReferences(text)) {
    if (seen.has(ref.contextId)) continue;
    seen.add(ref.contextId);
    ids.push(ref.contextId);
  }
  return ids;
}

/** Removes all inline context references from `text` without collapsing intentional paragraphs. */
export function stripInlineContextReferences(text: string): string {
  return removeInlineContextReferencesByPredicate(text, () => true);
}

/** Removes inline context references whose `contextId` is present in `ids`. */
export function removeInlineContextReferencesByIds(text: string, ids: ReadonlySet<string>): string {
  if (ids.size === 0) return text;
  return removeInlineContextReferencesByPredicate(text, (ref) => ids.has(ref.contextId));
}

function removeInlineContextReferencesByPredicate(
  text: string,
  shouldRemove: (ref: ComposerContextReferenceOccurrence) => boolean,
): string {
  const occurrences = collectComposerContextReferences(text);
  if (occurrences.length === 0) return text;
  let result = "";
  let cursor = 0;
  let removedAny = false;
  for (const occurrence of occurrences) {
    if (!shouldRemove(occurrence)) continue;
    removedAny = true;
    const before = text.slice(cursor, occurrence.start);
    const afterStart = occurrence.end;
    const prevIsSpace = before.endsWith(" ") || before.endsWith("\t");
    const nextIsSpace = text[afterStart] === " " || text[afterStart] === "\t";
    result += prevIsSpace && nextIsSpace ? before.slice(0, -1) : before;
    cursor = afterStart;
  }
  if (!removedAny) return text;
  result += text.slice(cursor);
  return result
    .split("\n")
    .map((line) => (line.trim() === "" ? "" : line.replace(/[ \t]+$/g, "")))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Rewrites inline context IDs (e.g. client `localId` -> durable `attachmentId`) before send. */
export function rewriteComposerContextIds(
  text: string,
  idMap: ReadonlyMap<string, string>,
): string {
  if (idMap.size === 0 || !text.includes(`](${CORRAL_CONTEXT_PROTOCOL}`)) return text;
  return replaceComposerContextReferences(text, (occurrence) => {
    const nextId = idMap.get(occurrence.contextId);
    if (nextId === undefined || nextId === occurrence.contextId) return occurrence.source;
    const href = formatComposerContextHref(occurrence.kind, nextId);
    return `${occurrence.image ? "!" : ""}[${occurrence.label}](${href})`;
  });
}

function escapePayloadText(text: string): string {
  return text.replace(ENVELOPE_TAG_ESCAPE_REGEX, "&lt;");
}

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function formatMarker(
  kind: "file" | "image" | "review-comment",
  label: string,
  contextId: string,
): string {
  const kindLabel =
    kind === "image" ? "Image" : kind === "review-comment" ? "Review comment" : "File";
  const cleanLabel = label
    .replace(/[\r\n;\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return `[${kindLabel}: ${escapePayloadText(cleanLabel || kind)}; ref=${contextId}]`;
}

/** Returns a backtick fence strictly longer than any contiguous backtick run in `content`. */
export function codeFenceFor(content: string): string {
  let maxRun = 0;
  let current = 0;
  for (let i = 0; i < content.length; i += 1) {
    if (content[i] === "`") {
      current += 1;
      if (current > maxRun) maxRun = current;
    } else {
      current = 0;
    }
  }
  return "`".repeat(Math.max(3, maxRun + 1));
}

export function formatReviewCommentRange(
  record: Pick<ReviewCommentRecord, "startLine" | "endLine" | "source" | "diffSide">,
): string | undefined {
  if (record.startLine === undefined) return undefined;
  const lines =
    record.endLine !== undefined && record.endLine !== record.startLine
      ? `L${record.startLine}-L${record.endLine}`
      : `L${record.startLine}`;
  if (record.source === "diff" && record.diffSide !== undefined) {
    return `${lines} (${record.diffSide})`;
  }
  return lines;
}

export function formatReviewCommentChipLabel(
  record: Pick<ReviewCommentRecord, "path" | "startLine" | "endLine">,
): string {
  const normalized = record.path.replace(/\\/g, "/");
  const slash = normalized.lastIndexOf("/");
  const base = slash === -1 ? normalized : normalized.slice(slash + 1) || normalized;
  if (record.startLine === undefined) return base;
  const range =
    record.endLine !== undefined && record.endLine !== record.startLine
      ? `L${record.startLine}–${record.endLine}`
      : `L${record.startLine}`;
  return `${base} · ${range}`;
}

function sanitizeFenceLanguage(language: string): string {
  return language.replace(/[`\r\n\s]/g, "").slice(0, 64);
}

function formatReviewCommentContextEntry(record: ReviewCommentRecord): string {
  const lines: string[] = [`file: ${record.path}`];
  const range = formatReviewCommentRange(record);
  if (range !== undefined) lines.push(`range: ${range}`);
  if (record.section.trim().length > 0) lines.push(`section: ${record.section.trim()}`);
  if (record.outdated === true) lines.push("status: [outdated]");
  const comment = record.comment.trim();
  if (comment.length > 0) {
    lines.push("comment:");
    for (const line of comment.split("\n")) {
      lines.push(`  ${line}`);
    }
  }
  if (record.excerpt.length > 0) {
    const fence = codeFenceFor(record.excerpt);
    const lang = sanitizeFenceLanguage(record.fenceLanguage);
    lines.push("excerpt:");
    lines.push(`${fence}${lang}`);
    lines.push(record.excerpt);
    lines.push(fence);
  }
  const payload = lines.join("\n");
  return `<${CONTEXT_ENTRY_TAG} kind="review-comment" id="${escapeAttribute(record.id)}">\n${escapePayloadText(payload)}\n</${CONTEXT_ENTRY_TAG}>`;
}

/**
 * Formats review comments as clean, deterministic Markdown grouped by file path for clipboard
 * paste into external or terminal agents (no XML envelope tags or `corral-context://` URIs).
 */
export function formatReviewCommentsForClipboard(records: readonly ReviewCommentRecord[]): string {
  if (records.length === 0) return "";
  const grouped = new Map<string, ReviewCommentRecord[]>();
  for (const record of records) {
    const list = grouped.get(record.path);
    if (list === undefined) {
      grouped.set(record.path, [record]);
    } else {
      list.push(record);
    }
  }

  const fileBlocks: string[] = [];
  for (const [path, items] of grouped) {
    const sections: string[] = [`## ${path}`];
    for (const record of items) {
      const range = formatReviewCommentRange(record);
      const section = record.section.trim();
      const headingParts = [range, section].filter(
        (part): part is string => part !== undefined && part.length > 0,
      );
      const baseHeading = headingParts.length > 0 ? headingParts.join(" — ") : "File";
      const heading = record.outdated === true ? `${baseHeading} [outdated]` : baseHeading;
      const entryParts: string[] = [`### ${heading}`];
      const comment = record.comment.trim();
      if (comment.length > 0) {
        entryParts.push(comment);
      }
      if (record.excerpt.trim().length > 0) {
        const lang = sanitizeFenceLanguage(record.fenceLanguage);
        if (record.source === "markdown-preview" && lang === "") {
          entryParts.push(
            record.excerpt
              .split("\n")
              .map((line) => (line.length > 0 ? `> ${line}` : ">"))
              .join("\n"),
          );
        } else {
          const fence = codeFenceFor(record.excerpt);
          entryParts.push(`${fence}${lang}\n${record.excerpt}\n${fence}`);
        }
      }
      sections.push(entryParts.join("\n\n"));
    }
    fileBlocks.push(sections.join("\n\n"));
  }
  return fileBlocks.join("\n\n");
}

/**
 * Replaces matching `corral-context://v1/<kind>/<id>` references (`file`, `image`, `review-comment`)
 * with readable markers and appends a `<corral_context version="1">` metadata block.
 * No-op when there are no matching inline attachment references and no review comments.
 */
export function projectComposerContextForProvider(
  text: string,
  attachments: readonly ProjectableAttachmentMetadata[] | undefined,
  reviewComments?: readonly ReviewCommentRecord[],
): string {
  const hasAttachments = attachments !== undefined && attachments.length > 0;
  const hasReviewComments = reviewComments !== undefined && reviewComments.length > 0;
  if (!hasAttachments && !hasReviewComments) return text;

  const occurrences = text.includes(`](${CORRAL_CONTEXT_PROTOCOL}`)
    ? collectComposerContextReferences(text)
    : [];
  const attachmentsById = new Map<string, ProjectableAttachmentMetadata>();
  for (const attachment of attachments ?? []) {
    attachmentsById.set(attachment.id, attachment);
  }
  const reviewCommentsById = new Map<string, ReviewCommentRecord>();
  for (const comment of reviewComments ?? []) {
    reviewCommentsById.set(comment.id, comment);
  }

  const matched = occurrences.filter(
    (occ) =>
      ((occ.kind === "file" || occ.kind === "image") && attachmentsById.has(occ.contextId)) ||
      (occ.kind === "review-comment" && reviewCommentsById.has(occ.contextId)),
  );
  if (matched.length === 0 && !hasReviewComments) return text;

  const body =
    matched.length === 0
      ? text
      : replaceComposerContextReferences(text, (occ) => {
          if (occ.kind === "file" || occ.kind === "image") {
            const attachment = attachmentsById.get(occ.contextId);
            if (attachment === undefined) return occ.source;
            const name = attachment.filename ?? occ.label;
            return formatMarker(occ.kind, name, occ.contextId);
          }
          if (occ.kind === "review-comment") {
            const comment = reviewCommentsById.get(occ.contextId);
            if (comment === undefined) return occ.source;
            return formatMarker("review-comment", occ.label, occ.contextId);
          }
          return occ.source;
        });

  const seenAttachments = new Set<string>();
  const seenReviewComments = new Set<string>();
  const entries: string[] = [];
  for (const occ of matched) {
    if (occ.kind === "file" || occ.kind === "image") {
      if (seenAttachments.has(occ.contextId)) continue;
      seenAttachments.add(occ.contextId);
      const attachment = attachmentsById.get(occ.contextId);
      if (attachment === undefined) continue;
      const kind = occ.kind === "image" ? "image" : "file";
      const name = attachment.filename ?? occ.label;
      const payload = [
        `name: ${name}`,
        `mimeType: ${attachment.mimeType}`,
        `sizeBytes: ${attachment.byteSize}`,
        `attachmentId: ${attachment.id}`,
      ].join("\n");
      entries.push(
        `<${CONTEXT_ENTRY_TAG} kind="${escapeAttribute(kind)}" id="${escapeAttribute(occ.contextId)}">\n${escapePayloadText(payload)}\n</${CONTEXT_ENTRY_TAG}>`,
      );
    } else if (occ.kind === "review-comment") {
      if (seenReviewComments.has(occ.contextId)) continue;
      seenReviewComments.add(occ.contextId);
      const comment = reviewCommentsById.get(occ.contextId);
      if (comment === undefined) continue;
      entries.push(formatReviewCommentContextEntry(comment));
    }
  }
  for (const comment of reviewComments ?? []) {
    if (seenReviewComments.has(comment.id)) continue;
    seenReviewComments.add(comment.id);
    entries.push(formatReviewCommentContextEntry(comment));
  }
  if (entries.length === 0) return body;
  const envelope = `<${CONTEXT_ENVELOPE_TAG} version="1">\n${entries.join("\n")}\n</${CONTEXT_ENVELOPE_TAG}>`;
  return body.length > 0 ? `${body}\n\n${envelope}` : envelope;
}
