import { expect, test } from "vite-plus/test";
import { openCodeMessagePath, readOpenCodeHistory } from "./opencode-history.ts";

test("only the first message request carries order; a continuation carries the cursor alone", () => {
  const first = new URL(openCodeMessagePath("ses_1", undefined), "http://localhost");
  expect(first.searchParams.get("order")).toBe("asc");
  expect(first.searchParams.get("limit")).toBe("200");
  expect(first.searchParams.has("cursor")).toBe(false);

  const next = new URL(openCodeMessagePath("ses_1", "cur-2"), "http://localhost");
  expect(next.searchParams.get("cursor")).toBe("cur-2");
  expect(next.searchParams.has("order")).toBe(false);
});

test("a page shorter than the limit ends the read even when the cursor has no next", async () => {
  const cursors: (string | undefined)[] = [];
  const result = await readOpenCodeHistory(async (cursor) => {
    cursors.push(cursor);
    if (cursor === undefined)
      return {
        data: [1, 2, 3],
        cursor: { next: "unused-because-short" },
      };
    throw new Error("a short page must not ask for another");
  });
  expect(result).toEqual({ messages: [1, 2, 3], complete: true });
  expect(cursors).toEqual([undefined]);
});

test("a full page continues by cursor and the last short page completes the read", async () => {
  const cursors: (string | undefined)[] = [];
  const result = await readOpenCodeHistory(
    async (cursor) => {
      cursors.push(cursor);
      if (cursor === undefined)
        return { data: Array.from({ length: 4 }, (_, index) => index), cursor: { next: "page-2" } };
      return { data: [4, 5], cursor: { next: "ignored" } };
    },
    { pageSize: 4 },
  );
  expect(result).toEqual({ messages: [0, 1, 2, 3, 4, 5], complete: true });
  expect(cursors).toEqual([undefined, "page-2"]);
});

test("a full page without a continuation is incomplete, not a complete one-page history", async () => {
  const result = await readOpenCodeHistory(
    async () => ({ data: [0, 1, 2, 3], cursor: { next: null } }),
    { pageSize: 4 },
  );
  expect(result).toMatchObject({ messages: [0, 1, 2, 3], complete: false });
  expect(result.failure).toContain("no continuation");
});

test("a page failure keeps what was read and marks the history incomplete", async () => {
  const result = await readOpenCodeHistory(
    async (cursor) => {
      if (cursor === undefined) return { data: [0, 1, 2, 3], cursor: { next: "page-2" } };
      throw new Error("the stub cannot read another page");
    },
    { pageSize: 4 },
  );
  expect(result).toMatchObject({ messages: [0, 1, 2, 3], complete: false });
  expect(result.failure).toContain("another page");
});
