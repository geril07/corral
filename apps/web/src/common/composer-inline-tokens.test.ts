import { describe, expect, test } from "vite-plus/test";
import {
  collectComposerInlineTokens,
  formatComposerContextHref,
  parseComposerContextHref,
  serializeComposerFileLink,
  serializeComposerSegments,
  tokenizeComposerText,
} from "./composer-inline-tokens.ts";

describe("serializeComposerFileLink", () => {
  test("formats relative paths with basename label and encoded destination", () => {
    expect(serializeComposerFileLink("src/app.ts")).toBe("[app.ts](src/app.ts)");
    expect(serializeComposerFileLink("docs/my notes.md")).toBe("[my notes.md](docs/my%20notes.md)");
    expect(serializeComposerFileLink("src/routes/(group)/[id].tsx")).toBe(
      "[&#91;id&#93;.tsx](src/routes/%28group%29/%5Bid%5D.tsx)",
    );
  });

  test("prefixes extensionless names and scheme-like paths with ./ so they round-trip cleanly", () => {
    const makefile = serializeComposerFileLink("Makefile");
    expect(makefile).toBe("[Makefile](./Makefile)");
    expect(collectComposerInlineTokens(makefile)).toEqual([
      {
        type: "file",
        path: "Makefile",
        label: "Makefile",
        source: "[Makefile](./Makefile)",
        start: 0,
        end: makefile.length,
      },
    ]);

    const schemeLike = serializeComposerFileLink("foo:bar/baz.ts");
    expect(schemeLike).toBe("[baz.ts](./foo:bar/baz.ts)");
    expect(collectComposerInlineTokens(schemeLike)).toMatchObject([
      { type: "file", path: "foo:bar/baz.ts", label: "baz.ts", source: schemeLike },
    ]);
  });

  test("preserves an author-written ./ prefix when not synthetic", () => {
    const text = "Open [app.ts](./src/app.ts)";
    expect(collectComposerInlineTokens(text)).toEqual([
      {
        type: "file",
        path: "./src/app.ts",
        label: "app.ts",
        source: "[app.ts](./src/app.ts)",
        start: 5,
        end: text.length,
      },
    ]);
  });
});

describe("collectComposerInlineTokens", () => {
  test("recognizes file mentions only when label matches destination basename", () => {
    const text = [
      "Valid [app.ts](src/app.ts) and [&#91;id&#93;.tsx](src/%5Bid%5D.tsx).",
      "Mismatch [the file](src/app.ts).",
      "External [docs](https://example.com/docs) and [docs.md](https://example.com/docs.md).",
      "Protocol-relative [app.ts](//evil.example/app.ts).",
      "Encoded protocol-relative [app.ts](%2f%2fevil.example/app.ts).",
      "Wrapped ([index.ts](src/index.ts)) and trailing [utils.ts](src/utils.ts), done.",
    ].join("\n");

    const tokens = collectComposerInlineTokens(text);
    expect(tokens).toMatchObject([
      { type: "file", path: "src/app.ts", label: "app.ts", source: "[app.ts](src/app.ts)" },
      {
        type: "file",
        path: "src/[id].tsx",
        label: "[id].tsx",
        source: "[&#91;id&#93;.tsx](src/%5Bid%5D.tsx)",
      },
      { type: "file", path: "src/index.ts", label: "index.ts", source: "[index.ts](src/index.ts)" },
      { type: "file", path: "src/utils.ts", label: "utils.ts", source: "[utils.ts](src/utils.ts)" },
    ]);
    expect(serializeComposerSegments(tokenizeComposerText(text))).toBe(text);
  });

  test("matches active $skill mentions and ignores unknown names and currency amounts", () => {
    const skills = new Set(["review", "git:commit", "deploy-prod"]);
    const text =
      "Use $review, ($git:commit) and $deploy-prod. Ignore $unknown, $5, $10k, $1,000+, $20/month, $50-100k, $40mn.";

    const tokens = collectComposerInlineTokens(text, { skills });
    expect(tokens).toMatchObject([
      { type: "skill", name: "review", source: "$review" },
      { type: "skill", name: "git:commit", source: "$git:commit" },
      { type: "skill", name: "deploy-prod", source: "$deploy-prod" },
    ]);
    expect(serializeComposerSegments(tokenizeComposerText(text, { skills }))).toBe(text);
  });

  test("keeps trailing $skill unchipped only when excludeTrailingSkill is set", () => {
    const skills = new Set(["review"]);
    expect(collectComposerInlineTokens("Run $review", { skills })).toMatchObject([
      { type: "skill", name: "review", source: "$review" },
    ]);
    expect(
      collectComposerInlineTokens("Run $review", { skills, excludeTrailingSkill: true }),
    ).toEqual([]);
    expect(
      collectComposerInlineTokens("Run $review ", { skills, excludeTrailingSkill: true }),
    ).toMatchObject([{ type: "skill", name: "review", source: "$review" }]);
  });

  test("round-trips multiline text, blank lines, whitespace, and literal Markdown punctuation", () => {
    const skills = new Set(["review"]);
    const text = [
      "  # Heading stays literal",
      "",
      "---",
      "```ts",
      "const x = '**bold**'; // [app.ts](src/app.ts)",
      "```",
      "Trailing spaces   ",
      "$review  ",
    ].join("\n");

    const segments = tokenizeComposerText(text, { skills });
    expect(serializeComposerSegments(segments)).toBe(text);
    expect(segments.filter((segment) => segment.type !== "text")).toMatchObject([
      { type: "file", path: "src/app.ts" },
      { type: "skill", name: "review" },
    ]);
  });

  test("supports extensible corral-context://v1 references when enabled", () => {
    const href = formatComposerContextHref("file", "att_123");
    expect(href).toBe("corral-context://v1/file/att_123");
    expect(parseComposerContextHref(href)).toEqual({ kind: "file", contextId: "att_123" });
    expect(parseComposerContextHref("corral-context://v1/image/img-9")).toEqual({
      kind: "image",
      contextId: "img-9",
    });
    expect(parseComposerContextHref("corral-context://v2/file/att_123")).toBeNull();
    expect(parseComposerContextHref("corral-context://v1/bad/a/b")).toBeNull();

    const text =
      "See ![shot.png](corral-context://v1/image/img_1) and [a.txt](corral-context://v1/file/f_1)";
    expect(collectComposerInlineTokens(text)).toEqual([]);
    expect(collectComposerInlineTokens(text, { includeContextReferences: true })).toMatchObject([
      { type: "context", kind: "image", contextId: "img_1", label: "shot.png", image: true },
      { type: "context", kind: "file", contextId: "f_1", label: "a.txt", image: false },
    ]);
    expect(
      serializeComposerSegments(tokenizeComposerText(text, { includeContextReferences: true })),
    ).toBe(text);
  });
});
