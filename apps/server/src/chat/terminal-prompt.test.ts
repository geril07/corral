import { readFileSync } from "node:fs";
import { expect, test } from "vite-plus/test";
import { HeadlessTerminal, type TerminalScreen } from "../terminals/headless-terminal.ts";
import {
  classifyTerminalPrompt,
  composerHoldsText,
  displayCells,
  exactComposerText,
  needsBracketedPaste,
  normalizePasteText,
  TERMINAL_CHAT_MAX_CHARS,
  terminalChatTextRefusal,
} from "./terminal-prompt.ts";

function screen(
  lines: string[],
  cursor: { x: number; y: number },
  bracketedPaste = false,
): TerminalScreen {
  return { cols: 80, rows: lines.length, lines, cursor, alternate: false, bracketedPaste };
}

/** Border from column 2 to column 20, with the input text starting at column 5. */
const COMPOSER = [
  "fake opencode ready",
  "  ┃",
  "  ┃",
  "  ┃",
  "  ┃  Build · fake",
  "  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
  " ctrl+p commands",
];

/** Input area from column 5 to column 40, so a placeholder fits on one row. */
function composerScreen(rows: string[], cursor: { x: number; y: number }): TerminalScreen {
  return screen(
    [
      "fake opencode ready",
      ...rows.map((row) => (row === "" ? "  ┃" : `  ┃  ${row}`)),
      "  ┃  Build · fake",
      `  ╹${"▀".repeat(38)}`,
      " ctrl+p commands",
    ],
    cursor,
  );
}

test("an empty OpenCode composer carries the geometry its send may use", () => {
  expect(classifyTerminalPrompt(screen(COMPOSER, { x: 5, y: 2 }))).toEqual({
    state: "empty",
    detail: "",
    rows: ["", "", ""],
    firstRow: 1,
    composer: { contentStart: 5, contentEnd: 19, cursorRow: 2 },
  });
});

test("whitespace and an advanced cursor are never classified as empty", () => {
  const whitespace = [...COMPOSER];
  whitespace[2] = "  ┃   ";
  expect(classifyTerminalPrompt(screen(whitespace, { x: 6, y: 2 }))).toMatchObject({
    state: "draft",
    detail: " ",
  });
  expect(classifyTerminalPrompt(screen(COMPOSER, { x: 6, y: 2 }))).toMatchObject({
    state: "draft",
  });
});

test("a TUI draft is reported without trimming its text", () => {
  const lines = [...COMPOSER];
  lines[2] = "  ┃  keep this";
  expect(classifyTerminalPrompt(screen(lines, { x: 14, y: 2 }))).toMatchObject({
    state: "draft",
    detail: "keep this",
  });
  const spaces = [...COMPOSER];
  spaces[2] = "  ┃   padded ";
  expect(classifyTerminalPrompt(screen(spaces, { x: 16, y: 2 }))).toMatchObject({
    state: "draft",
    detail: " padded ",
  });
});

test("a multiline composer is a draft whose rows are read in screen order", () => {
  const state = classifyTerminalPrompt(composerScreen(["line one", "line two"], { x: 13, y: 2 }));
  expect(state).toEqual({
    state: "draft",
    detail: "line one\nline two",
    rows: ["line one", "line two"],
    firstRow: 1,
    composer: { contentStart: 5, contentEnd: 40, cursorRow: 2 },
  });
});

test("blank rows around the cursor keep a multiline composer empty", () => {
  expect(classifyTerminalPrompt(composerScreen(["", "", ""], { x: 5, y: 3 }))).toMatchObject({
    state: "empty",
    rows: ["", "", ""],
  });
});

test("a composer block taller than a composer is not the input area", () => {
  const rows = Array.from({ length: 13 }, (_, index) => `row ${index}`);
  expect(classifyTerminalPrompt(composerScreen(rows, { x: 5, y: 13 }))).toMatchObject({
    state: "unknown",
    detail: expect.stringMatching(/taller/),
  });
});

test("visible input to the right of the cursor is never empty or an exact echo", () => {
  const lines = [...COMPOSER];
  lines[2] = "  ┃  keep this";
  const geometry = { contentStart: 5, contentEnd: 19, cursorRow: 2 };
  for (const x of [5, 9]) {
    const current = screen(lines, { x, y: 2 });
    expect(classifyTerminalPrompt(current)).toMatchObject({
      state: "draft",
      detail: "keep this",
    });
    expect(exactComposerText(current, geometry, x === 5 ? "" : "keep")).toBe(false);
  }
});

test("the cursor outside the input row or the composer is unknown", () => {
  expect(classifyTerminalPrompt(screen(COMPOSER, { x: 8, y: 4 }))).toMatchObject({
    state: "unknown",
  });
  expect(classifyTerminalPrompt(screen(COMPOSER, { x: 2, y: 0 }))).toMatchObject({
    state: "unknown",
  });
  expect(classifyTerminalPrompt(screen(COMPOSER, { x: 21, y: 2 }))).toMatchObject({
    state: "unknown",
  });
});

test("a composer without its metadata cannot prove an empty input", () => {
  const lines = [...COMPOSER];
  lines.splice(4, 1);
  expect(classifyTerminalPrompt(screen(lines, { x: 5, y: 2 }))).toMatchObject({
    state: "unknown",
  });
});

test("only the exact text at the composer's cursor passes the single-line echo check", () => {
  const geometry = { contentStart: 5, contentEnd: 19, cursorRow: 2 };
  const typed = [...COMPOSER];
  typed[2] = "  ┃  hello";
  expect(exactComposerText(screen(typed, { x: 10, y: 2 }), geometry, "hello")).toBe(true);
  expect(exactComposerText(screen(typed, { x: 8, y: 2 }), geometry, "hello")).toBe(false);
  expect(exactComposerText(screen(typed, { x: 10, y: 2 }), geometry, "hell")).toBe(false);
  expect(exactComposerText(screen(typed, { x: 10, y: 2 }), geometry, "hello!")).toBe(false);
});

test("a paste holds when it is drawn row by row, wrapped, trimmed or scrolled to its tail", () => {
  expect(holdsPaste(["hello"], "hello", 10, 1)).toBe(true);
  // A wrap adds a row but no newline.
  expect(holdsPaste(["aaaaaaaaaaaaaaaa", "bbbbbbbbbb"], "aaaaaaaaaaaaaaaabbbbbbbbbb", 15, 2)).toBe(
    true,
  );
  // OpenCode trims the ends of a paste.
  expect(holdsPaste(["pasted text"], "  pasted text\n", 16, 1)).toBe(true);
  // A composer that caps its height shows only the tail.
  expect(holdsPaste(["ond line", "third line"], "first line\nsecond line\nthird line", 15, 2)).toBe(
    true,
  );
  // Tab and newline paste as whitespace of any shape.
  expect(holdsPaste(["column    value"], "column\tvalue", 20, 1)).toBe(true);
  // A different message, a prefix, or text right of the caret never passes.
  expect(holdsPaste(["other"], "hello", 10, 1)).toBe(false);
  expect(holdsPaste(["hell"], "hello", 9, 1)).toBe(false);
  expect(holdsPaste(["hello"], "hello", 8, 1)).toBe(false);
  expect(holdsPaste(["", "hello"], "hello", 10, 1)).toBe(false);
});

test("OpenCode's paste placeholder passes only for a paste with that many lines", () => {
  expect(holdsPlaceholder("one\ntwo\nthree", 3)).toBe(true);
  expect(holdsPlaceholder("one\ntwo\nthree", 2)).toBe(true);
  expect(holdsPlaceholder("one\ntwo", 3)).toBe(false);
  expect(holdsPlaceholder("one\ntwo\nthree", 0)).toBe(false);
  expect(
    composerHoldsText(
      composerScreen(["[Pasted text]"], { x: 5 + 13, y: 1 }),
      { contentStart: 5, contentEnd: 40, cursorRow: 1 },
      "some long pasted words",
      { paste: true },
    ),
  ).toBe(true);
});

/** The paste echo check against a composer whose input area starts at column 5. */
function holdsPaste(rows: string[], text: string, x: number, y: number): boolean {
  return composerHoldsText(
    composerScreen(rows, { x, y }),
    { contentStart: 5, contentEnd: 40, cursorRow: 1 },
    text,
    { paste: true },
  );
}

/** The same check against OpenCode's `[Pasted ~N lines]` placeholder. */
function holdsPlaceholder(text: string, count: number): boolean {
  return holdsPaste([`[Pasted ~${count} lines]`], text, 5 + 17, 1);
}

test("a dialog, a reconnect banner, a detached border or an unreadable grid is unknown", () => {
  expect(
    classifyTerminalPrompt(screen(["Search sessions in work", " ctrl+p commands"], { x: 0, y: 0 })),
  ).toMatchObject({ state: "unknown" });
  expect(
    classifyTerminalPrompt(
      screen(["Connection lost", "Reconnecting to the server automatically.", " ctrl+p commands"], {
        x: 0,
        y: 0,
      }),
    ),
  ).toMatchObject({ state: "unknown" });
  expect(
    classifyTerminalPrompt(screen(["a", "┃", "┃", "other", " ctrl+p commands"], { x: 2, y: 1 })),
  ).toMatchObject({ state: "unknown" });
  expect(classifyTerminalPrompt(screen(["hello world"], { x: 0, y: 0 }))).toMatchObject({
    state: "unknown",
  });
});

/**
 * The probe captures enter the alternate buffer and never leave it. Feeding the recorded bytes
 * through Corral's own headless terminal is the regression that a normal-buffer fake could not catch.
 */
test("recorded 2.4.2 probe bytes classify through the alternate buffer", async () => {
  const empty = await screenOf("raw-guard-send.log");
  expect(empty.alternate).toBe(true);
  expect(empty.bracketedPaste).toBe(true);
  expect(classifyTerminalPrompt(empty)).toMatchObject({
    state: "empty",
    detail: "",
    composer: { contentStart: 5, contentEnd: 95 },
  });

  const draft = await screenOf("raw-guard-draft.log");
  expect(draft.alternate).toBe(true);
  expect(classifyTerminalPrompt(draft)).toMatchObject({
    state: "draft",
    detail: "USER_DRAFT_1796551942",
  });
});

test("display width overestimates non-ASCII so a wrapped row cannot pass", () => {
  expect(displayCells("plain")).toBe(5);
  expect(displayCells("é")).toBe(2);
  expect(displayCells("界")).toBe(2);
});

test("a paste is required for line breaks, tabs and text wider than one composer row", () => {
  expect(needsBracketedPaste("short", 20)).toBe(false);
  expect(needsBracketedPaste("line one\nline two", 20)).toBe(true);
  expect(needsBracketedPaste("column\tvalue", 20)).toBe(true);
  expect(needsBracketedPaste("x".repeat(21), 20)).toBe(true);
  expect(needsBracketedPaste("П".repeat(11), 20)).toBe(true);
});

test("a paste carries line breaks as the one byte a terminal expects", () => {
  expect(normalizePasteText("a\r\nb\nc\rd")).toBe("a\rb\rc\rd");
  expect(normalizePasteText("one line")).toBe("one line");
});

test("exit words, slash commands and control characters are refused before a byte", () => {
  for (const text of ["exit", " quit ", ":q", ":quit", "/exit", "/new", "/sessions"])
    expect(terminalChatTextRefusal(text)).toBeDefined();
  for (const text of [
    "a\u0000b",
    "a\u0003b",
    "a\u0004b",
    "a\u0008b",
    "a\u001bb",
    "a\u000bb",
    "a\u000cb",
    "a\u001fb",
    "a\u007fb",
    "a\u0080b",
    "a\u009fb",
  ])
    expect(terminalChatTextRefusal(text)).toBeDefined();
  expect(terminalChatTextRefusal("explain the exit status")).toBeUndefined();
  expect(terminalChatTextRefusal("open /etc/hosts")).toBeUndefined();
  expect(terminalChatTextRefusal("line one\nline two")).toBeUndefined();
  expect(terminalChatTextRefusal("column\tvalue")).toBeUndefined();
  expect(terminalChatTextRefusal("carriage\rreturn")).toBeUndefined();
  expect(terminalChatTextRefusal("x".repeat(TERMINAL_CHAT_MAX_CHARS))).toBeUndefined();
  expect(terminalChatTextRefusal("x".repeat(TERMINAL_CHAT_MAX_CHARS + 1))).toMatch(/too long/);
});

async function screenOf(name: string): Promise<TerminalScreen> {
  const bytes = readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
  const terminal = new HeadlessTerminal({ cols: 140, rows: 45 });
  const done = Promise.withResolvers<void>();
  terminal.write(bytes, done.resolve);
  await done.promise;
  const result = terminal.screen();
  terminal.dispose();
  return result;
}
