// Pure `$skill` mention and leading `/command` parser shared by all chat drivers.
// Currency-amount and trailing-punctuation rules match `apps/web/src/common/composer-inline-tokens.ts`
// (adapted from T3 Code, MIT License) so client chips and server dispatch agree on every token.

const SCRIPT_PUNCTUATION = /(?=[　-〿＀-￯،؛؟۔])[\p{P}\p{S}]/u;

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
export const SKILL_MENTION_PATTERN = new RegExp(
  `${SKILL_MENTION_SOURCE}${SKILL_TRAILING_BOUNDARY}`,
  "gu",
);

const LEADING_HANDOFF_PREFIX = /^\s*<chat-history-summary>[\s\S]*?<\/chat-history-summary>\s*/;
const LEADING_SLASH_COMMAND_PATTERN = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/;

export interface SkillMention {
  readonly name: string;
  readonly start: number;
  readonly end: number;
}

export interface LeadingSlashCommand {
  readonly name: string;
  readonly args: string;
}

export function isCurrencyAmountText(afterDollar: string): boolean {
  return CURRENCY_AMOUNT_PATTERN.test(afterDollar);
}

/** Offset after any leading `<chat-history-summary>…</chat-history-summary>` handoff wrapper. */
export function handoffEndOffset(text: string): number {
  const match = LEADING_HANDOFF_PREFIX.exec(text);
  return match === null ? 0 : match[0].length;
}

/** Collects valid `$name` mentions at or after `mentionsFrom`. */
export function collectSkillMentions(text: string, mentionsFrom = 0): SkillMention[] {
  if (!text.includes("$")) return [];
  const mentions: SkillMention[] = [];
  for (const match of text.matchAll(SKILL_MENTION_PATTERN)) {
    const prefix = match[1] ?? "";
    const name = match[2] ?? "";
    const start = (match.index ?? 0) + prefix.length;
    if (!name || start < mentionsFrom || isCurrencyAmountText(name)) continue;
    mentions.push({ name, start, end: (match.index ?? 0) + match[0].length });
  }
  return mentions;
}

export function hasSkillMention(text: string, mentionsFrom = 0): boolean {
  return collectSkillMentions(text, mentionsFrom).length > 0;
}

/** Parses a leading `/command [args]` from trimmed text; returns `undefined` for ordinary prompts. */
export function parseLeadingSlashCommand(text: string): LeadingSlashCommand | undefined {
  const trimmed = text.trim();
  const match = LEADING_SLASH_COMMAND_PATTERN.exec(trimmed);
  if (match === null) return undefined;
  const name = match[1];
  if (!name) return undefined;
  return { name, args: match[2]?.trim() ?? "" };
}
