/*
 * Pure ranking and filtering for composer `/` commands and `$` skills.
 * Adapted from T3 Code (MIT License): packages/shared/src/searchRanking.ts,
 * apps/web/src/components/chat/composerSlashCommandSearch.ts, and
 * apps/web/src/providerSkillSearch.ts.
 */
import type { AgentCommandItem, AgentSkillItem } from "@corral/protocol/chat";

interface MatchScore {
  readonly tier: number;
  readonly detail: number;
}

interface RankedEntry<T> {
  readonly item: T;
  readonly score: MatchScore;
  readonly tieBreaker: string;
}

const BOUNDARY_MARKERS = ["-", "_", "/", " ", ":"] as const;

function compareScores(left: MatchScore, right: MatchScore): number {
  return left.tier !== right.tier ? left.tier - right.tier : left.detail - right.detail;
}

function minScore(scores: readonly (MatchScore | null)[]): MatchScore | null {
  let best: MatchScore | null = null;
  for (const score of scores) {
    if (score === null) continue;
    if (best === null || compareScores(score, best) < 0) best = score;
  }
  return best;
}

function normalizeQuery(input: string, trimLeading: RegExp): string {
  const trimmed = input.trim();
  if (trimmed === "") return "";
  return trimmed.replace(trimLeading, "").normalize("NFC").toLowerCase();
}

function lengthPenalty(value: string, query: string): number {
  return Math.min(64, Math.max(0, value.length - query.length));
}

function findBoundaryIndex(value: string, query: string): number | null {
  let best: number | null = null;
  for (const marker of BOUNDARY_MARKERS) {
    const index = value.indexOf(`${marker}${query}`);
    if (index === -1) continue;
    const matchIndex = index + marker.length;
    if (best === null || matchIndex < best) best = matchIndex;
  }
  return best;
}

function scoreSubsequence(value: string, query: string): number | null {
  let queryIndex = 0;
  let queryCode = query.codePointAt(0);
  let firstIndex = -1;
  let previousIndex = -1;
  let gapPenalty = 0;

  for (let valueIndex = 0; valueIndex < value.length;) {
    const valueCode = value.codePointAt(valueIndex)!;
    const step = valueCode > 0xffff ? 2 : 1;
    if (valueCode === queryCode) {
      if (firstIndex === -1) firstIndex = valueIndex;
      if (previousIndex !== -1) gapPenalty += valueIndex - previousIndex - 1;
      previousIndex = valueIndex + step - 1;
      queryIndex += step;
      if (queryIndex >= query.length) {
        const spanPenalty = previousIndex - firstIndex + 1 - query.length;
        return firstIndex * 2 + gapPenalty * 3 + spanPenalty + lengthPenalty(value, query);
      }
      queryCode = query.codePointAt(queryIndex);
    }
    valueIndex += step;
  }
  return null;
}

function scoreField(
  rawValue: string | undefined,
  query: string,
  tiers: {
    readonly exact: number;
    readonly prefix: number;
    readonly boundary?: number;
    readonly includes: number;
    readonly fuzzy?: number;
  },
): MatchScore | null {
  if (rawValue === undefined || rawValue === "" || query === "") return null;
  const value = rawValue.normalize("NFC").toLowerCase();
  if (value === query) return { tier: tiers.exact, detail: 0 };
  const penalty = lengthPenalty(value, query);
  if (value.startsWith(query)) return { tier: tiers.prefix, detail: penalty };
  if (tiers.boundary !== undefined) {
    const boundary = findBoundaryIndex(value, query);
    if (boundary !== null) return { tier: tiers.boundary, detail: boundary * 2 + penalty };
  }
  const includes = value.indexOf(query);
  if (includes !== -1) return { tier: tiers.includes, detail: includes * 2 + penalty };
  if (tiers.fuzzy !== undefined) {
    const fuzzy = scoreSubsequence(value, query);
    if (fuzzy !== null) return { tier: tiers.fuzzy, detail: fuzzy };
  }
  return null;
}

function insertRanked<T>(list: RankedEntry<T>[], entry: RankedEntry<T>): void {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    const current = list[middle]!;
    const delta = compareScores(entry.score, current.score);
    const before =
      delta < 0 || (delta === 0 && entry.tieBreaker.localeCompare(current.tieBreaker) < 0);
    if (before) high = middle;
    else low = middle + 1;
  }
  list.splice(low, 0, entry);
}

function dedupeByName<T extends { readonly name: string }>(items: readonly T[]): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const item of items) {
    if (seen.has(item.name)) continue;
    seen.add(item.name);
    result.push(item);
  }
  return result;
}

export function scoreCommand(command: AgentCommandItem, query: string): MatchScore | null {
  return minScore([
    scoreField(command.name, query, {
      exact: 0,
      prefix: 10,
      boundary: 20,
      includes: 30,
      fuzzy: 100,
    }),
    scoreField(command.description, query, {
      exact: 50,
      prefix: 60,
      boundary: 70,
      includes: 80,
    }),
  ]);
}

export function searchCommands(
  commands: readonly AgentCommandItem[],
  rawQuery: string,
): AgentCommandItem[] {
  const unique = dedupeByName(commands);
  const query = normalizeQuery(rawQuery, /^\/+/);
  if (query === "") return unique;
  const ranked: RankedEntry<AgentCommandItem>[] = [];
  for (const command of unique) {
    const score = scoreCommand(command, query);
    if (score === null) continue;
    insertRanked(ranked, { item: command, score, tieBreaker: command.name.toLowerCase() });
  }
  return ranked.map((entry) => entry.item);
}

export function scoreSkill(skill: AgentSkillItem, query: string): MatchScore | null {
  return minScore([
    scoreField(skill.name, query, {
      exact: 0,
      prefix: 10,
      boundary: 20,
      includes: 30,
      fuzzy: 100,
    }),
    scoreField(skill.displayName, query, {
      exact: 1,
      prefix: 11,
      boundary: 21,
      includes: 31,
      fuzzy: 101,
    }),
    scoreField(skill.description, query, {
      exact: 50,
      prefix: 60,
      boundary: 70,
      includes: 80,
    }),
    scoreField(skill.scope, query, {
      exact: 90,
      prefix: 91,
      includes: 92,
    }),
  ]);
}

export function searchSkills(
  skills: readonly AgentSkillItem[],
  rawQuery: string,
): AgentSkillItem[] {
  const unique = dedupeByName(skills);
  const query = normalizeQuery(rawQuery, /^\p{Sc}+/u);
  if (query === "") return unique;
  const ranked: RankedEntry<AgentSkillItem>[] = [];
  for (const skill of unique) {
    const score = scoreSkill(skill, query);
    if (score === null) continue;
    const display = (skill.displayName ?? skill.name).toLowerCase();
    insertRanked(ranked, {
      item: skill,
      score,
      tieBreaker: `${display}\u0000${skill.name}`,
    });
  }
  return ranked.map((entry) => entry.item);
}
