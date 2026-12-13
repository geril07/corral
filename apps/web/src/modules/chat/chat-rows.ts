import type { ChatItem, ChatToolCall, ChatTurnState } from "@corral/protocol/chat";

/**
 * One timeline row. A turn folds into one line: the action it is running while live, `Worked`
 * once it settles. Inside the fold the work is a flat chronology — every call and every reasoning
 * block keeps its own row, even identical calls in a row — so the first disclosure shows what
 * happened and the second a chosen call's result. The projection is T3's
 * (`MessagesTimeline.logic.ts`) without its verb groups.
 */
export type ChatRow =
  | { kind: "item"; key: string; item: ChatItem }
  /**
   * One call, with the words and the action its row shows. Both are computed here, where the call
   * is read once, rather than in the renderer, which runs again for every streamed delta.
   */
  | {
      kind: "tool";
      key: string;
      call: ChatToolCall;
      label: string;
      action: ChatToolAction;
    }
  /**
   * A turn: `rows` are all of its rows, and `hidden` names the ones its fold hides until it is
   * expanded. The set is the projection's, not the renderer's: what a fold covers is a question
   * about the turn, not about an item's kind.
   */
  | {
      kind: "turn";
      key: string;
      rows: readonly ChatRow[];
      hidden: ReadonlySet<string>;
      /** The turn is still running: its header names its action and its time ticks. */
      live: boolean;
      /**
       * The last action that started and has not finished, as its row words it. The live header
       * shows it; `null` between actions, where the header falls back to `Working`.
       */
      activeLabel: string | null;
      activeTarget?: string;
      /** Epoch ms the turn entered `working`, if recorded. */
      startedAt: number | null;
      /** Epoch ms it left `working`; `null` while it runs and before the first turn. */
      endedAt: number | null;
    }
  /** The live tail while the turn runs; it becomes the turn's fold when the turn ends. */
  | { kind: "working"; key: string; startedAt: number | null };

export interface ChatRowInput {
  readonly items: readonly ChatItem[];
  /** The last turn is live while the session works; every turn before it has settled. */
  readonly turn: ChatTurnState;
  /** When the server saw the current turn enter `working`; `null` before the first turn. */
  readonly turnStartedAt?: number | null;
  /** When it left `working`; `null` while it runs and before the first turn. */
  readonly turnEndedAt?: number | null;
}

/** What one row of the transcript is. */
export function chatRows({
  items,
  turn,
  turnStartedAt = null,
  turnEndedAt = null,
}: ChatRowInput): ChatRow[] {
  const rows: ChatRow[] = [];
  const terminals = terminalAssistantIds(items);
  let index = 0;
  let liveTurn = false;
  while (index < items.length) {
    const item = items[index];
    if (item === undefined) {
      index += 1;
      continue;
    }
    const end = nextTurnStart(items, index + 1);
    const prompt = item.kind === "user-message" && !item.steer ? item : undefined;
    const work = items.slice(prompt ? index + 1 : index, end);
    // A page can begin mid-turn. Keep decisions folded even before the prompt loads.
    const hasDecision = work.some(
      (entry) => entry.kind === "user-request" && entry.status !== "pending",
    );
    if (!prompt && !hasDecision) {
      rows.push(...projectRows(work));
      index = end;
      continue;
    }
    if (prompt) rows.push({ kind: "item", key: prompt.id, item: prompt });
    const lastSegment = end === items.length;
    const timing = prompt?.turn;
    // State can advance before the next prompt arrives. Never restart a completed turn
    // or combine timestamps from different working intervals.
    const finished = timing?.endedAt !== undefined || timing?.outcome !== undefined;
    const sameStart =
      timing === undefined || turnStartedAt === null || timing.startedAt === turnStartedAt;
    const current =
      lastSegment && turn !== "idle" && sameStart && !(turn === "working" && finished);
    const state = timing?.outcome ?? (current ? turn : "settled");
    const live = state === "working";
    if (live || hasDecision || folds(work, state)) {
      const turnRows = projectRows(work);
      // The turn's answer is not part of its work: it stays a row of its own after the fold, so
      // the fold's header does not pin over it and closing the fold does not take it away. Only a
      // lasting last row can move out without reordering what stays inside.
      const last = turnRows.at(-1);
      const answer = last !== undefined && terminals.has(last.key) ? last : undefined;
      const foldedRows = answer === undefined ? turnRows : turnRows.slice(0, -1);
      rows.push({
        kind: "turn",
        key: `turn:${item.id}`,
        rows: foldedRows,
        hidden: hiddenKeys(foldedRows, terminals),
        live,
        // A settled turn's header is its duration, so only the live one names an action.
        ...(live ? activeAction(work) : { activeLabel: null }),
        startedAt: timing?.startedAt ?? (current ? turnStartedAt : null),
        endedAt:
          timing?.endedAt ?? (current && !live && turnStartedAt !== null ? turnEndedAt : null),
      });
      if (answer !== undefined) rows.push(answer);
      liveTurn ||= live;
    } else {
      rows.push(...projectRows(work));
    }
    index = end;
  }
  // A working session with no prompt yet has no segment to fold; the row still says it is live.
  if (turn === "working" && !liveTurn) {
    rows.push({ kind: "working", key: "working", startedAt: turnStartedAt });
  }
  return rows;
}

function nextTurnStart(items: readonly ChatItem[], from: number): number {
  for (let index = from; index < items.length; index += 1) {
    const item = items[index];
    if (item && isBoundary(item)) return index;
  }
  return items.length;
}

function isBoundary(item: ChatItem): boolean {
  return item.kind === "provider-switch" || (item.kind === "user-message" && !item.steer);
}

function folds(segment: readonly ChatItem[], turn: ChatTurnState): boolean {
  if (turn === "working" || turn === "aborted" || turn === "error") return false;
  return segment.some(
    (item) =>
      (item.kind === "tool-call" && item.status !== "running") ||
      (item.kind === "reasoning" && item.text.trim() !== ""),
  );
}

/** One turn's rows: a flat chronology, where every call keeps its own row. */
function projectRows(items: readonly ChatItem[]): ChatRow[] {
  const rows: ChatRow[] = [];
  for (const item of items) {
    if (item.kind === "user-request" && item.status === "pending") continue;
    if (item.kind === "tool-call") {
      rows.push({
        kind: "tool",
        key: item.id,
        call: item,
        label: toolLabel(item),
        action: toolAction(item),
      });
      continue;
    }
    rows.push({ kind: "item", key: item.id, item });
  }
  return rows;
}

/**
 * T3 shows one live work row and names the entry that started last among those still active
 * (`latestVisibleToolEntry`, `MessagesTimeline.logic.ts`). Item order is start order here: a
 * later item replaced its entry in place, so the last running call or open reasoning stream is
 * the most recently started one. When it finishes, the next one down the list is named again.
 */
function activeAction(items: readonly ChatItem[]): {
  activeLabel: string | null;
  activeTarget?: string;
} {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item?.kind === "tool-call" && item.status === "running")
      return { activeLabel: toolLabel(item), activeTarget: toolTarget(item) };
    if (item?.kind === "reasoning" && item.streaming) return { activeLabel: "Thinking" };
  }
  return { activeLabel: null };
}

/**
 * What a finished turn's fold hides: its work rows and its messages, except the turn's terminal one
 * when that one could not move out of the fold (see `chatRows`) and stays visible in place. T3 hides
 * every entry of the run except `group.terminalEntry` (`MessagesTimeline.logic.ts`), and a Corral
 * turn normally carries several messages because each text block is its own item
 * (`apps/server/src/chat/pi-projection.test.ts`).
 * Pending requests live in the dock; their outcomes belong to the work.
 */
function hiddenKeys(rows: readonly ChatRow[], terminals: ReadonlySet<string>): ReadonlySet<string> {
  const hidden = new Set<string>();
  for (const row of rows) {
    if (terminals.has(row.key)) continue;
    if (row.kind === "tool") {
      hidden.add(row.key);
      continue;
    }
    if (row.kind !== "item") continue;
    const kind = row.item.kind;
    if (
      kind === "user-request" ||
      kind === "tool-call" ||
      kind === "reasoning" ||
      kind === "assistant-message"
    ) {
      hidden.add(row.key);
    }
  }
  return hidden;
}

/** The pending request the agent waits on, if any; the last one wins if a driver appends two. */
export function pendingRequest(items: readonly ChatItem[]) {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item?.kind === "user-request" && item.status === "pending") return item;
  }
  return undefined;
}

/**
 * The assistant messages a turn answers with: its last one. T3 gives only a turn's terminal message
 * its meta row (`terminalAssistantMessageIds`), and the copy action lives there — a message action
 * reserves its own height, so one under every block leaves a gap inside a turn's work.
 */
export function terminalAssistantIds(items: readonly ChatItem[]): ReadonlySet<string> {
  const ids = new Set<string>();
  let terminal: string | undefined;
  let text: string | undefined;
  for (const item of items) {
    if (isBoundary(item)) {
      if (terminal !== undefined) ids.add(terminal);
      terminal = undefined;
      text = undefined;
      continue;
    }
    if (item.kind === "assistant-message") {
      terminal = item.id;
      text = item.id;
      continue;
    }
    // A request is not work: the agent stops and waits, so the last text it wrote is the turn's
    // answer even when calls came between. Work after the request replaces it as usual.
    if (item.kind === "user-request") {
      terminal ??= text;
      continue;
    }
    // Later work or a steer makes the preceding text commentary, even before an answer arrives.
    if (item.kind !== "notice" && item.kind !== "error") terminal = undefined;
  }
  if (terminal !== undefined) ids.add(terminal);
  return ids;
}

/** What a call did, read from its shape: the protocol's names change with the agent. */
export type ChatToolAction = "read" | "search" | "edit" | "run" | "other";

const QUERY_KEYS = ["pattern", "query", "regex", "grep"];
const GLOB_KEYS = ["glob", "include", "filePattern"];
const SEARCH_KEYS = [...QUERY_KEYS, ...GLOB_KEYS];
const READ_KEYS = ["path", "file_path", "filePath", "file", "filename"];
const EDIT_KEYS = ["edits", "oldText", "newText", "old_string", "new_string", "patch"];
/**
 * A write carries the file's new text next to its path. Claude's `Write` is `{file_path, content}`
 * and a create has no patch to carry, so its diff is `null` (`claude-projection.ts`) and
 * without these keys the call reads as a read. The path is required: a bare `text` belongs to
 * tools that are not about files.
 */
const WRITE_KEYS = ["content", "contents", "text"];
const RUN_KEYS = ["command", "cmd", "script"];
const SEARCH_TARGET_KEYS = ["path", "directory", "cwd", "root"];

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function argumentRecord(argumentsText: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(argumentsText);
    if (isRecord(parsed)) return parsed;
  } catch {
    // Not JSON: the arguments are already text the agent wrote, so show them as they are.
  }
  return undefined;
}

function firstString(
  record: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | undefined {
  const value = firstText(record, keys);
  return value === undefined ? undefined : oneLine(value);
}

/** The first non-empty string under any of `keys`, exactly as the call wrote it. */
function firstText(
  record: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | undefined {
  if (record === undefined) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return undefined;
}

function hasKey(record: Record<string, unknown> | undefined, keys: readonly string[]): boolean {
  if (record === undefined) return false;
  return keys.some((key) => record[key] !== undefined);
}

/**
 * One call's action and label, remembered per call object: the timeline re-projects on every
 * streamed delta, and a call's arguments are the same string until the call itself changes.
 */
const READ_CALLS = new WeakMap<
  ChatToolCall,
  { action: ChatToolAction; label: string; target: string }
>();

/** What a call did, read from its shape: the protocol's names change with the agent. */
export function toolAction(call: ChatToolCall): ChatToolAction {
  return readCall(call).action;
}

function readCall(call: ChatToolCall): { action: ChatToolAction; label: string; target: string } {
  const known = READ_CALLS.get(call);
  if (known !== undefined) return known;
  const record = argumentRecord(call.arguments);
  const action = classify(call, record);
  const label = labelFor(call, action, record);
  const target =
    action === "run"
      ? firstText(record, RUN_KEYS)
      : action === "edit"
        ? (firstText(record, READ_KEYS) ?? call.diff?.text.match(/^\+\+\+ (.+)$/mu)?.[1])
        : action === "search"
          ? [
              [firstText(record, QUERY_KEYS), firstText(record, GLOB_KEYS)]
                .filter(Boolean)
                .join(" · "),
              firstText(record, SEARCH_TARGET_KEYS),
            ]
              .filter(Boolean)
              .join(" in ") || label
          : undefined;
  const read = { action, label, target: target ?? label };
  READ_CALLS.set(call, read);
  return read;
}

export function toolTarget(call: ChatToolCall): string {
  return readCall(call).target;
}

/** Leave out fields already shown verbatim by the command, file or patch view. */
export function toolArguments(call: ChatToolCall, clipped: boolean, write: boolean): string {
  const record = argumentRecord(call.arguments);
  if (!record) return call.arguments.trim() === call.diff?.text.trim() ? "" : call.arguments.trim();
  const action = toolAction(call);
  const omitted =
    action === "run"
      ? RUN_KEYS
      : write
        ? [...READ_KEYS, ...WRITE_KEYS]
        : call.diff !== null
          ? [...EDIT_KEYS, ...WRITE_KEYS]
          : action === "read" && !clipped
            ? READ_KEYS
            : [];
  const rest = Object.entries(record).filter(([key]) => !omitted.includes(key));
  return rest.length === 0 ? "" : JSON.stringify(Object.fromEntries(rest), null, 2);
}

function classify(call: ChatToolCall, record: Record<string, unknown> | undefined): ChatToolAction {
  // A call that carries a change is an edit whatever else its arguments say.
  if (call.diff !== null) return "edit";
  if (hasKey(record, RUN_KEYS)) return "run";
  // A search carries a path too, so it is asked before a read.
  if (hasKey(record, SEARCH_KEYS)) return "search";
  if (hasKey(record, EDIT_KEYS)) return "edit";
  // A write names a path and the file's new text; a read names a path and nothing to write.
  if (hasKey(record, WRITE_KEYS) && hasKey(record, READ_KEYS)) return "edit";
  if (hasKey(record, READ_KEYS)) return "read";
  return "other";
}

/**
 * The one-line label of a call, in T3's words: `Read <path>` (`toolActivity.ts`), the command
 * it ran (`MessagesTimeline.logic.ts`), `Changed 1 file` for an edit
 * (`presentation.ts`) and the search sentence (`toolActivity.ts`). A running command says
 * `Running <program>` instead (`MessagesTimeline.logic.ts`).
 */
export function toolLabel(call: ChatToolCall): string {
  return readCall(call).label;
}

function labelFor(
  call: ChatToolCall,
  action: ChatToolAction,
  record: Record<string, unknown> | undefined,
): string {
  if (action === "read") {
    const path = firstString(record, READ_KEYS);
    return `${call.status === "running" ? "Reading" : "Read"} ${path ?? "file"}`;
  }
  if (action === "run") {
    const command = firstString(record, RUN_KEYS) ?? oneLine(call.arguments);
    if (call.status === "running") return `Running ${commandProgramName(command) ?? "command"}`;
    return command;
  }
  if (action === "edit") {
    const count = call.diff === null ? 1 : Math.max(patchFileCount(call.diff.text), 1);
    return `${call.status === "running" ? "Changing" : "Changed"} ${count} ${count === 1 ? "file" : "files"}`;
  }
  // T3's search sentence answers nothing when the call named neither a query nor a glob
  // (`toolActivity.ts` returns `undefined`), so the argument hint answers instead.
  if (action === "search")
    return searchLabel(record, call.status === "running") ?? summaryFor(call.arguments, record);
  return summaryFor(call.arguments, record);
}

/**
 * How many files a patch touched, from the diff's own grammar: a git patch names each file in a
 * `diff --git` line, and a plain one opens each with `---`/`+++` headers. The git line is counted
 * first, because a removed line whose text starts with `--` also begins with `---`.
 */
function patchFileCount(text: string): number {
  const lines = text.split("\n");
  let gitFiles = 0;
  for (const line of lines) if (line.startsWith("diff --git ")) gitFiles += 1;
  if (gitFiles > 0) return gitFiles;
  let headers = 0;
  for (let index = 0; index < lines.length - 1; index += 1) {
    if (lines[index]?.startsWith("--- ") && lines[index + 1]?.startsWith("+++ ")) headers += 1;
  }
  return headers;
}

/**
 * T3's search sentence, from whatever the call named: a query, a glob, or only a target. A call
 * that named none of them has no sentence — T3 answers `undefined` there too — and the caller
 * falls through to the argument hint.
 */
export function searchLabel(
  record: Record<string, unknown> | undefined,
  running = false,
): string | undefined {
  const verb = running ? "Searching" : "Searched";
  const query = firstString(record, QUERY_KEYS);
  const glob = firstString(record, GLOB_KEYS);
  const target = searchTargetName(firstString(record, SEARCH_TARGET_KEYS));
  if (query !== undefined && target !== undefined) return `${verb} ${query} in ${target}`;
  if (glob !== undefined && target !== undefined) return `${verb} files ${glob} in ${target}`;
  if (glob !== undefined) return `${verb} files ${glob}`;
  if (query !== undefined) return `${verb} ${query}`;
  if (target !== undefined) return `${verb} in ${target}`;
  return undefined;
}

function searchTargetName(path: string | undefined): string | undefined {
  if (path === undefined) return undefined;
  const parts = path.split(/[\\/]/u).filter((part) => part !== "" && part !== ".");
  return parts.at(-1);
}

/**
 * The command a run call issued, verbatim: the row's label collapses it onto one line, while the
 * expanded body shows the whole command because a long one truncates there.
 */
export function toolCommand(call: ChatToolCall): string | undefined {
  const record = argumentRecord(call.arguments);
  if (record === undefined) return undefined;
  for (const key of RUN_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return undefined;
}

/**
 * A call that writes a whole file instead of a patch: the path it names and the text it puts
 * there, with the file's own line breaks kept (Claude's `Write` is `{file_path, content}`). A
 * change carries its diff, and an edit that names only the changed strings has no whole file.
 */
export function toolWrite(call: ChatToolCall): { path: string; text: string } | undefined {
  const record = argumentRecord(call.arguments);
  if (record === undefined) return undefined;
  const path = firstString(record, READ_KEYS);
  const text = firstText(record, WRITE_KEYS);
  if (path === undefined || text === undefined) return undefined;
  return { path, text };
}

/**
 * The one-line argument hint of a call the actions above do not classify. It reads the call's
 * shape, not the driver's tool name: the first string a JSON object carries or the raw text.
 */
export function toolSummary(argumentsText: string): string {
  return summaryFor(argumentsText, argumentRecord(argumentsText));
}

function summaryFor(argumentsText: string, record: Record<string, unknown> | undefined): string {
  if (record !== undefined) {
    for (const value of Object.values(record)) {
      if (typeof value === "string" && value.trim() !== "") return oneLine(value);
    }
  }
  return oneLine(argumentsText);
}

const SHELL_PROGRAMS = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh", "fish"]);
const WRAPPERS = new Set(["env", "sudo", "command", "exec", "nohup"]);

/** Splits a command into words, keeping quoted runs together; escaping is left as written. */
function shellTokens(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let started = false;
  for (const character of command) {
    if (quote !== null) {
      if (character === quote) quote = null;
      else current += character;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      started = true;
      continue;
    }
    if (/\s/u.test(character)) {
      if (started) {
        tokens.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    current += character;
    started = true;
  }
  if (started) tokens.push(current);
  return tokens;
}

/**
 * The program a command really ran, as T3's `commandProgramName` reports it
 * (`work-log/commandLabel.ts`): past `NAME=value` assignments and `env`/`sudo` wrappers, and into
 * a shell's `-c` payload. Corral keeps the common shapes and falls back to the first word.
 */
export function commandProgramName(command: string, depth = 0): string | undefined {
  if (depth > 4) return undefined;
  const tokens = shellTokens(command);
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index] ?? "";
    if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(token)) {
      index += 1;
      continue;
    }
    if (WRAPPERS.has(token)) {
      index += 1;
      while (tokens[index]?.startsWith("-") === true) index += 1;
      continue;
    }
    break;
  }
  const program = tokens[index];
  if (program === undefined) return undefined;
  const name = program.split(/[\\/]/u).at(-1) ?? program;
  if (SHELL_PROGRAMS.has(name)) {
    const payload = tokens.findIndex(
      (token, at) => at > index && /^-[A-Za-z]*c[A-Za-z]*$/u.test(token),
    );
    const script = payload === -1 ? undefined : tokens[payload + 1];
    if (script !== undefined) return commandProgramName(script, depth + 1) ?? name;
  }
  return name === "" ? undefined : name;
}
