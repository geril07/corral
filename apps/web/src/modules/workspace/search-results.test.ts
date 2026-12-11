import type { ChatSearchResult } from "@corral/protocol/rpc";
import type { VisualTaskRow } from "../../common/ui/index.ts";
import { expect, test } from "vite-plus/test";
import {
  hasMessageWords,
  messageSearchResults,
  taskSearchResults,
  type SearchResult,
} from "./search-results.ts";

const row = (id: string, title: string, settled = false): VisualTaskRow => ({
  id,
  title,
  project: "corral",
  projectInitial: "C",
  workspacePath: `/work/${id}`,
  hasSource: false,
  ...(settled ? { settled: true } : {}),
  metadata: { project: "corral" },
});

const hit = (overrides: Partial<ChatSearchResult> = {}): ChatSearchResult => ({
  taskId: "t1",
  sessionId: "s1",
  subagentId: null,
  seq: 1,
  itemId: "m1",
  snippet: "the matched line",
  updatedAt: 1,
  ...overrides,
});

const keys = (results: readonly SearchResult[]) => results.map((result) => result.key);

test("a query with no word or number has nothing for the content index", () => {
  expect(hasMessageWords("")).toBe(false);
  expect(hasMessageWords("  ")).toBe(false);
  expect(hasMessageWords("!!! …")).toBe(false);
  expect(hasMessageWords("fix_1")).toBe(true);
  expect(hasMessageWords("  login  ")).toBe(true);
});

test("task matches keep the local ranking and sit above message snippets in the server's order", () => {
  const rows = [row("t2", "Fix login"), row("t1", "Login")];
  const tasks = taskSearchResults("login", rows);
  const messages = messageSearchResults(
    [hit({ itemId: "m2", snippet: "second" }), hit({ itemId: "m1", snippet: "first" })],
    rows,
  );

  expect(keys(tasks)).toEqual(["task:t1", "task:t2"]);
  expect(keys(messages)).toEqual(["message:t1:s1::m2:1", "message:t1:s1::m1:1"]);
  expect(messages.map((message) => message.hit.snippet)).toEqual(["second", "first"]);
});

test("a repeated destination collapses, while the task row keeps its own destination", () => {
  const rows = [row("t1", "Fix login")];
  const tasks = taskSearchResults("login", rows);
  const messages = messageSearchResults(
    [hit({ itemId: "m1" }), hit({ itemId: "m1" }), hit({ itemId: "m2", snippet: "other" })],
    rows,
  );

  expect(keys(messages)).toEqual(["message:t1:s1::m1:1", "message:t1:s1::m2:1"]);
  expect(keys(tasks)).toEqual(["task:t1"]);
});

test("a hit for a task the sidebar no longer lists is dropped instead of opening another task", () => {
  const rows = [row("t1", "Only task")];
  expect(messageSearchResults([hit({ taskId: "gone" })], rows)).toEqual([]);
  expect(messageSearchResults([hit({ taskId: "t1" })], rows)).toHaveLength(1);
});

test("a subagent hit keeps its scope and a settled task is listed beside it", () => {
  const rows = [row("t1", "Old work", true)];
  const [message] = messageSearchResults(
    [hit({ subagentId: "child-1", itemId: "m9", snippet: "from the child" })],
    rows,
  );

  expect(message?.hit.subagentId).toBe("child-1");
  expect(message?.taskTitle).toBe("Old work");
  expect(taskSearchResults("settled", rows)).toHaveLength(1);
});

test("a snoozed task is searched like any other row and keeps its message hit", () => {
  const snoozed: VisualTaskRow = { ...row("t1", "Nap work"), snoozed: true };

  expect(taskSearchResults("nap", [snoozed])).toHaveLength(1);
  expect(messageSearchResults([hit({ taskId: "t1" })], [snoozed])).toHaveLength(1);
});
