import { readFileSync } from "node:fs";
import { expect, test } from "vite-plus/test";
import { HeadlessTerminal, type TerminalScreen } from "../terminals/headless-terminal.ts";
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

/** The real TUI's last block row is metadata, directly above the border. */
const WITH_METADATA = [
  "fake opencode ready",
  "┃",
  "┃",
  "┃  Build · Probe Fake",
  "╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
  " ctrl+p commands",
];

test("an empty OpenCode composer is the only screen a chat send may type into", () => {
  expect(classifyTerminalPrompt(screen(COMPOSER, { x: 2, y: 2 }))).toEqual({
    state: "empty",
    detail: "",
  });
  expect(classifyTerminalPrompt(screen(WITH_METADATA, { x: 2, y: 1 }))).toEqual({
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
  const chrome = [...WITH_METADATA];
  chrome[1] = "┃ Build · test matrix";
  expect(classifyTerminalPrompt(screen(chrome, { x: 8, y: 1 }))).toMatchObject({
    state: "draft",
    detail: "Build · test matrix",
  });
});

test("the cursor on the metadata row or outside the composer is unknown", () => {
  expect(classifyTerminalPrompt(screen(WITH_METADATA, { x: 8, y: 3 }))).toMatchObject({
    state: "unknown",
  });
  expect(classifyTerminalPrompt(screen(COMPOSER, { x: 2, y: 0 }))).toMatchObject({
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
  expect(classifyTerminalPrompt(empty)).toEqual({ state: "empty", detail: "" });

  const draft = await screenOf("raw-guard-draft.log");
  expect(draft.alternate).toBe(true);
  expect(classifyTerminalPrompt(draft)).toMatchObject({
    state: "draft",
    detail: "USER_DRAFT_1796551942",
  });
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
