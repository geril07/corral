/** One page of `GET /api/session/:id/message`, as the native API answers it. */
export interface OpenCodeMessagePage {
  data: unknown[];
  cursor?: { next?: string | null };
}

export interface OpenCodeHistory {
  /** Oldest first, across every page that was read. */
  messages: unknown[];
  /** False when a page failed or the page cap was reached; the caller must say the transcript is incomplete. */
  complete: boolean;
  /** Why the history is incomplete, safe to show. */
  failure?: string;
}

export interface OpenCodeHistoryOptions {
  pageSize?: number;
  /** A bound on the native reads; reaching it is incomplete history, not a promise of all of it. */
  maxPages?: number;
}

/**
 * Reads a session's whole transcript through the native cursor contract. `order=asc` returns the
 * oldest page first (measured against the source handler); `cursor.next` continues after the last
 * message of that page. One page is not the transcript: the old driver showed only the first 200
 * messages, which hid exactly the recent answers a chat view is opened for.
 */
export async function readOpenCodeHistory(
  readPage: (cursor: string | undefined) => Promise<unknown>,
  options: OpenCodeHistoryOptions = {},
): Promise<OpenCodeHistory> {
  const pageSize = options.pageSize ?? 200;
  const maxPages = options.maxPages ?? 50;
  const messages: unknown[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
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
    const next = parsed.cursor?.next;
    if (next === undefined || next === null || next === "") return { messages, complete: true };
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
