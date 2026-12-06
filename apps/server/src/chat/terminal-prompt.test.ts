import { expect, test } from "vite-plus/test";
import type { TerminalScreen } from "../terminals/headless-terminal.ts";
import { classifyTerminalPrompt, terminalChatTextRefusal } from "./terminal-prompt.ts";

function screen(lines: string[], cursor: { x: number; y: number }): TerminalScreen {
  return { cols: 80, rows: lines.length, lines, cursor, alternate: false };
}

const COMPOSER = [
  "fake opencode ready",
  "Build · fake",
  "┃",
  "┃",
  "╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
  " ctrl+p commands",
];

test("an empty OpenCode composer is the only screen a chat send may type into", () => {
  expect(classifyTerminalPrompt(screen(COMPOSER, { x: 2, y: 2 }))).toEqual({
    state: "empty",
    detail: "",
  });
});

test("a TUI draft is reported with its text and never treated as empty", () => {
  const lines = [...COMPOSER];
  lines[2] = "┃ keep this";
  expect(classifyTerminalPrompt(screen(lines, { x: 10, y: 2 }))).toMatchObject({
    state: "draft",
    detail: "keep this",
  });
});

test("a dialog, a reconnect banner or an unreadable grid is unknown, not empty", () => {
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
  expect(classifyTerminalPrompt(screen(["hello world"], { x: 0, y: 0 }))).toMatchObject({
    state: "unknown",
  });
});

test("the cursor outside the composer block is unknown even when the block is drawn", () => {
  expect(classifyTerminalPrompt(screen(COMPOSER, { x: 2, y: 0 }))).toMatchObject({
    state: "unknown",
  });
});

test("exit words and slash commands are refused before anything reaches the TUI", () => {
  for (const text of ["exit", " quit ", ":q", ":quit", "/exit", "/new", "/sessions"])
    expect(terminalChatTextRefusal(text)).toBeDefined();
  expect(terminalChatTextRefusal("explain the exit status")).toBeUndefined();
  expect(terminalChatTextRefusal("open /etc/hosts")).toBeUndefined();
});
