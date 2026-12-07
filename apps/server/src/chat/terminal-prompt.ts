import type { TerminalScreen } from "../terminals/headless-terminal.ts";

/** The one-line input area of a recognized composer, in screen columns. */
export interface TerminalComposerGeometry {
  /** First cell the composer's text may occupy. */
  contentStart: number;
  /** Last cell of the composer's input area. */
  contentEnd: number;
  /** The row the cursor was on when the geometry was read. */
  cursorRow: number;
}

/**
 * What the TUI's composer currently holds. A terminal chat send may only type into `empty`; every
 * other answer is a refusal, because a TUI draft is the user's text and a screen this build does
 * not recognise could put the message somewhere else entirely.
 */
export type TerminalPromptState =
  | { state: "empty"; detail: ""; composer: TerminalComposerGeometry }
  | { state: "draft"; detail: string; composer: TerminalComposerGeometry }
  | { state: "unknown"; detail: string };

const COMPOSER_FOOTER = "ctrl+p commands";
const METADATA = /^(?:Build|Plan)\s+·\s+\S/;
// oxlint-disable-next-line no-control-regex -- the message is exactly the bytes a TUI interprets
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * Recognises the OpenCode 2.4 composer from the text Corral's headless terminal holds. The live
 * 2.4.2 probe draws its TUI in the alternate buffer, so the buffer type is not a refusal; the
 * positive geometry is: a `ctrl+p commands` footer, its immediately preceding `╹▀` border, a
 * contiguous `┃` gutter block above it, the cursor on an input row of that block, and the
 * `Build`/`Plan` metadata row directly above the border. The metadata is required: without it the
 * screen cannot distinguish the composer from another block without it. Even a recognized screen
 * cannot prove the absence of hidden editor state. The input width and cursor position come from
 * the same geometry, so a message that cannot fit one visible row is refused before it is typed.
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
  const borderLine = screen.lines[border];
  if (border < 0 || borderLine === undefined)
    return { state: "unknown", detail: "the composer border is not directly above the footer" };
  const gutter = borderLine.length - borderLine.trimStart().length;
  if (borderLine[gutter] !== "╹")
    return { state: "unknown", detail: "the composer border is not directly above the footer" };
  const contentEnd = borderLine.lastIndexOf("▀");
  if (contentEnd <= gutter + 2)
    return { state: "unknown", detail: "the composer border is not wide enough to read" };
  const block: number[] = [];
  for (let row = border - 1; row >= 0; row -= 1) {
    const line = screen.lines[row];
    if (line === undefined || leadingSpaces(line) !== gutter || line[gutter] !== "┃") break;
    block.unshift(row);
  }
  if (block.length < 2)
    return { state: "unknown", detail: "the composer block is too small to be OpenCode's" };
  const metadataRow = block.at(-1)!;
  const metadataLine = screen.lines[metadataRow] ?? "";
  const metadataOffset = metadataLine.slice(gutter + 1).search(/\S/);
  if (metadataOffset < 0)
    return { state: "unknown", detail: "the composer metadata is not visible" };
  const contentStart = gutter + 1 + metadataOffset;
  if (contentStart > contentEnd)
    return { state: "unknown", detail: "the composer metadata is outside its input area" };
  if (!METADATA.test(metadataLine.slice(contentStart, contentEnd + 1)))
    return { state: "unknown", detail: "the composer metadata is not visible" };
  const inputRows = block.slice(0, -1);
  if (!inputRows.includes(screen.cursor.y))
    return { state: "unknown", detail: "the cursor is not on a composer input row" };
  if (screen.cursor.x < contentStart || screen.cursor.x > contentEnd + 1)
    return { state: "unknown", detail: "the cursor is outside the composer's input area" };
  let cursorContent = "";
  for (const row of inputRows) {
    const line = screen.lines[row] ?? "";
    if (leadingSpaces(line) !== gutter || line[gutter] !== "┃")
      return { state: "unknown", detail: "a composer row is detached from its gutter" };
    if (line.slice(contentEnd + 1).trim() !== "")
      return { state: "unknown", detail: "text extends past the composer border" };
    if (row === screen.cursor.y) {
      cursorContent = line.slice(contentStart, screen.cursor.x);
      if (line.slice(screen.cursor.x, contentEnd + 1).trim() !== "")
        return {
          state: "draft",
          detail: line.slice(contentStart, contentEnd + 1).trimEnd(),
          composer: { contentStart, contentEnd, cursorRow: screen.cursor.y },
        };
    } else if (line.slice(contentStart, contentEnd + 1).trim() !== "")
      return { state: "unknown", detail: "the composer holds input on more than one row" };
  }
  if (cursorContent.trim() === "" && screen.cursor.x === contentStart)
    return {
      state: "empty",
      detail: "",
      composer: { contentStart, contentEnd, cursorRow: screen.cursor.y },
    };
  if (cursorContent.trim() === "" && screen.cursor.x > contentStart)
    // Whitespace is the user's input, even though it has no visible glyph: an advanced cursor is
    // never treated as proof of an empty composer.
    return {
      state: "draft",
      detail: cursorContent,
      composer: { contentStart, contentEnd, cursorRow: screen.cursor.y },
    };
  if (cursorContent === "")
    return { state: "unknown", detail: "the cursor is not after the composer's text" };
  return {
    state: "draft",
    detail: cursorContent,
    composer: { contentStart, contentEnd, cursorRow: screen.cursor.y },
  };
}

/**
 * The composer's text after our write, read from the same geometry. Rows after the cursor and
 * other input rows must stay blank, and the cursor must be exactly after the text, so a prefix or
 * a wrapped row can never pass as the message Corral typed.
 */
export function exactComposerText(
  screen: TerminalScreen,
  geometry: TerminalComposerGeometry,
  text: string,
): boolean {
  const prompt = classifyTerminalPrompt(screen);
  return (
    prompt.state === "draft" &&
    prompt.detail === text &&
    prompt.composer.contentStart === geometry.contentStart &&
    prompt.composer.contentEnd === geometry.contentEnd &&
    prompt.composer.cursorRow === geometry.cursorRow &&
    (screen.lines[geometry.cursorRow] ?? "").slice(geometry.contentStart).trimEnd() ===
      text.trimEnd() &&
    screen.cursor.x === geometry.contentStart + displayCells(text)
  );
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

/**
 * Columns the text needs. Every non-ASCII code point is counted as two cells and combining marks
 * as none: an overestimate can only refuse a message that might have fit, while an underestimate
 * could let the TUI wrap the input and make the exact echo unverifiable.
 */
export function displayCells(text: string): number {
  let cells = 0;
  for (const character of text) {
    const code = character.codePointAt(0)!;
    if (code >= 0x300 && code <= 0x36f) continue;
    cells += code < 0x7f ? 1 : 2;
  }
  return cells;
}

function leadingSpaces(line: string): number {
  return line.length - line.trimStart().length;
}
