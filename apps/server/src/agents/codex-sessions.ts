// Workaround: Codex cannot be started under an id we choose, and Corral installs no hook in the
// user's global Codex config. Instead the server finds the rollout file the new Codex process
// writes in `$CODEX_HOME/sessions`. Everything that depends on Codex's file layout is in here.
import { createReadStream, readdirSync } from "node:fs";
import { open, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_POLL_MS = 250;
/** A rollout's first line holds the whole system prompt, so it can be long; past this it is not worth waiting for. */
const MAX_HEAD_BYTES = 4 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;

export function codexHome(env: NodeJS.ProcessEnv): string {
  return env["CODEX_HOME"] || join(homedir(), ".codex");
}

/**
 * Whether this Codex home holds the rollout of `id`. It is the durable conversation: the TUI
 * creates a thread, but only a turn writes the file, so an id without one cannot be resumed.
 * Synchronous, like Claude's transcript check, because it answers a launch's `resumable` question
 * before any argv is built.
 *
 * Codex thread ids are UUIDv7, so the first 48 bits carry the millisecond they were created at and
 * the file can only be under that day (with one day of slack for the local-time directory names):
 * a launch reads at most three directories instead of every day the home has ever seen. An id that
 * is not UUIDv7 (an older server, a fork) falls back to walking the days, which is rare.
 */
export function codexHasRollout(home: string, agentSessionId: string): boolean {
  const root = join(home, "sessions");
  const suffix = `-${agentSessionId}.jsonl`;
  const created = uuidV7Time(agentSessionId);
  const days =
    created === undefined
      ? allDayDirectories(root)
      : [created - DAY_MS, created, created + DAY_MS].map((at) => dayDirectory(root, at));
  return days.some((directory) => {
    try {
      return readdirSync(directory).some((name) => name.endsWith(suffix));
    } catch {
      // A day directory can vanish between listings; the next one may still have the file.
    }
    return false;
  });
}

/** The millisecond a UUIDv7 carries in its first 48 bits, or undefined for any other id. */
export function uuidV7Time(id: string): number | undefined {
  const match = /^([0-9a-f]{8})-([0-9a-f]{4})-7[0-9a-f]{3}-/i.exec(id);
  if (match === null) return undefined;
  const value = Number.parseInt(`${match[1]}${match[2]}`, 16);
  return Number.isSafeInteger(value) ? value : undefined;
}

/** `sessions/YYYY/MM/DD` for a local date, the layout Codex writes. */
function dayDirectory(root: string, at: number): string {
  const date = new Date(at);
  return join(
    root,
    String(date.getFullYear()),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  );
}

function allDayDirectories(root: string): string[] {
  const days: string[] = [];
  for (const year of numericDirectories(root)) {
    for (const month of numericDirectories(join(root, year))) {
      for (const day of numericDirectories(join(root, year, month))) {
        days.push(join(root, year, month, day));
      }
    }
  }
  return days;
}

function numericDirectories(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name))
      .map((entry) => entry.name);
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
}

function missing(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

export interface RolloutHead {
  id: string;
  cwd: string;
  /** Epoch milliseconds at which Codex started the conversation. */
  startedAt: number;
  /** The CLI entrypoint that wrote the rollout, used to exclude non-interactive children. */
  originator?: string | undefined;
  /** Codex's own source marker, when the rollout carries one. */
  source?: unknown;
}

const SessionMeta = z.object({
  type: z.literal("session_meta"),
  payload: z.object({
    id: z.string().min(1),
    cwd: z.string(),
    timestamp: z.string(),
    originator: z.string().optional(),
    source: z.unknown().optional(),
  }),
});

/** The first line of a `rollout-*.jsonl` file; `undefined` for anything that is not a `session_meta` record. */
export function parseRolloutHead(line: string): RolloutHead | undefined {
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    return undefined;
  }
  const parsed = SessionMeta.safeParse(json);
  if (!parsed.success) return undefined;
  const { id, cwd, timestamp, originator, source } = parsed.data.payload;
  const startedAt = Date.parse(timestamp);
  if (Number.isNaN(startedAt)) return undefined;
  return {
    id,
    cwd,
    startedAt,
    ...(originator === undefined ? {} : { originator }),
    ...(source === undefined ? {} : { source }),
  };
}

export interface ListedCodexSession extends RolloutHead {
  updatedAt: number;
  file: string;
}

/** Titles are resolved per returned row; a long prefix read per rollout is not worth it. */
const MAX_TITLE_BYTES = 128 * 1024;
/**
 * Only the index tail is read. A name older than this bound is missed and the thread falls back
 * to its first user line, as for any thread the tail does not name.
 */
const MAX_SESSION_INDEX_BYTES = 1024 * 1024;

/**
 * Codex records setup context, plugin suggestions and app hand-offs as user text ahead of the
 * real request. Skip those leading blocks when deriving a title.
 */
const TITLE_PREAMBLE =
  /^(?:\s*(?:<(recommended_plugins|environment_context|user_instructions|INSTRUCTIONS|in-app-browser-context|external_codex_apps_open_page)(?:\s[^>]*)?>[\s\S]*?<\/\1>|# AGENTS\.md instructions\b[^\n]*|## My request for Codex:))+/u;

function inputText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (item === null || typeof item !== "object") continue;
    const text = (item as Record<string, unknown>)["text"];
    if (typeof text === "string") parts.push(text);
  }
  return parts.join("\n");
}

function userMessageText(line: string): string | undefined {
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (json === null || typeof json !== "object" || Array.isArray(json)) return undefined;
  const record = json as Record<string, unknown>;
  if (record["type"] !== "response_item") return undefined;
  const payload = record["payload"];
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const message = payload as Record<string, unknown>;
  if (message["type"] !== "message" || message["role"] !== "user") return undefined;
  const text = inputText(message["content"]).replace(TITLE_PREAMBLE, "").trim();
  return text === "" ? undefined : text;
}

/**
 * The first real user message in a Codex rollout, skipping the leading context blocks the CLI
 * writes as user turns. Only a bounded prefix is read.
 */
export async function readRolloutFirstUserText(
  path: string,
  maxBytes = MAX_TITLE_BYTES,
): Promise<string | undefined> {
  const stream = createReadStream(path, { encoding: "utf8", start: 0, end: maxBytes - 1 });
  try {
    let pending = "";
    for await (const chunk of stream) {
      pending += chunk;
      let newline = pending.indexOf("\n");
      while (newline >= 0) {
        const text = userMessageText(pending.slice(0, newline));
        if (text !== undefined) return text;
        pending = pending.slice(newline + 1);
        newline = pending.indexOf("\n");
      }
    }
    return userMessageText(pending);
  } catch {
    return undefined;
  } finally {
    stream.destroy();
  }
}

/**
 * Renamed threads in `CODEX_HOME/session_index.jsonl`, newest name winning within the bounded
 * tail. A name outside the tail is absent, and a missing index has no names.
 */
export async function readCodexThreadNames(
  home: string,
  maxBytes = MAX_SESSION_INDEX_BYTES,
): Promise<ReadonlyMap<string, string>> {
  const path = join(home, "session_index.jsonl");
  let size: number;
  try {
    size = (await stat(path)).size;
  } catch (error) {
    if (missing(error)) return new Map();
    throw error;
  }
  const start = Math.max(0, size - maxBytes);
  const file = await open(path, "r");
  try {
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
    let contents = buffer.subarray(0, bytesRead).toString("utf8");
    // A tail can start mid-record; drop that partial line.
    if (start > 0) contents = contents.slice(contents.indexOf("\n") + 1);
    const names = new Map<string, string>();
    for (const line of contents.split("\n")) {
      let json: unknown;
      try {
        json = JSON.parse(line);
      } catch {
        continue;
      }
      if (json === null || typeof json !== "object" || Array.isArray(json)) continue;
      const record = json as Record<string, unknown>;
      const id = record["id"];
      const name = record["thread_name"];
      if (typeof id !== "string" || typeof name !== "string") continue;
      const title = name.trim();
      if (id !== "" && title !== "") names.set(id, title);
    }
    return names;
  } finally {
    await file.close();
  }
}

/**
 * Every top-level rollout in the effective Codex home, newest first. Child and background
 * conversations are excluded: only a rollout written by the interactive CLI can become a terminal
 * task. Reading is bounded; an over-large store reports `truncated` instead of hiding the bound.
 */
export async function listCodexSessions(
  home: string,
  options: { maxFiles?: number } = {},
): Promise<{ sessions: ListedCodexSession[]; truncated: boolean }> {
  const max = options.maxFiles ?? 2000;
  const files = allDayDirectories(join(home, "sessions"))
    .flatMap((directory) => {
      try {
        return readdirSync(directory)
          .filter((name) => name.startsWith("rollout-") && name.endsWith(".jsonl"))
          .map((name) => join(directory, name));
      } catch (error) {
        if (missing(error)) return [];
        throw error;
      }
    })
    .slice(0, max + 1);
  const truncated = files.length > max;
  const sessions: ListedCodexSession[] = [];
  for (const file of files.slice(0, max)) {
    // oxlint-disable-next-line no-await-in-loop -- bounded independent heads; the limit is the bound
    const head = await readRolloutHead(file).catch(() => undefined);
    if (head === undefined || head === "incomplete") continue;
    if (!isInteractiveCodexSession(head)) continue;
    // oxlint-disable-next-line no-await-in-loop -- mtime belongs to the head that was just read
    const info = await stat(file).catch(() => undefined);
    const real = await realpath(file).catch(() => file);
    sessions.push({ ...head, updatedAt: info?.mtimeMs ?? head.startedAt, file: real });
  }
  sessions.sort(
    (left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id),
  );
  return { sessions, truncated };
}

function isInteractiveCodexSession(head: RolloutHead): boolean {
  const originator = head.originator ?? "";
  if (/exec|mcp|sdk|subagent/i.test(originator)) return false;
  if (head.source !== undefined && head.source !== null) {
    const text = JSON.stringify(head.source);
    if (/subagent|background|exec/i.test(text)) return false;
  }
  return true;
}

/**
 * The id of the one conversation that started in `cwds` at or after `since` and that no other
 * session claimed. With several candidates there is no telling which is ours, and guessing would
 * resume someone else's conversation, so there is no answer.
 */
export function chooseNewConversation(
  heads: readonly RolloutHead[],
  filter: { cwds: ReadonlySet<string>; since: number; claimed: ReadonlySet<string> },
): string | undefined {
  const candidates = new Set(
    heads
      .filter(
        (head) =>
          filter.cwds.has(head.cwd) &&
          head.startedAt >= filter.since &&
          !filter.claimed.has(head.id),
      )
      .map((head) => head.id),
  );
  return candidates.size === 1 ? [...candidates][0] : undefined;
}

async function subdirectories(path: string): Promise<string[]> {
  try {
    const entries = await readdir(path, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

/** Rollout files in `sessions/YYYY/MM/DD` directories that can hold a conversation started at or after `since`. */
async function rolloutFilesSince(home: string, since: number): Promise<string[]> {
  // Directory dates are local time; two days of slack cover every offset.
  const threshold = since - 2 * DAY_MS;
  const root = join(home, "sessions");
  const years = (await subdirectories(root)).filter(
    (year) => Date.UTC(Number(year) + 1, 0, 1) > threshold,
  );
  const dayDirectories = await Promise.all(
    years.map(async (year) => {
      const months = (await subdirectories(join(root, year))).filter(
        (month) => Date.UTC(Number(year), Number(month), 1) > threshold,
      );
      const days = await Promise.all(
        months.map(async (month) =>
          (await subdirectories(join(root, year, month)))
            .filter((day) => Date.UTC(Number(year), Number(month) - 1, Number(day) + 1) > threshold)
            .map((day) => join(root, year, month, day)),
        ),
      );
      return days.flat();
    }),
  );
  const files = await Promise.all(
    dayDirectories.flat().map(async (directory) =>
      // A directory may vanish between listing and reading.
      (await readdir(directory).catch(() => []))
        .filter((name) => name.startsWith("rollout-") && name.endsWith(".jsonl"))
        .map((name) => join(directory, name)),
    ),
  );
  return files.flat();
}

/** `incomplete`: the first line is still being written. `undefined`: it is not a session record. */
async function readRolloutHead(path: string): Promise<RolloutHead | undefined | "incomplete"> {
  const file = await open(path, "r");
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    while (total < MAX_HEAD_BYTES) {
      const buffer = Buffer.alloc(READ_CHUNK_BYTES);
      // oxlint-disable-next-line no-await-in-loop -- the line ends where the next chunk says
      const { bytesRead } = await file.read(buffer, 0, READ_CHUNK_BYTES, total);
      if (bytesRead === 0) return "incomplete";
      const chunk = buffer.subarray(0, bytesRead);
      const newline = chunk.indexOf(0x0a);
      if (newline >= 0) {
        chunks.push(chunk.subarray(0, newline));
        return parseRolloutHead(Buffer.concat(chunks).toString("utf8"));
      }
      chunks.push(chunk);
      total += bytesRead;
    }
    return undefined;
  } finally {
    await file.close();
  }
}

export interface CodexSessionWatch {
  /** Stops polling and looks one last time, e.g. after the process exited; resolves once `onFound` has run if it will. */
  finish(): Promise<void>;
}

/**
 * Polls for the rollout of a Codex process started in `cwd` at `since`. Codex may create the
 * file only on the first prompt, so the watch lasts until `onFound` or `finish`.
 */
export function watchForCodexSession(options: {
  home: string;
  cwd: string;
  since: number;
  /** Conversations other sessions already hold; read on every look. */
  claimedIds: () => ReadonlySet<string>;
  onFound: (id: string) => void;
  pollMs?: number;
}): CodexSessionWatch {
  const settled = new Map<string, RolloutHead | undefined>();
  let found = false;
  let stopped = false;
  let reportedFailure = false;
  let timer: NodeJS.Timeout | undefined;
  let queue: Promise<void> = Promise.resolve();

  async function look(): Promise<void> {
    if (found) return;
    const cwds = new Set([options.cwd]);
    await realpath(options.cwd).then(
      (real) => cwds.add(real),
      () => undefined,
    );
    for (const path of await rolloutFilesSince(options.home, options.since)) {
      if (settled.has(path)) continue;
      // oxlint-disable-next-line no-await-in-loop -- a few small files; one at a time is enough
      const head = await readRolloutHead(path).catch(() => "incomplete" as const);
      if (head !== "incomplete") settled.set(path, head);
    }
    const heads = [...settled.values()].filter((head) => head !== undefined);
    const id = chooseNewConversation(heads, {
      cwds,
      since: options.since,
      claimed: options.claimedIds(),
    });
    if (id === undefined) return;
    found = true;
    clearTimeout(timer);
    options.onFound(id);
  }

  function lookSafely(): Promise<void> {
    queue = queue.then(look).catch((error: unknown) => {
      if (reportedFailure) return;
      reportedFailure = true;
      console.error(`corral-server: looking for a Codex session in ${options.home} failed`, error);
    });
    return queue;
  }

  function schedule(): void {
    timer = setTimeout(() => {
      void lookSafely().then(() => {
        if (!found && !stopped) schedule();
      });
    }, options.pollMs ?? DEFAULT_POLL_MS);
    timer.unref();
  }
  schedule();

  return {
    async finish() {
      stopped = true;
      clearTimeout(timer);
      await lookSafely();
    },
  };
}
