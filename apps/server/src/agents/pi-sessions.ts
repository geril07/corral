import { createReadStream } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export function piAgentDir(env: NodeJS.ProcessEnv): string {
  const configured = env["PI_CODING_AGENT_DIR"];
  return configured === undefined || configured === ""
    ? join(homedir(), ".pi", "agent")
    : configured;
}

export function piSessionsRoot(env: NodeJS.ProcessEnv): string {
  return join(piAgentDir(env), "sessions");
}

export interface PiSessionHead {
  id: string;
  cwd: string;
  startedAt: number;
  updatedAt: number;
  file: string;
}

/**
 * What a pi session file says about its own title within a bounded prefix. `title` is the latest
 * `session_info` name, which a user rename writes; `firstUserText` is the first user message.
 */
export interface PiSessionTitle {
  title?: string;
  firstUserText?: string;
}

/** Titles are resolved per returned row; a long prefix read per file is not worth it. */
const MAX_TITLE_BYTES = 128 * 1024;

/** The header of a pi session JSONL file; `undefined` for anything else. */
export function parsePiSessionHead(
  line: string,
): { id: string; cwd: string; startedAt: number } | undefined {
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (json === null || typeof json !== "object" || Array.isArray(json)) return undefined;
  const record = json as Record<string, unknown>;
  if (record["type"] !== "session") return undefined;
  const { id, cwd, timestamp } = record;
  if (typeof id !== "string" || id === "" || typeof cwd !== "string") return undefined;
  const startedAt = typeof timestamp === "string" ? Date.parse(timestamp) : Number.NaN;
  return Number.isNaN(startedAt) ? { id, cwd, startedAt: 0 } : { id, cwd, startedAt };
}

async function firstLine(path: string, maxBytes = 64 * 1024): Promise<string | undefined> {
  const stream = createReadStream(path, { encoding: "utf8", start: 0, end: maxBytes });
  try {
    let text = "";
    for await (const chunk of stream) {
      text += chunk;
      const newline = text.indexOf("\n");
      if (newline >= 0) return text.slice(0, newline);
    }
    return text === "" ? undefined : text;
  } catch {
    return undefined;
  } finally {
    stream.destroy();
  }
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (item === null || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (record["type"] === "text" && typeof record["text"] === "string") parts.push(record["text"]);
  }
  return parts.join("\n");
}

function recordOf(line: string): Record<string, unknown> | undefined {
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (json === null || typeof json !== "object" || Array.isArray(json)) return undefined;
  return json as Record<string, unknown>;
}

/** A `session_info` name, or `null` for a record that clears it. */
function sessionInfoName(record: Record<string, unknown>): string | null {
  const name = record["name"];
  if (typeof name !== "string") return null;
  const trimmed = name.trim();
  return trimmed === "" ? null : trimmed;
}

function userText(record: Record<string, unknown>): string | undefined {
  if (record["type"] !== "message") return undefined;
  const message = record["message"];
  if (message === null || typeof message !== "object" || Array.isArray(message)) return undefined;
  const entry = message as Record<string, unknown>;
  if (entry["role"] !== "user") return undefined;
  const text = contentText(entry["content"]).trim();
  return text === "" ? undefined : text;
}

/**
 * A pi session's native title and first user message, read from a bounded prefix only. The last
 * `session_info` name within the prefix wins, as a rename appends a new record.
 */
export async function readPiSessionTitle(
  path: string,
  maxBytes = MAX_TITLE_BYTES,
): Promise<PiSessionTitle> {
  const stream = createReadStream(path, { encoding: "utf8", start: 0, end: maxBytes - 1 });
  try {
    let pending = "";
    let title: string | undefined;
    let firstUserText: string | undefined;
    const scan = (line: string) => {
      const record = recordOf(line);
      if (record === undefined) return;
      // A later rename replaces the title; a present but empty name clears it.
      if (record["type"] === "session_info") title = sessionInfoName(record) ?? undefined;
      firstUserText ??= userText(record);
    };
    for await (const chunk of stream) {
      pending += chunk;
      let newline = pending.indexOf("\n");
      while (newline >= 0) {
        scan(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
        newline = pending.indexOf("\n");
      }
    }
    scan(pending);
    return {
      ...(title === undefined ? {} : { title }),
      ...(firstUserText === undefined ? {} : { firstUserText }),
    };
  } catch {
    return {};
  } finally {
    stream.destroy();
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

async function numericDirectories(path: string): Promise<string[]> {
  try {
    return (await readdir(path, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(path, entry.name));
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
}

/**
 * Every session file under the effective pi store, with its validated header and mtime. The
 * directory name is pi's cwd escaping, not an identity; the header is.
 */
export async function listPiSessions(
  env: NodeJS.ProcessEnv,
  options: { maxFiles?: number } = {},
): Promise<{ sessions: PiSessionHead[]; truncated: boolean }> {
  const root = piSessionsRoot(env);
  const max = options.maxFiles ?? 500;
  const sessions: PiSessionHead[] = [];
  let truncated = false;
  for (const directory of await numericDirectories(root)) {
    let names: string[];
    try {
      names = (await readdir(directory)).filter((name) => name.endsWith(".jsonl")).sort();
    } catch (error) {
      if (missing(error)) continue;
      throw error;
    }
    for (const name of names) {
      if (sessions.length >= max) {
        truncated = true;
        break;
      }
      const file = join(directory, name);
      // oxlint-disable-next-line no-await-in-loop -- one bounded header read per file
      const head = parsePiSessionHead((await firstLine(file)) ?? "");
      if (head === undefined) continue;
      // oxlint-disable-next-line no-await-in-loop -- mtime beside the header that validated it
      const info = await stat(file).catch(() => undefined);
      const real = await realpath(file).catch(() => file);
      sessions.push({
        ...head,
        updatedAt: info?.mtimeMs ?? head.startedAt,
        file: real,
      });
    }
    if (truncated) break;
  }
  sessions.sort(
    (left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id),
  );
  return { sessions, truncated };
}
