export interface HighlightSpan {
  readonly start: number;
  readonly end: number;
}

interface TextUnit {
  readonly start: number;
  readonly end: number;
  readonly lower: string;
}

interface LowerCharacter {
  readonly character: string;
  readonly unit: number;
}

function textUnits(text: string): TextUnit[] {
  const units: TextUnit[] = [];
  let offset = 0;
  for (const character of text) {
    const start = offset;
    offset += character.length;
    units.push({ start, end: offset, lower: character.toLowerCase() });
  }
  return units;
}

/**
 * Greedy case-insensitive subsequence match per query term, returned as UTF-16 spans in `text`.
 * Matching runs over code-point units and their lowercased forms, so a non-BMP character or a
 * length-changing fold (`İ` -> `i` + combining dot) maps back to the whole unit instead of
 * splitting a surrogate pair or an expanded fold.
 */
export function matchHighlightSpans(text: string, query: string): HighlightSpan[] {
  const normalized = query.trim().replace(/^@/, "").replace(/^\.\//, "").replace(/^\//, "");
  if (normalized === "") return [];
  const units = textUnits(text);
  // Code-point units are the match domain: `Array.from` splits a surrogate pair into one unit
  // while keeping a multi-code-point lower fold attached to its original span below.
  const lowered: LowerCharacter[] = units.flatMap((unit, unitIndex) =>
    Array.from(unit.lower).map((character) => ({ character, unit: unitIndex })),
  );
  const matched = new Set<number>();
  for (const term of normalized.split(/\s+/)) {
    const termCharacters = Array.from(term.toLowerCase());
    if (termCharacters.length === 0) continue;
    let cursor = 0;
    const positions: number[] = [];
    for (const character of termCharacters) {
      let next = -1;
      for (let index = cursor; index < lowered.length; index += 1) {
        if (lowered[index]!.character === character) {
          next = index;
          break;
        }
      }
      if (next < 0) {
        positions.length = 0;
        break;
      }
      positions.push(next);
      cursor = next + 1;
    }
    if (positions.length !== termCharacters.length) continue;
    for (const position of positions) {
      const lower = lowered[position];
      if (lower !== undefined) matched.add(lower.unit);
    }
  }
  const spans: HighlightSpan[] = [];
  let runStart: number | undefined;
  let runEnd = 0;
  for (const unitIndex of [...matched].toSorted((left, right) => left - right)) {
    const unit = units[unitIndex];
    if (unit === undefined) continue;
    if (runStart !== undefined && unit.start === runEnd) {
      runEnd = unit.end;
      continue;
    }
    if (runStart !== undefined) spans.push({ start: runStart, end: runEnd });
    runStart = unit.start;
    runEnd = unit.end;
  }
  if (runStart !== undefined) spans.push({ start: runStart, end: runEnd });
  return spans;
}
