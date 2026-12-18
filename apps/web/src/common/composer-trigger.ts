/*
 * Pure caret trigger detection for the composer. Adapted from T3 Code (MIT License):
 * packages/shared/src/composerTrigger.ts.
 */
import { SCRIPT_PUNCTUATION } from "./composer-inline-tokens.ts";

export type ComposerTriggerKind = "path" | "slash-command" | "skill";

export interface ComposerTrigger {
  readonly kind: ComposerTriggerKind;
  readonly query: string;
  readonly rangeStart: number;
  readonly rangeEnd: number;
}

function clampCursor(text: string, cursor: number): number {
  if (!Number.isFinite(cursor)) return text.length;
  return Math.max(0, Math.min(text.length, Math.floor(cursor)));
}

function isWhitespace(char: string): boolean {
  return /\s/.test(char);
}

function isScriptPunctuation(char: string): boolean {
  return char.length === 1 && SCRIPT_PUNCTUATION.test(char);
}

/** A second slash or backslash makes the whole word a path, even when the caret precedes it. */
export function isPathWord(
  text: string,
  wordStart: number,
  cursor: number,
  isWhitespaceChar: (char: string) => boolean = isWhitespace,
): boolean {
  let wordEnd = cursor;
  while (wordEnd < text.length && !isWhitespaceChar(text[wordEnd] ?? "")) {
    wordEnd += 1;
  }
  return /[/\\]/.test(text.slice(wordStart + 1, wordEnd));
}

// News style writes millions, billions and trillions as `$40mn`, `£1.2bn` and `$3tn`.
const AMOUNT = String.raw`[0-9][0-9,._]*(?:[kK]|[mMbBtT]n?|[eE][0-9]+)?`;
const CURRENCY_AMOUNT_QUERY = new RegExp(
  String.raw`^\.?${AMOUNT}(?:[-–]\p{Sc}?(?:${AMOUNT})?)?(?:\+[A-Za-z]*|%)?(?:\/(?:[0-9]+(?:\.[0-9]+)?)?[A-Za-z]*)*[.,;:!?)*~"'«“‘‹’”»›…]*$`,
  "u",
);

/**
 * `$5`, `€9.99` and `$10k` are money, not skills, as are prices as prose writes them
 * (`$5-10`, `$1,000+`, `$5+tax`, `$20/month`, `$3/1M`, `$8/user/month`) and the punctuation after
 * one (`$10k.`, `($5)`). Partial forms (`$5-`, `$20/`) match so the menu doesn't flash.
 */
function isCurrencyAmountQuery(query: string): boolean {
  return CURRENCY_AMOUNT_QUERY.test(query);
}

/** `@table.tsx:266-271` and `@terminal-1:12` already name lines, so there is no file left to search for. */
function isLineReferenceQuery(query: string): boolean {
  return /[^:]:\d+(?:-\d+)?[^\w/\\]*$/u.test(query);
}

// Skill chips also start right after full-width punctuation, as in `请用，$review`.
const SKILL_TRIGGER_PATTERN = new RegExp(
  String.raw`(?:^|(?<=${SCRIPT_PUNCTUATION.source}))\p{Sc}((?:(?!${SCRIPT_PUNCTUATION.source})\S)*)$`,
  "u",
);

/** The skill trigger in a word, `null` for a money amount, or `undefined` when the word has none. */
export function detectComposerSkillTrigger(
  token: string,
  tokenStart: number,
  cursor: number,
): ComposerTrigger | null | undefined {
  const match = SKILL_TRIGGER_PATTERN.exec(token);
  if (!match) return undefined;
  const query = match[1] ?? "";
  if (isCurrencyAmountQuery(query)) return null;
  return {
    kind: "skill",
    query,
    rangeStart: tokenStart + match.index,
    rangeEnd: cursor,
  };
}

// File chips also start right after full-width punctuation, as in `请看，@src`, so a later
// `，@` begins the next mention while full-width marks inside a file name stay in the query.
const PATH_TRIGGER_PATTERN = new RegExp(
  String.raw`(?:^|(?<=${SCRIPT_PUNCTUATION.source}))@((?:(?!${SCRIPT_PUNCTUATION.source}@)\S)*)$`,
  "u",
);

export function detectComposerPathTrigger(
  token: string,
  tokenStart: number,
  cursor: number,
): ComposerTrigger | null {
  const match = PATH_TRIGGER_PATTERN.exec(token);
  if (!match) return null;
  const query = match[1] ?? "";
  if (isLineReferenceQuery(query)) return null;
  return {
    kind: "path",
    query,
    rangeStart: tokenStart + match.index,
    rangeEnd: cursor,
  };
}

/** Multi-word path queries (`@chat att`) extend past the caret's whitespace token to the `@`. */
function detectComposerMultiWordPathTrigger(
  text: string,
  cursor: number,
  isWhitespaceChar: (char: string) => boolean,
): ComposerTrigger | null {
  const lineStart =
    Math.max(text.lastIndexOf("\n", cursor - 1), text.lastIndexOf("\r", cursor - 1)) + 1;
  for (let at = cursor - 1; at >= lineStart; at -= 1) {
    if (text[at] !== "@") continue;
    const before = at > lineStart ? (text[at - 1] ?? "") : "";
    if (before !== "" && !isWhitespaceChar(before) && !isScriptPunctuation(before)) continue;
    const query = text.slice(at + 1, cursor);
    if (isLineReferenceQuery(query)) return null;
    return { kind: "path", query, rangeStart: at, rangeEnd: cursor };
  }
  return null;
}

export function detectComposerTrigger(
  text: string,
  cursorInput: number,
  isWhitespaceChar: (char: string) => boolean = isWhitespace,
): ComposerTrigger | null {
  const cursor = clampCursor(text, cursorInput);
  let tokenIdx = cursor - 1;
  while (tokenIdx >= 0 && !isWhitespaceChar(text[tokenIdx] ?? "")) {
    tokenIdx -= 1;
  }
  const tokenStart = tokenIdx + 1;
  const token = text.slice(tokenStart, cursor);

  if (token.startsWith("/")) {
    if (isPathWord(text, tokenStart, cursor, isWhitespaceChar)) return null;
    return {
      kind: "slash-command",
      query: token.slice(1),
      rangeStart: tokenStart,
      rangeEnd: cursor,
    };
  }
  const skillTrigger = detectComposerSkillTrigger(token, tokenStart, cursor);
  if (skillTrigger !== undefined) return skillTrigger;
  const pathTrigger = detectComposerPathTrigger(token, tokenStart, cursor);
  if (pathTrigger !== null) return pathTrigger;
  // A mid-word `@` in the current token is an email-like token, never the start of a mention.
  if (token.includes("@")) return null;
  return detectComposerMultiWordPathTrigger(text, cursor, isWhitespaceChar);
}

/** Sending trims the message, so a trigger after only whitespace still starts it. */
export function isTriggerAtPromptStart(
  text: string,
  rangeStart: number | Pick<ComposerTrigger, "rangeStart">,
): boolean {
  const start = typeof rangeStart === "number" ? rangeStart : rangeStart.rangeStart;
  return text.slice(0, start).trim() === "";
}
