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
  /** The first user message, read from a bounded prefix; absent when none is in it. */
  firstUserText?: string;
}

/** First user text drives a title when the native store has none; a long prefix is not worth it. */
const MAX_FIRST_USER_BYTES = 128 * 1024;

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

function userText(line: string): string | undefined {
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (json === null || typeof json !== "object" || Array.isArray(json)) return undefined;
  const record = json as Record<string, unknown>;
  if (record["type"] !== "message") return undefined;
  const message = record["message"];
  if (message === null || typeof message !== "object" || Array.isArray(message)) return undefined;
  const entry = message as Record<string, unknown>;
  if (entry["role"] !== "user") return undefined;
  const text = contentText(entry["content"]).trim();
  return text === "" ? undefined : text;
}

/**
 * The first user message in a pi session file. Only a bounded prefix is read, and a message
 * outside it is treated as absent rather than scanned for.
 */
export async function readPiFirstUserText(
  path: string,
  maxBytes = MAX_FIRST_USER_BYTES,
): Promise<string | undefined> {
  const stream = createReadStream(path, { encoding: "utf8", start: 0, end: maxBytes - 1 });
  try {
    let pending = "";
    for await (const chunk of stream) {
      pending += chunk;
      let newline = pending.indexOf("\n");
      while (newline >= 0) {
        const text = userText(pending.slice(0, newline));
        if (text !== undefined) return text;
        pending = pending.slice(newline + 1);
        newline = pending.indexOf("\n");
      }
    }
    return userText(pending);
  } catch {
    return undefined;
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
      // oxlint-disable-next-line no-await-in-loop -- one bounded title read per validated file
      const firstUserText = await readPiFirstUserText(real);
      sessions.push({
        ...head,
        updatedAt: info?.mtimeMs ?? head.startedAt,
        file: real,
        ...(firstUserText === undefined ? {} : { firstUserText }),
      });
    }
    if (truncated) break;
  }
  sessions.sort(
    (left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id),
  );
  return { sessions, truncated };
}
