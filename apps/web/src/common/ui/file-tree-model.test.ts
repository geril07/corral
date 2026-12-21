import { expect, test } from "vite-plus/test";
import {
  buildFileTree,
  collectFolderPaths,
  flattenFileTree,
  type FileTreeEntry,
} from "./file-tree-model.ts";

const entries: FileTreeEntry[] = [
  { path: "README.md", status: "M", additions: 2, deletions: 1 },
  { path: "src/app.ts", status: "M", additions: 10, deletions: 3 },
  { path: "src/lib/util.ts", status: "A", additions: 5, deletions: 0 },
  { path: "src/lib/index.ts", status: "M", additions: 1, deletions: 1 },
  { path: "test/app.test.ts", status: "D", additions: 0, deletions: 20 },
];

test("groups files into folders before files with stable names", () => {
  const tree = buildFileTree(entries);
  expect(tree.map((node) => `${node.kind}:${node.name}`)).toEqual([
    "folder:src",
    "folder:test",
    "file:README.md",
  ]);
  const src = tree[0];
  expect(src?.kind).toBe("folder");
  if (src?.kind !== "folder") return;
  expect(src.children.map((node) => `${node.kind}:${node.name}`)).toEqual([
    "folder:lib",
    "file:app.ts",
  ]);
  expect(collectFolderPaths(tree)).toEqual(["src", "src/lib", "test"]);
});

test("flattening skips children of collapsed folders and keeps depth/parent", () => {
  const tree = buildFileTree(entries);
  const all = flattenFileTree(tree, new Set());
  expect(all.map((row) => `${row.depth}:${row.node.path}`)).toEqual([
    "0:src",
    "1:src/lib",
    "2:src/lib/index.ts",
    "2:src/lib/util.ts",
    "1:src/app.ts",
    "0:test",
    "1:test/app.test.ts",
    "0:README.md",
  ]);
  const collapsed = flattenFileTree(tree, new Set(["src"]));
  expect(collapsed.map((row) => row.node.path)).toEqual([
    "src",
    "test",
    "test/app.test.ts",
    "README.md",
  ]);
  const lib = collapsed.find((row) => row.node.path === "test/app.test.ts");
  expect(lib?.parentFolder).toBe("test");
});
