export interface OpenCodeMessagePage {
  data: unknown[];
  cursor?: { next?: string | null };
}

export interface OpenCodeHistory {
  messages: unknown[];
  /** False when a page failed, a full page had no continuation, or the page cap was reached. */
  complete: boolean;
  /** Why the history is incomplete, safe to show. */
  failure?: string;
}

export interface OpenCodeHistoryOptions {
  pageSize?: number;
  /** A bound on the native reads; reaching it is incomplete history, not a promise of all of it. */
  maxPages?: number;
  /** Ends the walk between pages when the reader or pane is gone. */
  signal?: AbortSignal;
}

export const OPENCODE_HISTORY_PAGE_SIZE = 200;

/**
 * The native message URL for one page. `order` is only legal on the first request: the source
 * handler rejects `cursor` and `order` together with `InvalidCursorError`, and the cursor already
 * carries the order and direction. A continuation therefore sends the cursor alone.
 */
export function openCodeMessagePath(sessionId: string, cursor: string | undefined): string {
  const params = new URLSearchParams({ limit: String(OPENCODE_HISTORY_PAGE_SIZE) });
  if (cursor === undefined) params.set("order", "asc");
  else params.set("cursor", cursor);
  return `/api/session/${encodeURIComponent(sessionId)}/message?${params.toString()}`;
}

/**
 * Reads a session's whole transcript through the native cursor contract. The native page always
 * carries `cursor.next` for a non-empty page, so it is not a "there is more" signal: the loop stops
 * on a short or empty page. Treating a missing `next` as completion hid the recent answers of a
 * transcript whose page filled exactly to the limit.
 */
export async function readOpenCodeHistory(
  readPage: (cursor: string | undefined) => Promise<unknown>,
  options: OpenCodeHistoryOptions = {},
): Promise<OpenCodeHistory> {
  const pageSize = options.pageSize ?? OPENCODE_HISTORY_PAGE_SIZE;
  const maxPages = options.maxPages ?? 50;
  const messages: unknown[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    if (options.signal?.aborted)
      return { messages, complete: false, failure: "the history read was stopped" };
    let body: unknown;
    try {
      // oxlint-disable-next-line no-await-in-loop -- each page depends on the previous cursor
      body = await readPage(cursor);
    } catch (error) {
      return {
        messages,
        complete: false,
        failure: error instanceof Error ? error.message : String(error),
      };
    }
    const parsed = pageOf(body);
    if (parsed === undefined)
      return { messages, complete: false, failure: "the native message page was not readable" };
    messages.push(...parsed.data);
    if (parsed.data.length < pageSize) return { messages, complete: true };
    const next = parsed.cursor?.next;
    if (next === undefined || next === null || next === "")
      return {
        messages,
        complete: false,
        failure: "a full native message page had no continuation",
      };
    if (seen.has(next))
      return { messages, complete: false, failure: "the native message cursor repeated" };
    seen.add(next);
    cursor = next;
  }
  return {
    messages,
    complete: false,
    failure: `the conversation is longer than ${maxPages * pageSize} messages`,
  };
}

function pageOf(value: unknown): OpenCodeMessagePage | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const data = Reflect.get(value, "data");
  if (!Array.isArray(data)) return undefined;
  const cursor = Reflect.get(value, "cursor");
  if (cursor === undefined) return { data };
  if (typeof cursor !== "object" || cursor === null) return { data };
  const next = Reflect.get(cursor, "next");
  return {
    data,
    cursor: { next: typeof next === "string" ? next : null },
  };
}
