import { createReadStream, readdirSync } from "node:fs";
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

/** Whether this store holds the full id; used by the terminal leg's resume decision. */
export function piHasSession(env: NodeJS.ProcessEnv, agentSessionId: string): boolean {
  // The adapter's check is synchronous, like Claude's transcript and Codex's rollout checks. The
  // store root has at most a few hundred small headers; stopping at the first match keeps it cheap.
  const root = piSessionsRoot(env);
  const directories = readdirSyncSafe(root);
  for (const directory of directories) {
    for (const name of readdirSyncSafe(join(root, directory))) {
      if (!name.endsWith(`_${agentSessionId}.jsonl`) && name !== `${agentSessionId}.jsonl`)
        continue;
      return true;
    }
  }
  return false;
}

function readdirSyncSafe(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}
