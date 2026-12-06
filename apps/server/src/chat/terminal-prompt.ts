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
const METADATA = /^(Build|Plan)\s+·\s+\S/;
// oxlint-disable-next-line no-control-regex -- the message is exactly the bytes a TUI interprets
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * Recognises the OpenCode 2.4 composer from the text Corral's headless terminal holds. The live
 * 2.4.2 probe draws its TUI in the alternate buffer, so the buffer type is not a refusal; the
 * positive geometry is: a `ctrl+p commands` footer, its immediately preceding `╹▀` border, a
 * contiguous `┃` gutter block above it, the cursor on an input row of that block, and the one
 * metadata row (`Build`/`Plan` · model) directly above the border. Anything else is `unknown`,
 * never an empty prompt.
 */
export function classifyTerminalPrompt(screen: TerminalScreen): TerminalPromptState {
  const text = screen.lines.join("\n");
  if (text === "") return { state: "unknown", detail: "the screen is empty" };
  if (/Connection lost|Reconnecting to the server/.test(text))
    return { state: "unknown", detail: "the terminal is reconnecting" };
  if (/Search sessions|all projects ctrl\+a/.test(text))
    return { state: "unknown", detail: "a terminal dialog is open" };
  const footer = screen.lines.findLastIndex((line) => line.includes(COMPOSER_FOOTER));
  if (footer < 0) return { state: "unknown", detail: "the composer footer is not visible" };
  const border = footer - 1;
  if (border < 0 || !screen.lines[border]?.trimStart().startsWith("╹"))
    return { state: "unknown", detail: "the composer border is not directly above the footer" };
  if (!screen.lines[border]?.includes("▀"))
    return { state: "unknown", detail: "the composer border is not visible" };
  const block: number[] = [];
  for (let row = border - 1; row >= 0 && screen.lines[row]?.trimStart().startsWith("┃"); row -= 1)
    block.unshift(row);
  if (block.length < 2)
    return { state: "unknown", detail: "the composer block is too small to be OpenCode's" };
  const metadataRow = block.at(-1)!;
  const metadata = screen.lines[metadataRow]?.trimStart().slice(1).trim() ?? "";
  const hasMetadata = METADATA.test(metadata);
  const inputRows = hasMetadata ? block.slice(0, -1) : block;
  if (!inputRows.includes(screen.cursor.y))
    return { state: "unknown", detail: "the cursor is not on a composer input row" };
  const content: string[] = [];
  for (const row of inputRows) {
    const value = screen.lines[row]?.trimStart().slice(1).trim() ?? "";
    if (value !== "") content.push(value);
  }
  return content.length === 0
    ? { state: "empty", detail: "" }
    : { state: "draft", detail: content.join("\n") };
}

const EXIT_WORDS = new Set(["exit", "quit", ":q", ":quit", ":exit"]);
const EXIT_COMMANDS = new Set(["/exit", "/quit", "/q"]);

/**
 * Why this chat text may not be typed into the TUI, or undefined when it is ordinary text. The
 * TUI interprets exit words and slash commands itself, and every control byte can clear input,
 * open a dialog, interrupt or exit; none of those may be written as message text.
 */
export function terminalChatTextRefusal(text: string): string | undefined {
  const word = text.trim().toLowerCase();
  if (EXIT_WORDS.has(word) || EXIT_COMMANDS.has(word))
    return "exit commands are not sent from chat; use the terminal";
  if (word.startsWith("/")) return "slash commands are not sent from chat; use the terminal";
  if (CONTROL.test(text)) return "control characters are not sent from chat; use the terminal";
  return undefined;
}
