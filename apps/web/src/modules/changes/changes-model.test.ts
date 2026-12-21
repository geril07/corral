import { describe, expect, test } from "vite-plus/test";
import {
  AUTO_COLLAPSE_FILE_LIMIT,
  AUTO_COLLAPSE_LINE_LIMIT,
  createConcurrencyLimiter,
  initialExpandedPaths,
  scopeKeyFor,
  shouldAutoCollapse,
} from "./changes-model.ts";

function filesWith(count: number, additions = 0, deletions = 0) {
  return Array.from({ length: count }, (_, index) => ({
    path: `file-${index}.ts`,
    additions,
    deletions,
  }));
}

describe("auto-collapse threshold", () => {
  test("opens small diffs expanded and collapses past either threshold", () => {
    expect(shouldAutoCollapse(filesWith(AUTO_COLLAPSE_FILE_LIMIT, 20, 20))).toBe(false);
    expect(shouldAutoCollapse(filesWith(AUTO_COLLAPSE_FILE_LIMIT + 1))).toBe(true);
    expect(shouldAutoCollapse(filesWith(1, AUTO_COLLAPSE_LINE_LIMIT, 0))).toBe(false);
    expect(shouldAutoCollapse(filesWith(1, AUTO_COLLAPSE_LINE_LIMIT, 1))).toBe(true);
    expect(shouldAutoCollapse(filesWith(2, AUTO_COLLAPSE_LINE_LIMIT / 2, 0))).toBe(false);
    expect(initialExpandedPaths(filesWith(2, 10, 10)).size).toBe(2);
    expect(initialExpandedPaths(filesWith(11)).size).toBe(0);
  });
});

describe("comparison scope keys", () => {
  test("distinguish default, uncommitted, branch and refs comparisons", () => {
    expect(scopeKeyFor("t1", 2, undefined)).not.toBe(scopeKeyFor("t1", 2, { kind: "uncommitted" }));
    expect(scopeKeyFor("t1", 2, { kind: "branch", baseRef: "main" })).not.toBe(
      scopeKeyFor("t1", 2, { kind: "branch" }),
    );
    expect(scopeKeyFor("t1", 2, { kind: "refs", baseRef: "a", headRef: "b" })).toBe(
      "t1|2|refs:a:b",
    );
    expect(scopeKeyFor("t1", 3, undefined)).not.toBe(scopeKeyFor("t1", 2, undefined));
  });
});

test("the concurrency limiter keeps at most four tasks running and drains the queue", async () => {
  const limiter = createConcurrencyLimiter(4);
  let active = 0;
  let maxActive = 0;
  const releases: (() => void)[] = [];
  const tasks = Array.from({ length: 10 }, (_, index) =>
    limiter.run(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => releases.push(resolve));
      active -= 1;
      return index;
    }),
  );
  expect(limiter.active).toBe(4);
  expect(limiter.queued).toBe(6);
  expect(maxActive).toBeLessThanOrEqual(4);
  while (releases.length > 0 || limiter.queued > 0) {
    const release = releases.shift();
    release?.();
    // oxlint-disable-next-line eslint/no-await-in-loop -- drive the queue one task at a time.
    await Promise.resolve();
    // oxlint-disable-next-line eslint/no-await-in-loop -- drive the queue one task at a time.
    await Promise.resolve();
  }
  await expect(Promise.all(tasks)).resolves.toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  expect(maxActive).toBe(4);
  expect(limiter.active).toBe(0);
  expect(limiter.queued).toBe(0);
});
