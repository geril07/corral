import type { TerminalScreen } from "../terminals/headless-terminal.ts";

/**
 * What the TUI's composer currently holds. A terminal chat send may only type into `empty`; every
 * other answer is a refusal, because a TUI draft is the user's text and a screen this build does
 * not recognise could put the message somewhere else entirely.
 */
export type TerminalPromptState =
  | { state: "empty"; detail: "" }
  | { state: "draft"; detail: string }
  | { state: "unknown"; detail: string };

const COMPOSER_FOOTER = "ctrl+p commands";
const CHROME = /^(Build|Plan)\s+·\s+/;

/**
 * Recognises the OpenCode 2.4 composer from the text Corral's headless terminal holds. The
 * geometry is taken from the live 2.4.2 probe: a `┃` gutter block ending in a `╹▀` border, a
 * `ctrl+p commands` footer, and the cursor inside the block. It deliberately fails closed: an
 * overlay, a dialog, a reconnect banner or any other shape is `unknown`, never an empty prompt.
 */
export function classifyTerminalPrompt(screen: TerminalScreen): TerminalPromptState {
  if (screen.alternate)
    return { state: "unknown", detail: "the terminal is in a full-screen view" };
  const text = screen.lines.join("\n");
  if (text === "") return { state: "unknown", detail: "the screen is empty" };
  if (/Connection lost|Reconnecting to the server/.test(text))
    return { state: "unknown", detail: "the terminal is reconnecting" };
  if (/Search sessions|all projects ctrl\+a/.test(text))
    return { state: "unknown", detail: "a terminal dialog is open" };
  const footer = screen.lines.findLastIndex((line) => line.includes(COMPOSER_FOOTER));
  if (footer < 0) return { state: "unknown", detail: "the composer footer is not visible" };
  const border = screen.lines.findLastIndex(
    (line, index) => index < footer && line.trimStart().startsWith("╹") && line.includes("▀"),
  );
  if (border < 0) return { state: "unknown", detail: "the composer border is not visible" };
  const block: number[] = [];
  for (let row = border - 1; row >= 0 && screen.lines[row]?.trimStart().startsWith("┃"); row -= 1)
    block.unshift(row);
  if (block.length < 2)
    return { state: "unknown", detail: "the composer block is too small to be OpenCode's" };
  const first = block[0]!;
  const last = block.at(-1)!;
  if (screen.cursor.y < first || screen.cursor.y > last)
    return { state: "unknown", detail: "the cursor is outside the composer" };
  const content: string[] = [];
  for (const row of block) {
    const line = screen.lines[row] ?? "";
    const value = line.trimStart().slice(1).trim();
    if (value === "" || CHROME.test(value)) continue;
    content.push(value);
  }
  return content.length === 0
    ? { state: "empty", detail: "" }
    : { state: "draft", detail: content.join("\n") };
}

const EXIT_WORDS = new Set(["exit", "quit", ":q", ":quit", ":exit"]);
const EXIT_COMMANDS = new Set(["/exit", "/quit", "/q"]);

/**
 * Why this chat text may not be typed into the TUI, or undefined when it is ordinary text. The
 * TUI interprets exit words and slash commands itself; typing one and pressing Enter would exit or
 * navigate the very process this view is meant to keep alive.
 */
export function terminalChatTextRefusal(text: string): string | undefined {
  const word = text.trim().toLowerCase();
  if (EXIT_WORDS.has(word) || EXIT_COMMANDS.has(word))
    return "exit commands are not sent from chat; use the terminal";
  if (word.startsWith("/")) return "slash commands are not sent from chat; use the terminal";
  return undefined;
}
