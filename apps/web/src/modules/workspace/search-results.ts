import type { ChatSearchResult } from "@corral/protocol/rpc";
import type { VisualTaskRow } from "../../common/ui/index.ts";
import { searchTasks } from "./task-search.ts";

/** One local task match; `key` names its destination as the picker's row identity. */
export interface TaskSearchResult {
  readonly kind: "task";
  readonly key: string;
  readonly row: VisualTaskRow;
}

/** One server message match. The task title names where the snippet jumped from. */
export interface MessageSearchResult {
  readonly kind: "message";
  readonly key: string;
  readonly hit: ChatSearchResult;
  readonly taskTitle: string | undefined;
}

export type SearchResult = TaskSearchResult | MessageSearchResult;

/** True when the query has a word the server's full-text index can match; punctuation alone has none. */
export function hasMessageWords(query: string): boolean {
  return /[\p{L}\p{N}_]+/u.test(query);
}

/** Locally ranked task matches, best first. */
export function taskSearchResults(
  query: string,
  rows: readonly VisualTaskRow[],
): TaskSearchResult[] {
  return searchTasks(query, rows).map((row) => ({
    kind: "task" as const,
    key: `task:${row.id}`,
    row,
  }));
}

/**
 * Message matches in the server's order. A hit for a task the shell no longer lists is dropped:
 * selecting its id would land on a different row, and a message jump must never change task. A
 * repeated destination collapses to one row, while a task row above it still keeps its own jump
 * to the task.
 */
export function messageSearchResults(
  hits: readonly ChatSearchResult[],
  rows: readonly VisualTaskRow[],
): MessageSearchResult[] {
  const titles = new Map(rows.map((row) => [row.id, row.title]));
  const seen = new Set<string>();
  const results: MessageSearchResult[] = [];
  for (const hit of hits) {
    const taskTitle = titles.get(hit.taskId);
    if (taskTitle === undefined) continue;
    const key = messageKey(hit);
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({ kind: "message", key, hit, taskTitle });
  }
  return results;
}

function messageKey(hit: ChatSearchResult): string {
  return `message:${hit.taskId}:${hit.sessionId}:${hit.subagentId ?? ""}:${hit.itemId}:${hit.seq}`;
}
