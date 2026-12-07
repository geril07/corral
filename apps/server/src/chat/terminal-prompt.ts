import type { TerminalScreen } from "../terminals/headless-terminal.ts";

/** Where a recognized composer's input area is, in screen cells. */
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
 * not recognise could put the message somewhere else entirely. `rows` and `firstRow` are the input
 * rows the text was read from, so an echo check can look at every visible row rather than one line.
 */
export type TerminalPromptState =
  | {
      state: "empty";
      detail: "";
      rows: readonly string[];
      firstRow: number;
      composer: TerminalComposerGeometry;
    }
  | {
      state: "draft";
      detail: string;
      rows: readonly string[];
      firstRow: number;
      composer: TerminalComposerGeometry;
    }
  | { state: "unknown"; detail: string };

const COMPOSER_FOOTER = "ctrl+p commands";
const METADATA = /^(?:Build|Plan)\s+·\s+\S/;
/**
 * How tall a recognized composer may grow. OpenCode caps the input rows it draws; a taller `┃`
 * block is some other box that shares the gutter, not the input area.
 */
const MAX_COMPOSER_ROWS = 12;
/** A chat message longer than this is refused before any byte. Ovis uses the same ceiling. */
export const TERMINAL_CHAT_MAX_CHARS = 20_000;
/** What OpenCode substitutes for a paste too long to lay out row by row. */
const PASTE_PLACEHOLDER = /^\[Pasted (?:~(\d+) lines?|text)\]$/;
const LINE_BREAK = /\r\n|\r|\n/;
// oxlint-disable-next-line no-control-regex -- the message is exactly the bytes a TUI interprets
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

/**
 * Recognises the OpenCode 2.4 composer from the text Corral's headless terminal holds. The live
 * 2.4.2 probe draws its TUI in the alternate buffer, so the buffer type is not a refusal; the
 * positive geometry is: a `ctrl+p commands` footer, its immediately preceding `╹▀` border, a
 * contiguous `┃` gutter block above it, the cursor on an input row of that block, and the
 * `Build`/`Plan` metadata row directly above the border. The metadata is required: without it the
 * screen cannot distinguish the composer from another block. Even a recognized screen cannot prove
 * the absence of hidden editor state, so a send only types into a composer whose input rows are
 * blank. A multiline message is one where those input rows hold text; they are joined in screen
 * order, because the composer draws a newline and a wrap the same way.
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
  if (inputRows.length > MAX_COMPOSER_ROWS)
    return { state: "unknown", detail: "the composer block is taller than a composer" };
  if (!inputRows.includes(screen.cursor.y))
    return { state: "unknown", detail: "the cursor is not on a composer input row" };
  if (screen.cursor.x < contentStart || screen.cursor.x > contentEnd + 1)
    return { state: "unknown", detail: "the cursor is outside the composer's input area" };
  const rows: string[] = [];
  for (const row of inputRows) {
    const line = screen.lines[row] ?? "";
    if (leadingSpaces(line) !== gutter || line[gutter] !== "┃")
      return { state: "unknown", detail: "a composer row is detached from its gutter" };
    if (line.slice(contentEnd + 1).trim() !== "")
      return { state: "unknown", detail: "text extends past the composer border" };
    rows.push(line.slice(contentStart, contentEnd + 1).trimEnd());
  }
  const composer = { contentStart, contentEnd, cursorRow: screen.cursor.y };
  const firstRow = inputRows[0]!;
  // Blank rows above and below the draft are padding the TUI draws, not part of the text.
  const firstText = rows.findIndex((row) => row.trim() !== "");
  const lastText = rows.findLastIndex((row) => row.trim() !== "");
  if (firstText >= 0) {
    const detailRows = rows.slice(firstText, lastText + 1);
    const cursorIndex = screen.cursor.y - firstRow;
    const cursorLine = screen.lines[screen.cursor.y] ?? "";
    if (cursorIndex >= firstText && cursorIndex <= lastText) {
      // Text right of the cursor belongs to the draft; otherwise the cursor row's own text is what
      // was typed, trailing spaces included.
      const right = cursorLine.slice(screen.cursor.x, contentEnd + 1);
      detailRows[cursorIndex - firstText] =
        right.trim() === ""
          ? cursorLine.slice(contentStart, Math.max(screen.cursor.x, contentStart))
          : rows[cursorIndex]!;
    }
    return { state: "draft", detail: detailRows.join("\n"), rows, firstRow, composer };
  }
  if (screen.cursor.x === contentStart)
    return { state: "empty", detail: "", rows, firstRow, composer };
  // Whitespace is the user's input, even though it has no visible glyph: an advanced cursor is
  // never treated as proof of an empty composer.
  const cursorLine = screen.lines[screen.cursor.y] ?? "";
  return {
    state: "draft",
    detail: cursorLine.slice(contentStart, Math.max(screen.cursor.x, contentStart)),
    rows,
    firstRow,
    composer,
  };
}

/**
 * The composer's text after a plain single-line write, read from the same geometry. Rows after the
 * cursor and other input rows must stay blank, and the cursor must be exactly after the text, so a
 * prefix or a wrapped row can never pass as the message Corral typed.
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

/**
 * Whether the composer now shows the message Corral pasted. A paste is accepted when it is drawn
 * row by row or replaced by OpenCode's placeholder, because the message only ever reaches the TUI
 * through this one serialized write: the question is whether the paste landed, not whether the TUI
 * chose to echo it glyph for glyph. Whitespace is therefore compared away, which tolerates the
 * leading and trailing trim a paste gets, a wrap that adds no newline, and a composer that caps
 * its height and keeps only the last visible rows.
 */
export function composerHoldsText(
  screen: TerminalScreen,
  geometry: TerminalComposerGeometry,
  text: string,
  options: { paste: boolean },
): boolean {
  if (!options.paste) return exactComposerText(screen, geometry, text);
  const prompt = classifyTerminalPrompt(screen);
  if (prompt.state !== "draft") return false;
  if (
    prompt.composer.contentStart !== geometry.contentStart ||
    prompt.composer.contentEnd !== geometry.contentEnd
  )
    return false;
  const cursorIndex = screen.cursor.y - prompt.firstRow;
  if (cursorIndex < 0 || cursorIndex >= prompt.rows.length) return false;
  // Nothing renders below the caret, and nothing may sit to its right on its own row: the whole
  // message was one write, so the cursor is at its last visible cell.
  for (const row of prompt.rows.slice(cursorIndex + 1)) if (row.trim() !== "") return false;
  const cursorLine = screen.lines[screen.cursor.y] ?? "";
  if (cursorLine.slice(screen.cursor.x, geometry.contentEnd + 1).trim() !== "") return false;
  const placeholder = prompt.rows.find((row) => PASTE_PLACEHOLDER.test(row.trim()));
  if (placeholder !== undefined) return placeholderMatches(placeholder.trim(), text);
  const visible = prompt.rows
    .slice(0, cursorIndex + 1)
    .join("")
    .replace(/\s+/g, "");
  return visible !== "" && text.replace(/\s+/g, "").endsWith(visible);
}

/** A TUI may count logical or non-empty pasted lines; a count above ours cannot be this paste. */
function placeholderMatches(placeholder: string, text: string): boolean {
  const match = PASTE_PLACEHOLDER.exec(placeholder);
  if (match === null) return false;
  const shown = match[1];
  if (shown === undefined) return true;
  const count = Number(shown);
  return count >= 1 && count <= text.split(LINE_BREAK).length;
}

/** Whether this message has to arrive as a paste instead of as typed keys. */
export function needsBracketedPaste(text: string, capacity: number): boolean {
  return /[\n\r\t]/.test(text) || displayCells(text) > capacity;
}

/** The text a bracketed paste carries: `\r\n` and `\n` become the `\r` a terminal expects. */
export function normalizePasteText(text: string): string {
  return text.replace(/\r\n?|\n/g, "\r");
}

const EXIT_WORDS = new Set(["exit", "quit", ":q", ":quit", ":exit"]);
const EXIT_COMMANDS = new Set(["/exit", "/quit", "/q"]);

/**
 * Why this chat text may not be typed into the TUI, or undefined when it is ordinary text. The
 * TUI interprets exit words and slash commands itself, and every control byte but a line break and
 * a tab can clear input, open a dialog, interrupt or exit. `ESC` in particular could end a
 * bracketed paste early or start an escape sequence; none of those may be written as message text.
 */
export function terminalChatTextRefusal(text: string): string | undefined {
  const word = text.trim().toLowerCase();
  if (EXIT_WORDS.has(word) || EXIT_COMMANDS.has(word))
    return "exit commands are not sent from chat; use the terminal";
  if (word.startsWith("/")) return "slash commands are not sent from chat; use the terminal";
  if (CONTROL.test(text)) return "control characters are not sent from chat; use the terminal";
  if (Array.from(text).length > TERMINAL_CHAT_MAX_CHARS)
    return "the message is too long to send from chat; use the terminal";
  return undefined;
}

/**
 * Columns the text needs. Every non-ASCII code point is counted as two cells and combining marks
 * as none: an overestimate can only ask for a paste that would have fit, while an underestimate
 * could let the TUI wrap the input and make the echo unverifiable.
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
