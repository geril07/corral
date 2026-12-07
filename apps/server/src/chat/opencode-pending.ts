import { openCodeAuthHeaders, type OpenCodeServerAddress } from "./opencode-server.ts";

/** More sessions than one conversation tree should have; refuse rather than guess at the rest. */
const MAX_FAMILY = 100;

/**
 * Whether the native TUI would block input for this conversation, or `null` when that cannot be
 * established. The TUI lists global forms plus, for a root session, the forms and permissions of
 * its whole descendant tree; a child session sees only global forms. Reading the exact session is
 * not enough: a descendant's question also disables the composer the user is looking at.
 */
export async function readOpenCodePending(
  server: OpenCodeServerAddress,
  sessionId: string,
  signal: AbortSignal,
): Promise<boolean | null> {
  const fetchJson = (path: string) => json(server, path, signal);
  const info = await fetchJson(`/api/session/${encodeURIComponent(sessionId)}`);
  const parentID = recordField(recordField(info, "data") ?? info, "parentID");
  if (parentID !== null && parentID !== undefined) {
    const global = await readList(server, "/api/form", signal);
    return global === null ? null : global.length > 0;
  }
  const family = await readFamily(server, sessionId, signal);
  if (family === null) return null;
  const lists = await Promise.all([
    ...family.flatMap((id) => [
      readList(server, `/api/session/${encodeURIComponent(id)}/permission`, signal),
      readList(server, `/api/session/${encodeURIComponent(id)}/form`, signal),
    ]),
    readList(server, "/api/form", signal),
  ]);
  if (lists.some((list) => list === null)) return null;
  return lists.some((list) => list!.length > 0);
}

/** The root and every descendant, or null when a page cannot be enumerated in full. */
async function readFamily(
  server: OpenCodeServerAddress,
  root: string,
  signal: AbortSignal,
): Promise<readonly string[] | null> {
  const seen = new Set<string>([root]);
  const queue = [root];
  while (queue.length > 0) {
    const parent = queue.shift()!;
    const page = await json(
      server,
      `/api/session?parentID=${encodeURIComponent(parent)}&limit=${MAX_FAMILY}`,
      signal,
    );
    const data = recordField(page, "data");
    if (!Array.isArray(data)) return null;
    if (recordField(recordField(page, "cursor"), "next") !== null) return null;
    for (const entry of data) {
      const id = recordField(entry, "id");
      if (typeof id !== "string" || seen.has(id)) continue;
      seen.add(id);
      if (seen.size > MAX_FAMILY) return null;
      queue.push(id);
    }
  }
  return [...seen];
}

async function readList(
  server: OpenCodeServerAddress,
  path: string,
  signal: AbortSignal,
): Promise<readonly unknown[] | null> {
  const body = await json(server, path, signal);
  const data = recordField(body, "data");
  return Array.isArray(data) ? data : null;
}

async function json(
  server: OpenCodeServerAddress,
  path: string,
  signal: AbortSignal,
): Promise<unknown> {
  const response = await fetch(`${server.url}${path}`, {
    headers: { ...openCodeAuthHeaders(server), accept: "application/json" },
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`the opencode server answered ${response.status}`);
  }
  return response.json();
}

function recordField(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}
