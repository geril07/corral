import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { commitFile, initRepo, runGit, writeFiles } from "../../test/git-repo.ts";
import {
  capDiff,
  countLines,
  InvalidGitRefError,
  MAX_DIFF_CHARACTERS,
  mergeChangedFiles,
  newFilePatch,
  parseNameStatus,
  parseNumstat,
  quotePatchPath,
  readChanges,
  readFileDiff,
  readSingleChangeFile,
  resolveCommitRef,
  splitLines,
  untrackedPaths,
  validateGitRef,
} from "./diff.ts";

test("name-status parses a modification, a rename with its score and a copy", () => {
  expect(parseNameStatus("M\0src/a.ts\0R100\0old.ts\0new.ts\0C075\0one.ts\0two.ts\0")).toEqual([
    { status: "M", path: "src/a.ts", oldPath: null },
    { status: "R", path: "new.ts", oldPath: "old.ts" },
    // A copy adds a file, so it is listed as an addition.
    { status: "A", path: "two.ts", oldPath: null },
  ]);
});

test("name-status maps the letters without one of their own onto modification", () => {
  expect(parseNameStatus("T\0mode.sh\0U\0conflict.txt\0A\0added.txt\0D\0gone.txt\0")).toEqual([
    { status: "M", path: "mode.sh", oldPath: null },
    { status: "M", path: "conflict.txt", oldPath: null },
    { status: "A", path: "added.txt", oldPath: null },
    { status: "D", path: "gone.txt", oldPath: null },
  ]);
});

test("numstat keys a rename by its new path and reads a binary file's dashes", () => {
  const counts = parseNumstat("3\t2\tsrc/a.ts\0-\t-\t\0old.bin\0new.bin\0");
  expect(counts.get("src/a.ts")).toEqual({ additions: 3, deletions: 2, binary: false });
  expect(counts.get("new.bin")).toEqual({ additions: 0, deletions: 0, binary: true });
  expect(counts.get("old.bin")).toBeUndefined();
});

test("merging sorts by path and gives a file git counted nothing for zeros", () => {
  const files = mergeChangedFiles(
    [
      { status: "M", path: "README.md", oldPath: null },
      { status: "R", path: "renamed.ts", oldPath: "before.ts" },
    ],
    new Map([["README.md", { additions: 1, deletions: 1, binary: false }]]),
  );
  expect(files).toEqual([
    {
      path: "README.md",
      oldPath: null,
      status: "M",
      additions: 1,
      deletions: 1,
      binary: false,
      partial: false,
      note: null,
    },
    {
      path: "renamed.ts",
      oldPath: "before.ts",
      status: "R",
      additions: 0,
      deletions: 0,
      binary: false,
      partial: false,
      note: null,
    },
  ]);
});

test("untracked paths leave out a rename's original path", () => {
  expect(
    untrackedPaths("?? new.txt\0R  moved.txt\0before.txt\0 M changed.txt\0?? b/c.txt\0"),
  ).toEqual(["new.txt", "b/c.txt"]);
});

test("an untracked file is patched as a new file, with or without a final newline", () => {
  const patch = newFilePatch("notes/a.txt", Buffer.from("one\ntwo\n"));
  expect(patch.binary).toBe(false);
  expect(patch.text).toBe(
    [
      "diff --git a/notes/a.txt b/notes/a.txt",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/notes/a.txt",
      "@@ -0,0 +1,2 @@",
      "+one",
      "+two",
      "",
    ].join("\n"),
  );

  const unterminated = newFilePatch("no-newline.txt", Buffer.from("only"));
  expect(unterminated.text).toContain("+only\n\\ No newline at end of file\n");
  expect(unterminated.text).toContain("@@ -0,0 +1,1 @@");
});

test("an untracked file with a NUL byte is binary, and an empty one has an empty patch", () => {
  expect(newFilePatch("blob.bin", Buffer.from([0x89, 0x00, 0x01]))).toEqual({
    text: null,
    binary: true,
    truncated: false,
  });
  expect(newFilePatch("empty.txt", Buffer.from("")).text).not.toContain("@@");
});

test("splitLines is the line count a patch adds", () => {
  expect(splitLines("")).toEqual([]);
  expect(splitLines("a\n")).toEqual(["a"]);
  expect(splitLines("a\nb")).toEqual(["a", "b"]);
  expect(splitLines("a\n\n")).toEqual(["a", ""]);
});

test("a diff longer than the cap is cut at a line boundary and flagged", () => {
  const long = `${"x".repeat(100)}\n`.repeat(Math.ceil(MAX_DIFF_CHARACTERS / 101) + 10);
  const capped = capDiff(long);
  expect(capped.truncated).toBe(true);
  expect(capped.text.length).toBeLessThanOrEqual(MAX_DIFF_CHARACTERS);
  expect(capped.text.endsWith("\n")).toBe(true);
  expect(capDiff("short\n")).toEqual({ text: "short\n", truncated: false });
});

test("numstat keeps a path that holds a tab", () => {
  const counts = parseNumstat("1\t2\ttab\tname.txt\0-\t-\t\0old\tone.bin\0new\tone.bin\0");
  expect(counts.get("tab\tname.txt")).toEqual({ additions: 1, deletions: 2, binary: false });
  expect(counts.get("new\tone.bin")).toEqual({ additions: 0, deletions: 0, binary: true });
});

test("countLines does not open an empty line after a trailing newline", () => {
  expect(countLines(Buffer.from(""))).toBe(0);
  expect(countLines(Buffer.from("a\n"))).toBe(1);
  expect(countLines(Buffer.from("a\nb"))).toBe(2);
  expect(countLines(Buffer.from("a\n\n"))).toBe(2);
});

test("a path with a tab or a quote is quoted in the patch header", () => {
  const patch = newFilePatch("tab\tname.txt", Buffer.from("x\n"));
  expect(patch.text).toContain('+++ "b/tab\\tname.txt"');
  expect(patch.text).toContain('diff --git "a/tab\\tname.txt" "b/tab\\tname.txt"');
  expect(quotePatchPath("plain.txt")).toBe("plain.txt");
});

test("a symlink patch is git's mode 120000 with the target as the content", () => {
  const patch = newFilePatch("link", Buffer.from("../outside/secret"), "120000");
  expect(patch.binary).toBe(false);
  expect(patch.truncated).toBe(false);
  expect(patch.text).toContain("new file mode 120000");
  expect(patch.text).toContain("@@ -0,0 +1,1 @@");
  expect(patch.text).toContain("+../outside/secret");
  expect(patch.text).toContain("\\ No newline at end of file");
});

test("a long new file is cut inside the cap with the hunk counting what is really there", () => {
  const patch = newFilePatch("big.txt", Buffer.from("x\n".repeat(400_000)));
  expect(patch.truncated).toBe(true);
  const text = patch.text ?? "";
  expect(text.length).toBeLessThanOrEqual(MAX_DIFF_CHARACTERS);
  const header = /@@ -0,0 \+1,(\d+) @@/.exec(text);
  const body = text
    .slice(text.indexOf("@@"))
    .split("\n")
    .filter((line) => line.startsWith("+"));
  expect(header?.[1]).toBe(String(body.length));
  expect(body.length).toBeLessThan(400_000);
});

test("a capped tracked patch is cut at a hunk boundary when one is inside the cap", () => {
  const body = "+x".repeat(300_000);
  const patch = [
    "diff --git a/x b/x",
    "--- a/x",
    "+++ b/x",
    `@@ -1,1 +1,${body.length + 1} @@`,
    body,
    "@@ -5,1 +5,2 @@",
    "+second hunk",
    "",
  ].join("\n");
  const capped = capDiff(patch);
  expect(capped.truncated).toBe(true);
  expect(capped.text).not.toContain("second hunk");
  expect(capped.text.endsWith("\n")).toBe(true);
  // What is left is a complete first hunk, not a body with a header that promises more.
  expect(capped.text.trimEnd().split("\n@@ ").length).toBe(1);
});

test("validateGitRef and resolveCommitRef reject option injection, control chars, empty refs and non-commits", async () => {
  const dir = mkdtempSync(join(tmpdir(), "corral-diff-refs-"));
  try {
    const repo = initRepo(dir);
    const blobSha = runGit(repo, "rev-parse", "HEAD:README.md").trim();

    for (const bad of [
      "-n",
      "--help",
      "--output=/tmp/pwn",
      "",
      "   ",
      "main\0",
      "main\n",
      "\x07main",
    ]) {
      expect(() => validateGitRef(bad)).toThrow(InvalidGitRefError);
      await expect(resolveCommitRef(repo, bad)).rejects.toThrow(InvalidGitRefError);
    }

    await expect(resolveCommitRef(repo, "does-not-exist")).rejects.toThrow(InvalidGitRefError);
    await expect(resolveCommitRef(repo, blobSha)).rejects.toThrow(InvalidGitRefError);

    const headSha = runGit(repo, "rev-parse", "HEAD").trim();
    await expect(resolveCommitRef(repo, "HEAD")).resolves.toBe(headSha);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("uncommitted mode handles an unborn HEAD repo with staged and untracked files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "corral-diff-unborn-"));
  try {
    runGit(dir, "init", "-b", "main");
    writeFiles(dir, { "staged.txt": "alpha\nbeta\n", "untracked.txt": "gamma\n" });
    runGit(dir, "add", "staged.txt");

    const result = await readChanges(dir, {
      worktree: false,
      defaultBaseBranch: "main",
      compare: { kind: "uncommitted" },
    });

    expect(result.base).toEqual({ commit: null, label: "no commits yet", fallback: null });
    expect(result.headCommit).toBeNull();
    expect(result.files.map((f) => [f.status, f.path, f.additions])).toEqual([
      ["A", "staged.txt", 2],
      ["A", "untracked.txt", 1],
    ]);

    const stagedFile = result.files.find((f) => f.path === "staged.txt");
    expect(stagedFile).toBeDefined();
    const diff = await readFileDiff(dir, result.base, stagedFile!, result.headCommit);
    expect(diff.text).toContain("+alpha");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("refs mode handles disjoint histories by diffing base directly against head", async () => {
  const dir = mkdtempSync(join(tmpdir(), "corral-diff-disjoint-"));
  try {
    const repo = initRepo(dir);
    runGit(repo, "switch", "--orphan", "orphan-branch");
    commitFile(repo, "orphan.txt", "isolated\n");

    const result = await readChanges(repo, {
      worktree: false,
      defaultBaseBranch: "main",
      compare: { kind: "refs", baseRef: "main", headRef: "orphan-branch" },
    });

    expect(result.base.fallback).toContain("no merge base");
    expect(result.headCommit).toBe(runGit(repo, "rev-parse", "orphan-branch").trim());
    expect(result.files.map((f) => [f.status, f.path])).toEqual([
      ["D", "README.md"],
      ["A", "orphan.txt"],
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("branch mode with explicit baseRef falls back on disjoint histories and on unborn HEAD", async () => {
  const dir = mkdtempSync(join(tmpdir(), "corral-diff-branch-fallback-"));
  try {
    const repo = initRepo(dir);
    // Disjoint history: orphan branch with its own commit has no merge base with `main`.
    runGit(repo, "switch", "--orphan", "disjoint");
    commitFile(repo, "disjoint.txt", "only here\n");
    writeFiles(repo, { "dirty.txt": "uncommitted\n" });

    const disjointResult = await readChanges(repo, {
      worktree: false,
      defaultBaseBranch: "main",
      compare: { kind: "branch", baseRef: "main" },
    });
    expect(disjointResult.base.label).toBe("HEAD");
    expect(disjointResult.base.commit).toBe(runGit(repo, "rev-parse", "HEAD").trim());
    expect(disjointResult.base.fallback).toContain("has no merge base with HEAD");
    expect(disjointResult.headCommit).toBeNull();
    expect(disjointResult.files.map((f) => f.path)).toEqual(["dirty.txt"]);

    // Unborn HEAD while `main` still resolves to a commit.
    runGit(repo, "switch", "--orphan", "unborn-branch");
    writeFiles(repo, { "staged-unborn.txt": "first\n" });
    runGit(repo, "add", "staged-unborn.txt");

    const unbornResult = await readChanges(repo, {
      worktree: false,
      defaultBaseBranch: "main",
      compare: { kind: "branch", baseRef: "main" },
    });
    expect(unbornResult.base).toEqual({ commit: null, label: "no commits yet", fallback: null });
    expect(unbornResult.headCommit).toBeNull();
    expect(unbornResult.files.map((f) => [f.status, f.path])).toEqual([
      ["A", "dirty.txt"],
      ["A", "staged-unborn.txt"],
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readSingleChangeFile resolves renamed, deleted, modified, binary, and untracked files across compare modes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "corral-diff-single-"));
  try {
    const repo = initRepo(dir);
    writeFiles(repo, {
      "rename-me.txt": "same line\n",
      "delete-me.txt": "bye\n",
      "modify-me.txt": "before\n",
    });
    runGit(repo, "add", ".");
    runGit(repo, "commit", "-m", "seed files");

    runGit(repo, "switch", "-c", "feat");
    runGit(repo, "mv", "rename-me.txt", "renamed.txt");
    runGit(repo, "rm", "delete-me.txt");
    writeFiles(repo, { "modify-me.txt": "before\nafter\n" });
    writeFileSync(join(repo, "bin.dat"), Buffer.from([0x00, 0x01, 0x02]));
    runGit(repo, "add", ".");
    runGit(repo, "commit", "-m", "feature changes");

    // Uncommitted edit + untracked file on top of `feat`.
    writeFiles(repo, {
      "modify-me.txt": "before\nafter\nworking\n",
      "untracked.txt": "fresh\n",
    });

    // `refs` mode: commit-to-commit handles renamed, deleted, modified, binary; excludes untracked.
    const refsCompare = { kind: "refs" as const, baseRef: "main", headRef: "feat" };
    const [renamedRef, deletedRef, modifiedRef, binaryRef] = await Promise.all([
      readSingleChangeFile(repo, "renamed.txt", {
        worktree: false,
        defaultBaseBranch: "main",
        compare: refsCompare,
      }),
      readSingleChangeFile(repo, "delete-me.txt", {
        worktree: false,
        defaultBaseBranch: "main",
        compare: refsCompare,
      }),
      readSingleChangeFile(repo, "modify-me.txt", {
        worktree: false,
        defaultBaseBranch: "main",
        compare: refsCompare,
      }),
      readSingleChangeFile(repo, "bin.dat", {
        worktree: false,
        defaultBaseBranch: "main",
        compare: refsCompare,
      }),
    ]);

    expect(renamedRef.file?.status).toBe("R");
    expect(
      (await readFileDiff(repo, renamedRef.base, renamedRef.file!, renamedRef.headCommit)).text,
    ).toContain("rename from rename-me.txt");

    expect(deletedRef.file?.status).toBe("D");
    expect(
      (await readFileDiff(repo, deletedRef.base, deletedRef.file!, deletedRef.headCommit)).text,
    ).toContain("-bye");

    expect(modifiedRef.file?.status).toBe("M");
    const modifiedDiff = await readFileDiff(
      repo,
      modifiedRef.base,
      modifiedRef.file!,
      modifiedRef.headCommit,
    );
    expect(modifiedDiff.text).toContain("+after");
    expect(modifiedDiff.text).not.toContain("+working");

    expect(binaryRef.file?.status).toBe("A");
    expect(
      await readFileDiff(repo, binaryRef.base, binaryRef.file!, binaryRef.headCommit),
    ).toMatchObject({ binary: true, text: null, size: 3 });

    const missingInRefs = await readSingleChangeFile(repo, "untracked.txt", {
      worktree: false,
      defaultBaseBranch: "main",
      compare: refsCompare,
    });
    expect(missingInRefs.file).toBeUndefined();

    // `uncommitted` mode: sees working-tree edit and untracked file, excludes already-committed rename.
    const uncommittedCompare = { kind: "uncommitted" as const };
    const untracked = await readSingleChangeFile(repo, "untracked.txt", {
      worktree: false,
      defaultBaseBranch: "main",
      compare: uncommittedCompare,
    });
    expect(untracked.file).toMatchObject({ path: "untracked.txt", status: "A", additions: 1 });
    expect(
      (await readFileDiff(repo, untracked.base, untracked.file!, untracked.headCommit)).text,
    ).toContain("+fresh");

    const committedRenameInUncommitted = await readSingleChangeFile(repo, "renamed.txt", {
      worktree: false,
      defaultBaseBranch: "main",
      compare: uncommittedCompare,
    });
    expect(committedRenameInUncommitted.file).toBeUndefined();

    // `branch` mode: sees committed rename, deletion, binary, and untracked file together.
    const branchCompare = { kind: "branch" as const, baseRef: "main" };
    const branchRename = await readSingleChangeFile(repo, "renamed.txt", {
      worktree: false,
      defaultBaseBranch: "main",
      compare: branchCompare,
    });
    expect(branchRename.file).toMatchObject({
      path: "renamed.txt",
      oldPath: "rename-me.txt",
      status: "R",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
