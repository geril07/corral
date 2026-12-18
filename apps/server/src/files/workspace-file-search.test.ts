import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import { normalizeFileSearchQuery, WorkspaceFileSearch } from "./workspace-file-search.ts";

let base: string;
let root: string;
let outside: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "corral-search-"));
  root = join(base, "workspace");
  outside = join(base, "outside");
  mkdirSync(root, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "secret.txt"), "outside\n");
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function write(path: string, content = "x\n"): void {
  const parts = path.split("/");
  const directory = join(root, ...parts.slice(0, -1));
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(root, ...parts), content);
}

describe("normalizeFileSearchQuery", () => {
  test("strips leading trigger and path prefixes and trims surrounding whitespace", () => {
    expect(normalizeFileSearchQuery("@chatt")).toBe("chatt");
    expect(normalizeFileSearchQuery("./src/app.ts")).toBe("src/app.ts");
    expect(normalizeFileSearchQuery("/src/app.ts")).toBe("src/app.ts");
    expect(normalizeFileSearchQuery("  @./src/app.ts  ")).toBe("src/app.ts");
    expect(normalizeFileSearchQuery("chat att")).toBe("chat att");
    expect(normalizeFileSearchQuery("@")).toBe("");
  });
});

test("walks a non-git directory, skipping .git and node_modules and escaping symlinks", async () => {
  write("src/app.ts");
  write("src/nested/chat-attachments.tsx");
  write("docs/my notes.md");
  write("docs/说明 笔记.md");
  write(".git/config");
  write("node_modules/pkg/index.js");
  symlinkSync(join(outside, "secret.txt"), join(root, "escape.txt"));
  symlinkSync(outside, join(root, "escape-dir"));
  symlinkSync(join(root, "src", "app.ts"), join(root, "alias.ts"));

  const search = new WorkspaceFileSearch();
  const all = await search.search(root, "");
  expect(all.entries.map((entry) => entry.path)).toEqual([
    "alias.ts",
    "docs/my notes.md",
    "docs/说明 笔记.md",
    "src/app.ts",
    "src/nested/chat-attachments.tsx",
  ]);
  expect(all.truncated).toBe(false);
  expect(all.entries.every((entry) => entry.kind === "file")).toBe(true);

  const matched = await search.search(root, "chatt");
  expect(matched.entries.map((entry) => entry.path)).toEqual(["src/nested/chat-attachments.tsx"]);

  const escaped = await search.search(root, "secret");
  expect(escaped.entries).toEqual([]);
});

test("caps indexed entries, reports truncation, and uses the async finder above its threshold", async () => {
  write("a.ts");
  write("b.ts");
  write("c.ts");

  const capped = new WorkspaceFileSearch({ maxEntries: 2 });
  const partial = await capped.search(root, "", 10);
  expect(partial.entries).toHaveLength(2);
  expect(partial.truncated).toBe(true);

  const exact = new WorkspaceFileSearch({ maxEntries: 3, asyncThreshold: 2 });
  const full = await exact.search(root, "b");
  expect(full.entries.map((entry) => entry.path)).toEqual(["b.ts"]);
  expect(full.truncated).toBe(false);

  const limited = await exact.search(root, "", 1);
  expect(limited.entries.map((entry) => entry.path)).toEqual(["a.ts"]);
  expect(limited.truncated).toBe(true);
});

test("caches per real root, expires idle indexes, and invalidates on request", async () => {
  write("first.ts");
  let clock = 1_000;
  const search = new WorkspaceFileSearch({
    idleTtlMs: 100,
    now: () => clock,
  });

  expect((await search.search(root, "")).entries.map((entry) => entry.path)).toEqual(["first.ts"]);
  write("second.ts");
  clock += 50;
  expect((await search.search(root, "")).entries.map((entry) => entry.path)).toEqual(["first.ts"]);

  clock += 150;
  expect((await search.search(root, "")).entries.map((entry) => entry.path)).toEqual([
    "first.ts",
    "second.ts",
  ]);

  write("third.ts");
  await search.invalidate(root);
  expect((await search.search(root, "")).entries.map((entry) => entry.path)).toEqual([
    "first.ts",
    "second.ts",
    "third.ts",
  ]);
});

test("never returns a path whose parent directory became a symlink outside the root", async () => {
  write("dir/file.txt");
  rmSync(join(root, "dir"), { recursive: true, force: true });
  symlinkSync(outside, join(root, "dir"));

  const search = new WorkspaceFileSearch();
  expect(await search.search(root, "file")).toEqual({ entries: [], truncated: false });
});
