/*
 * Pure inline tokenizer and serializer for composer drafts and user messages.
 * File-link and skill-mention rules adapted from T3 Code (MIT License):
 * packages/shared/src/composerInlineTokens.ts, composerTrigger.ts,
 * composerContextReferences.ts, and markdownLinks.ts.
 */

export const CORRAL_CONTEXT_PROTOCOL = "corral-context:";
export const CORRAL_CONTEXT_HREF_PREFIX = `${CORRAL_CONTEXT_PROTOCOL}//v1/`;

export type ComposerContextKind = string;

export interface ComposerFileToken {
  readonly type: "file";
  readonly path: string;
  readonly label: string;
  readonly source: string;
  readonly start: number;
  readonly end: number;
}

export interface ComposerSkillToken {
  readonly type: "skill";
  readonly name: string;
  readonly source: string;
  readonly start: number;
  readonly end: number;
}

export interface ComposerContextToken {
  readonly type: "context";
  readonly kind: ComposerContextKind;
  readonly contextId: string;
  readonly label: string;
  readonly image: boolean;
  readonly source: string;
  readonly start: number;
  readonly end: number;
}

export type ComposerInlineToken = ComposerFileToken | ComposerSkillToken | ComposerContextToken;

export type ComposerSegment =
  | { readonly type: "text"; readonly text: string }
  | ComposerInlineToken;

export interface CollectComposerInlineTokensOptions {
  /** Only `$name` mentions present in this active, user-invocable skill set become skill chips. */
  readonly skills?: ReadonlySet<string> | undefined;
  /** Keep a bare `$name` at end-of-input as literal text while typing (e.g. before `-pr`). */
  readonly excludeTrailingSkill?: boolean | undefined;
  /** Enable parsing of `corral-context://v1/<kind>/<id>` tokens (used by Layer 4). */
  readonly includeContextReferences?: boolean | undefined;
}

export const SCRIPT_PUNCTUATION = /(?=[　-〿＀-￯،؛؟۔])[\p{P}\p{S}]/u;

// Amounts and ranges of them (`$20k`, `$40mn`, `$50-100k`, `$1,000+`, `$20/month`) are money, not skills.
const AMOUNT = String.raw`[0-9][0-9,._]*(?:[kK]|[mMbBtT]n?|[eE][0-9]+)?`;
const CURRENCY_AMOUNT_PATTERN = new RegExp(
  String.raw`^\.?${AMOUNT}(?:[-–]\$?(?:${AMOUNT})?)?(?:\+[A-Za-z]*|%)?(?:\/(?:[0-9]+(?:\.[0-9]+)?)?[A-Za-z]*)*$`,
  "u",
);

const SKILL_TRAILING_PUNCTUATION = `*~.,;:!?…)]}"'’”»`;
const SKILL_TRAILING_END = String.raw`\s|$|${SCRIPT_PUNCTUATION.source}`;
const SKILL_TRAILING_BOUNDARY = String.raw`(?=${SKILL_TRAILING_END}|[${SKILL_TRAILING_PUNCTUATION.replace("]", "\\]")}]+(?=${SKILL_TRAILING_END}))`;
const SKILL_MENTION_SOURCE = String.raw`((?:^|\s|${SCRIPT_PUNCTUATION.source})[(*~]*)\$(?!${AMOUNT}(?:-${AMOUNT})?(?![a-zA-Z0-9_-]|:[a-zA-Z0-9_-]))(?=[a-zA-Z0-9:_-]*[a-zA-Z])([a-zA-Z0-9][a-zA-Z0-9_-]*(?::[a-zA-Z0-9_-]+)*)`;
const SKILL_TOKEN_FINAL_REGEX = new RegExp(
  `${SKILL_MENTION_SOURCE}${SKILL_TRAILING_BOUNDARY}`,
  "gu",
);
const SKILL_TOKEN_TYPING_REGEX = new RegExp(
  `${SKILL_MENTION_SOURCE}(?!(?::)?$)${SKILL_TRAILING_BOUNDARY}`,
  "gu",
);

// Bound unmatched-bracket rescans to avoid quadratic work; common filesystems cap basenames at 255 bytes.
const MAX_FILE_LINK_LABEL_LENGTH = 512;
const MENTION_TRAILING_CHARS = ".,!?;:…’”»›";
const FILE_LINK_TRAILING_CHARS = `*~)"'«“‘‹${MENTION_TRAILING_CHARS}`;
const FILE_LINK_OPEN_REGEX = new RegExp(
  `((?:^|\\s|${SCRIPT_PUNCTUATION.source})[(*~"'“‘«»„‚‹›]*)\\[((?:\\\\.|&#9[13];|&(?!#9[13];)|[^[\\]\\\\&]){0,${MAX_FILE_LINK_LABEL_LENGTH}})\\]\\(`,
  "gu",
);
const FILE_LINK_DESTINATION_REGEX = new RegExp(
  `([^)\\s]+)\\)(?=[${FILE_LINK_TRAILING_CHARS}]*(?:\\s|$|${SCRIPT_PUNCTUATION.source}))`,
  "uy",
);
const FILE_LINK_DESTINATION_RUN_REGEX = /[^)\s]*/y;

const URI_SCHEME_REGEX = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const WINDOWS_DRIVE_PATH_REGEX = /^[A-Za-z]:[\\/]/;
const DRIVE_OR_ROOTED_PATH_PATTERN = /^(?:[a-z]:[\\/]|[\\/])/i;
const RELATIVE_FILE_PATH_PATTERN =
  /^(?:[\p{L}\p{M}\p{N}._$+@()[\]&',!#%?-]+(?: +[\p{L}\p{M}\p{N}._$+@()[\]&',!#%?-]+)*\/)+(?:[\p{L}\p{M}\p{N}._$+@()[\]&',!#%?-]+(?: +[\p{L}\p{M}\p{N}._$+@()[\]&',!#%?-]+)*(?::\d+(?::\d+|-\d+)?)?)?$/u;
const RELATIVE_FILE_NAME_PATTERN =
  /^[\p{L}\p{M}\p{N}._$+()[\]&',!#%?-]+(?: +[\p{L}\p{M}\p{N}._$+()[\]&',!#%?-]+)*\.[\p{L}\p{M}\p{N}_-]+(?::\d+(?::\d+|-\d+)?)?$/u;

const CONTEXT_KIND_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;
const CONTEXT_ID_PATTERN = /^[a-z0-9_-]{1,128}$/i;
const CONTEXT_LINK_REGEX = new RegExp(
  String.raw`(!?)\[([^[\]\n]{0,${MAX_FILE_LINK_LABEL_LENGTH}})\]\((${CORRAL_CONTEXT_HREF_PREFIX}[^\s)]{1,200})\)`,
  "g",
);

export function composerPathBasename(path: string): string {
  const separatorIndex = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return separatorIndex >= 0 ? path.slice(separatorIndex + 1) : path;
}

// Numeric bracket entities avoid TeX `\[…\]` delimiters; inline formatting, HTML and autolink starts stay escaped.
function escapeMarkdownLinkLabel(label: string): string {
  return label.replace(/[\\[\]*_~&`<]/g, (char) =>
    char === "[" ? "&#91;" : char === "]" ? "&#93;" : `\\${char}`,
  );
}

function unescapeMarkdownLinkLabel(label: string): string {
  return label.replace(
    /\\(.)|&#9(1|3);/g,
    (_match, escaped?: string, code?: string) => escaped ?? (code === "1" ? "[" : "]"),
  );
}

function encodeMarkdownLinkDestination(path: string): string {
  return encodeURI(path)
    .replaceAll("(", "%28")
    .replaceAll(")", "%29")
    .replaceAll("&", "%26")
    .replaceAll("#", "%23")
    .replaceAll("?", "%3F")
    .replaceAll("\\", "%5C");
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function looksLikeRelativeFilePath(decodedPath: string): boolean {
  if (decodedPath.startsWith("./") || decodedPath.startsWith("../")) return true;
  return (
    RELATIVE_FILE_PATH_PATTERN.test(decodedPath) || RELATIVE_FILE_NAME_PATTERN.test(decodedPath)
  );
}

// Relative paths need `./` when a parser could reject them or read their prefix as a URI scheme.
function needsDotSlashPrefix(path: string): boolean {
  if (path.length === 0 || DRIVE_OR_ROOTED_PATH_PATTERN.test(path)) return false;
  return URI_SCHEME_REGEX.test(path) || !looksLikeRelativeFilePath(path);
}

/** Formats a workspace file mention as `[escaped-basename](encoded-relative-path)`. */
export function serializeComposerFileLink(path: string): string {
  const label = escapeMarkdownLinkLabel(composerPathBasename(path));
  const destination = encodeMarkdownLinkDestination(path);
  return `[${label}](${needsDotSlashPrefix(path) ? `./${destination}` : destination})`;
}

/** Drops only the synthetic `./` added by `serializeComposerFileLink`, preserving author-written `./`. */
export function composerFileLinkPath(encodedDestination: string, decodedPath: string): string {
  if (!encodedDestination.startsWith("./")) return decodedPath;
  const bare = decodedPath.slice(2);
  return needsDotSlashPrefix(bare) &&
    encodeMarkdownLinkDestination(bare) === encodedDestination.slice(2)
    ? bare
    : decodedPath;
}

export function isCurrencyAmountText(afterDollar: string): boolean {
  return CURRENCY_AMOUNT_PATTERN.test(afterDollar);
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

function* fileLinkMatches(text: string) {
  const open = new RegExp(FILE_LINK_OPEN_REGEX);
  let failedThrough = -1;
  for (let match = open.exec(text); match !== null; match = open.exec(text)) {
    const destinationStart = match.index + match[0].length;
    FILE_LINK_DESTINATION_REGEX.lastIndex = destinationStart;
    const destination =
      destinationStart > failedThrough ? FILE_LINK_DESTINATION_REGEX.exec(text) : null;
    if (destination === null) {
      if (destinationStart > failedThrough) {
        FILE_LINK_DESTINATION_RUN_REGEX.lastIndex = destinationStart;
        FILE_LINK_DESTINATION_RUN_REGEX.exec(text);
        failedThrough = FILE_LINK_DESTINATION_RUN_REGEX.lastIndex;
      }
      open.lastIndex = match.index + 1;
      continue;
    }
    open.lastIndex = FILE_LINK_DESTINATION_REGEX.lastIndex;
    yield {
      index: match.index,
      prefix: match[1] ?? "",
      label: match[2] ?? "",
      encodedPath: destination[1] ?? "",
      end: open.lastIndex,
    };
  }
}

function collectFileTokens(text: string): ComposerFileToken[] {
  const tokens: ComposerFileToken[] = [];
  if (!text.includes("](")) return tokens;

  for (const match of fileLinkMatches(text)) {
    const { encodedPath } = match;
    const decoded = safeDecodeURIComponent(encodedPath);
    if (encodedPath.startsWith("//") || decoded.startsWith("//")) continue;
    const hasExternalScheme =
      URI_SCHEME_REGEX.test(decoded) && !WINDOWS_DRIVE_PATH_REGEX.test(decoded);
    if (hasExternalScheme) continue;
    const path = composerFileLinkPath(encodedPath, decoded);
    const basename = composerPathBasename(path);
    const label = unescapeMarkdownLinkLabel(match.label);
    if (!path || !basename || label !== basename) continue;
    const start = match.index + match.prefix.length;
    tokens.push({
      type: "file",
      path,
      label: basename,
      source: text.slice(start, match.end),
      start,
      end: match.end,
    });
  }

  return tokens;
}

function collectSkillTokens(
  text: string,
  skills: ReadonlySet<string> | undefined,
  excludeTrailingSkill: boolean,
): ComposerSkillToken[] {
  if (skills === undefined || skills.size === 0 || !text.includes("$")) return [];
  const tokens: ComposerSkillToken[] = [];
  const regex = excludeTrailingSkill ? SKILL_TOKEN_TYPING_REGEX : SKILL_TOKEN_FINAL_REGEX;
  for (const match of text.matchAll(regex)) {
    const fullMatch = match[0];
    const prefix = match[1] ?? "";
    const name = match[2] ?? "";
    if (!name || isCurrencyAmountText(name) || !skills.has(name)) continue;
    const start = (match.index ?? 0) + prefix.length;
    const end = start + fullMatch.length - prefix.length;
    tokens.push({
      type: "skill",
      name,
      source: text.slice(start, end),
      start,
      end,
    });
  }
  return tokens;
}

function collectContextTokens(text: string): ComposerContextToken[] {
  if (!text.includes(`](${CORRAL_CONTEXT_PROTOCOL}`)) return [];
  const tokens: ComposerContextToken[] = [];
  for (const match of text.matchAll(CONTEXT_LINK_REGEX)) {
    const href = match[3];
    if (href === undefined) continue;
    const parsed = parseComposerContextHref(href);
    if (parsed === null) continue;
    const start = match.index ?? 0;
    const source = match[0];
    tokens.push({
      type: "context",
      kind: parsed.kind,
      contextId: parsed.contextId,
      label: match[2] ?? "",
      image: match[1] === "!",
      source,
      start,
      end: start + source.length,
    });
  }
  return tokens;
}

/** Collects non-overlapping canonical inline tokens sorted by start offset. */
export function collectComposerInlineTokens(
  text: string,
  options: CollectComposerInlineTokensOptions = {},
): readonly ComposerInlineToken[] {
  const candidates: ComposerInlineToken[] = [
    ...collectFileTokens(text),
    ...collectSkillTokens(text, options.skills, options.excludeTrailingSkill === true),
    ...(options.includeContextReferences === true ? collectContextTokens(text) : []),
  ];
  if (candidates.length <= 1) return candidates;
  candidates.sort((left, right) => left.start - right.start || right.end - left.end);
  const resolved: ComposerInlineToken[] = [];
  let cursor = 0;
  for (const token of candidates) {
    if (token.start < cursor) continue;
    resolved.push(token);
    cursor = token.end;
  }
  return resolved;
}

/** Splits text into verbatim text and inline-token segments; concatenating sources reproduces `text`. */
export function tokenizeComposerText(
  text: string,
  options: CollectComposerInlineTokensOptions = {},
): readonly ComposerSegment[] {
  const tokens = collectComposerInlineTokens(text, options);
  if (tokens.length === 0) return text.length === 0 ? [] : [{ type: "text", text }];
  const segments: ComposerSegment[] = [];
  let cursor = 0;
  for (const token of tokens) {
    if (token.start > cursor) {
      segments.push({ type: "text", text: text.slice(cursor, token.start) });
    }
    segments.push(token);
    cursor = token.end;
  }
  if (cursor < text.length) {
    segments.push({ type: "text", text: text.slice(cursor) });
  }
  return segments;
}

/** Reconstructs the canonical string from tokenized segments. */
export function serializeComposerSegments(segments: readonly ComposerSegment[]): string {
  return segments
    .map((segment) => (segment.type === "text" ? segment.text : segment.source))
    .join("");
}
