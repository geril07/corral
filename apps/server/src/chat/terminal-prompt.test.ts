import { readFileSync } from "node:fs";
import { expect, test } from "vite-plus/test";
import { HeadlessTerminal, type TerminalScreen } from "../terminals/headless-terminal.ts";
import {
  classifyTerminalPrompt,
  displayCells,
  exactComposerText,
  terminalChatTextRefusal,
} from "./terminal-prompt.ts";

function screen(lines: string[], cursor: { x: number; y: number }): TerminalScreen {
  return { cols: 80, rows: lines.length, lines, cursor, alternate: false };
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

test("an empty OpenCode composer carries the geometry its send may use", () => {
  expect(classifyTerminalPrompt(screen(COMPOSER, { x: 5, y: 2 }))).toEqual({
    state: "empty",
    detail: "",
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

test("only the exact text at the composer's cursor passes the echo check", () => {
  const geometry = { contentStart: 5, contentEnd: 19, cursorRow: 2 };
  const typed = [...COMPOSER];
  typed[2] = "  ┃  hello";
  expect(exactComposerText(screen(typed, { x: 10, y: 2 }), geometry, "hello")).toBe(true);
  expect(exactComposerText(screen(typed, { x: 8, y: 2 }), geometry, "hello")).toBe(false);
  expect(exactComposerText(screen(typed, { x: 10, y: 2 }), geometry, "hell")).toBe(false);
  const wrapped = [...COMPOSER];
  wrapped[2] = "  ┃  hello";
  wrapped[3] = "  ┃";
  wrapped.splice(4, 0, "  ┃  world");
  expect(classifyTerminalPrompt(screen(wrapped, { x: 10, y: 2 }))).toMatchObject({
    state: "unknown",
  });
});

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
 * through Corral's own headless terminal is the regression that the previous normal-buffer fake
 * could not catch.
 */
test("recorded 2.4.2 probe bytes classify through the alternate buffer", async () => {
  const empty = await screenOf("raw-guard-send.log");
  expect(empty.alternate).toBe(true);
  expect(classifyTerminalPrompt(empty)).toEqual({
    state: "empty",
    detail: "",
    composer: { contentStart: 5, contentEnd: 95, cursorRow: 39 },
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

test("exit words, slash commands and every control character are refused before a byte", () => {
  for (const text of ["exit", " quit ", ":q", ":quit", "/exit", "/new", "/sessions"])
    expect(terminalChatTextRefusal(text)).toBeDefined();
  for (const text of ["a\u0003b", "a\u0004b", "a\u001bb", "a\tb", "a\u007fb", "a\nb"])
    expect(terminalChatTextRefusal(text)).toBeDefined();
  expect(terminalChatTextRefusal("explain the exit status")).toBeUndefined();
  expect(terminalChatTextRefusal("open /etc/hosts")).toBeUndefined();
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
