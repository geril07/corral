/*
 * Shared pure helpers for `corral-context://v1/<kind>/<id>` inline attachment references.
 * Protocol format and provider projection rules adapted from T3 Code (MIT License):
 * packages/shared/src/composerContextReferences.ts.
 */

export const COMPOSER_INLINE_ATTACHMENTS = "composer.inlineAttachments.v1";
export const CORRAL_CONTEXT_PROTOCOL = "corral-context:";
export const CORRAL_CONTEXT_HREF_PREFIX = `${CORRAL_CONTEXT_PROTOCOL}//v1/`;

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

function formatMarker(kind: "file" | "image", label: string, contextId: string): string {
  const kindLabel = kind === "image" ? "Image" : "File";
  const cleanLabel = label
    .replace(/[\r\n;\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return `[${kindLabel}: ${escapePayloadText(cleanLabel || kind)}; ref=${contextId}]`;
}

/**
 * Replaces `corral-context://v1/file/<id>` and `corral-context://v1/image/<id>` references matching
 * `attachments` with readable markers and appends a `<corral_context version="1">` metadata block.
 * No-op when `text` has no matching inline references.
 */
export function projectComposerContextForProvider(
  text: string,
  attachments: readonly ProjectableAttachmentMetadata[] | undefined,
): string {
  if (
    attachments === undefined ||
    attachments.length === 0 ||
    !text.includes(`](${CORRAL_CONTEXT_PROTOCOL}`)
  ) {
    return text;
  }
  const occurrences = collectComposerContextReferences(text);
  if (occurrences.length === 0) return text;
  const byId = new Map<string, ProjectableAttachmentMetadata>();
  for (const attachment of attachments) {
    byId.set(attachment.id, attachment);
  }
  const matched = occurrences.filter(
    (occ) => (occ.kind === "file" || occ.kind === "image") && byId.has(occ.contextId),
  );
  if (matched.length === 0) return text;

  const body = replaceComposerContextReferences(text, (occ) => {
    if (occ.kind !== "file" && occ.kind !== "image") return occ.source;
    const attachment = byId.get(occ.contextId);
    if (attachment === undefined) return occ.source;
    const name = attachment.filename ?? occ.label;
    return formatMarker(occ.kind, name, occ.contextId);
  });

  const seen = new Set<string>();
  const entries: string[] = [];
  for (const occ of matched) {
    if (seen.has(occ.contextId)) continue;
    seen.add(occ.contextId);
    const attachment = byId.get(occ.contextId);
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
  }
  return `${body}\n\n<${CONTEXT_ENVELOPE_TAG} version="1">\n${entries.join("\n")}\n</${CONTEXT_ENVELOPE_TAG}>`;
}
