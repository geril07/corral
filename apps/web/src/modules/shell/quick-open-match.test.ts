import { expect, test } from "vite-plus/test";
import { matchHighlightSpans } from "./quick-open-match.ts";

test("highlight spans mark greedily matched query terms in order", () => {
  expect(matchHighlightSpans("app.ts", "app")).toEqual([{ start: 0, end: 3 }]);
  expect(matchHighlightSpans("src/app.ts", "src app")).toEqual([
    { start: 0, end: 3 },
    { start: 4, end: 7 },
  ]);
  expect(matchHighlightSpans("src/app.ts", "@src app")).toEqual([
    { start: 0, end: 3 },
    { start: 4, end: 7 },
  ]);
  expect(matchHighlightSpans("app.ts", "zzz")).toEqual([]);
  expect(matchHighlightSpans("app.ts", "  ")).toEqual([]);
});

test("non-BMP characters and length-changing folds highlight whole code-point units", () => {
  expect(matchHighlightSpans("😀app.ts", "😀")).toEqual([{ start: 0, end: 2 }]);
  expect(matchHighlightSpans("😀app.ts", "app")).toEqual([{ start: 2, end: 5 }]);

  expect(matchHighlightSpans("İcon.ts", "icon")).toEqual([{ start: 0, end: 4 }]);
  expect(matchHighlightSpans("İcon.ts", "İ")).toEqual([{ start: 0, end: 1 }]);
  expect(matchHighlightSpans("İcon.ts", "i")).toEqual([{ start: 0, end: 1 }]);

  const text = "src/İ😀.ts";
  const spans = matchHighlightSpans(text, "İ😀");
  expect(spans).toEqual([{ start: 4, end: 7 }]);
  expect(text.slice(spans[0]!.start, spans[0]!.end)).toBe("İ😀");
});

test("no highlight span splits a surrogate pair", () => {
  const text = "a😀b😀c";
  const boundaries = new Set([0, 1, 3, 4, 6, 7]);
  for (const query of ["a", "b", "c", "😀", "ab", "😀😀", "abc", "a😀c"]) {
    for (const span of matchHighlightSpans(text, query)) {
      expect(boundaries.has(span.start)).toBe(true);
      expect(boundaries.has(span.end)).toBe(true);
    }
  }
});
