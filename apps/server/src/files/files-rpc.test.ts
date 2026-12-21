import { ConfigState } from "@corral/protocol/config";
import { FILE_PREVIEW_LIMITS, type FileResolution } from "@corral/protocol/rpc";
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { addTask } from "../../test/project-fixture.ts";
import { FILE_LIST_MAX_ENTRIES } from "./files-service.ts";
import { useServer, within } from "../../test/server-fixture.ts";

const server = useServer();
const SIZE = { cols: 80, rows: 24 };

// The editor precedence is `editor.command`, `$VISUAL`, `$EDITOR`: clear the developer's own
// variables so a machine with `VISUAL=nvim` runs the same test as one without.
beforeEach(() => {
  vi.stubEnv("VISUAL", "");
  vi.stubEnv("EDITOR", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
});
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);

/** A task whose workspace is the repository itself, with the files a chat message would name. */
async function localTask() {
  const { api, repo, task } = await addTask(server, "Local links", "main-worktree");
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src", "app.ts"), "const answer = 42;\n");
  writeFileSync(join(repo, "shot.png"), PNG);
  writeFileSync(join(repo, "clip.mp4"), Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]));
  return { api, repo, task };
}

type Api = Awaited<ReturnType<typeof localTask>>["api"];

/** Writes `settings.json` and waits until the server has read it. */
async function configure(api: Api, text: string): Promise<ConfigState> {
  const updates = await api.config.watch();
  await updates.next();
  await mkdir(server.configDir, { recursive: true });
  await writeFile(join(server.configDir, "settings.json"), text);
  return ConfigState.parse((await within(updates.next(), "the config change")).value);
}

/** An editor that records the argv it was run with, so a launch is observable from disk. */
function fakeEditor(name = "fake-editor", hold = false): { path: string; log: string } {
  const path = join(server.scratchDir, name);
  const log = join(server.scratchDir, `${name}.log`);
  writeFileSync(
    path,
    `#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\n${hold ? "exec sleep 60\n" : ""}`,
  );
  chmodSync(path, 0o755);
  return { path, log };
}

/** What each candidate became: its path when it resolved, its status otherwise. */
const results = (resolutions: readonly FileResolution[]) =>
  resolutions.map((resolution) =>
    resolution.status === "ok" ? resolution.target.path : resolution,
  );

test("resolve answers a target, a miss and a refusal per candidate", async () => {
  const { api, repo, task } = await localTask();
  const outside = join(server.scratchDir, "secret.txt");
  writeFileSync(outside, "secret\n");
  symlinkSync(outside, join(repo, "escape.txt"));

  const { results: resolved } = await api.files.resolve({
    scope: { taskId: task.id, workspaceRevision: 0 },
    paths: ["src/app.ts", "src/missing.ts", "../outside.txt", outside, "escape.txt", "src"],
  });

  expect(results(resolved)).toEqual([
    "src/app.ts",
    { status: "missing", requested: "src/missing.ts" },
    { status: "outside", requested: "../outside.txt" },
    { status: "outside", requested: outside },
    { status: "outside", requested: "escape.txt" },
    "src",
  ]);
  expect(resolved[0]).toMatchObject({
    status: "ok",
    target: { requested: "src/app.ts", path: "src/app.ts", name: "app.ts", kind: "file" },
  });
  expect(resolved[5]).toMatchObject({ status: "ok", target: { kind: "directory" } });
});

test("resolve marks what one message can preview inline", async () => {
  const { api, task } = await localTask();
  const { results: resolved } = await api.files.resolve({
    scope: { taskId: task.id, workspaceRevision: 0 },
    paths: ["shot.png", "clip.mp4", "src/app.ts"],
  });
  expect(resolved).toMatchObject([
    { status: "ok", target: { media: "image", mime: "image/png", previewable: true } },
    { status: "ok", target: { media: "video", mime: "video/mp4", previewable: true } },
    { status: "ok", target: { media: null, mime: null, previewable: false } },
  ]);
});

test("read serves an image's bytes over the authenticated channel, base64", async () => {
  const { api, task } = await localTask();
  const bytes = await api.files.read({
    scope: { taskId: task.id, workspaceRevision: 0 },
    path: "shot.png",
  });

  expect(bytes).toMatchObject({ path: "shot.png", media: "image", mime: "image/png" });
  expect(Buffer.from(bytes.bytes, "base64")).toEqual(PNG);
});

test("read refuses a path outside the workspace with the typed error, not a 404", async () => {
  const { api, task } = await localTask();
  await expect(
    api.files.read({ scope: { taskId: task.id, workspaceRevision: 0 }, path: "/etc/hostname" }),
  ).rejects.toMatchObject({
    code: "FILE_OUTSIDE_WORKSPACE",
    data: { path: "/etc/hostname" },
  });
  await expect(
    api.files.read({
      scope: { taskId: task.id, workspaceRevision: 0 },
      path: "../../etc/hostname",
    }),
  ).rejects.toMatchObject({ code: "FILE_OUTSIDE_WORKSPACE" });
});

test("read refuses a directory, a non-previewable type and an oversized file", async () => {
  const { api, repo, task } = await localTask();
  await expect(
    api.files.read({ scope: { taskId: task.id, workspaceRevision: 0 }, path: "src" }),
  ).rejects.toMatchObject({
    code: "FILE_IS_DIRECTORY",
  });
  await expect(
    api.files.read({ scope: { taskId: task.id, workspaceRevision: 0 }, path: "src/app.ts" }),
  ).rejects.toMatchObject({
    code: "FILE_TYPE_UNSUPPORTED",
  });

  // One byte past the image bound: resolvable, but never served, and no broken frame either.
  const big = Buffer.alloc(FILE_PREVIEW_LIMITS.image + 1);
  writeFileSync(join(repo, "big.png"), big);
  await expect(
    api.files.read({ scope: { taskId: task.id, workspaceRevision: 0 }, path: "big.png" }),
  ).rejects.toMatchObject({
    code: "FILE_TOO_LARGE",
    data: {
      path: "big.png",
      size: FILE_PREVIEW_LIMITS.image + 1,
      limit: FILE_PREVIEW_LIMITS.image,
    },
  });
  const { results: resolved } = await api.files.resolve({
    scope: { taskId: task.id, workspaceRevision: 0 },
    paths: ["big.png"],
  });
  expect(resolved[0]).toMatchObject({ status: "ok", target: { previewable: false } });
});

test("openEditor runs a resolved file through editor.command as a task-owned terminal", async () => {
  const { api, repo, task } = await localTask();
  const editor = fakeEditor("fake-editor-hold", true);
  await configure(api, JSON.stringify({ editor: { command: `${editor.path} {file}:{line}` } }));

  const opened = await api.files.openEditor({
    scope: { taskId: task.id, workspaceRevision: 0 },
    path: "src/app.ts",
    line: 12,
    size: SIZE,
  });

  const terminal = (await api.terminals.list()).find((each) => each.id === opened.terminalId);
  expect(terminal).toMatchObject({
    command: editor.path,
    args: [`${join(repo, "src", "app.ts")}:12`],
    cwd: repo,
    taskId: task.id,
  });
  // The process really ran with that argv, not just a record of it.
  await vi.waitFor(() =>
    expect(readFileSync(editor.log, "utf8").trim()).toBe(`${join(repo, "src", "app.ts")}:12`),
  );
});

test("openEditor cleans up its task terminal automatically when a quick-exiting editor finishes", async () => {
  const { api, repo, task } = await localTask();
  const editor = fakeEditor("fake-editor-quick", false);
  await configure(api, JSON.stringify({ editor: { command: `${editor.path} {file}` } }));

  const opened = await api.files.openEditor({
    scope: { taskId: task.id, workspaceRevision: 0 },
    path: "src/app.ts",
    size: SIZE,
  });

  await vi.waitFor(() =>
    expect(readFileSync(editor.log, "utf8").trim()).toBe(join(repo, "src", "app.ts")),
  );
  await vi.waitFor(async () => {
    expect(
      (await api.terminals.list()).find((each) => each.id === opened.terminalId),
    ).toBeUndefined();
  });
});

test("openEditor falls back to $EDITOR, and a path outside the workspace is refused", async () => {
  const { api, repo, task } = await localTask();
  const editor = fakeEditor("fake-editor-env", true);
  vi.stubEnv("EDITOR", editor.path);

  const opened = await api.files.openEditor({
    scope: { taskId: task.id, workspaceRevision: 0 },
    path: "shot.png",
    size: SIZE,
  });
  const terminal = (await api.terminals.list()).find((each) => each.id === opened.terminalId);
  expect(terminal).toMatchObject({ command: editor.path, cwd: repo, taskId: task.id });

  await expect(
    api.files.openEditor({
      scope: { taskId: task.id, workspaceRevision: 0 },
      path: "../outside.txt",
      size: SIZE,
    }),
  ).rejects.toMatchObject({ code: "FILE_OUTSIDE_WORKSPACE" });
});

test("openEditor refuses with a reason when nothing is configured or the editor is missing", async () => {
  const { api, task } = await localTask();
  await expect(
    api.files.openEditor({
      scope: { taskId: task.id, workspaceRevision: 0 },
      path: "src/app.ts",
      size: SIZE,
    }),
  ).rejects.toMatchObject({
    code: "EDITOR_UNSET",
    data: { reason: expect.stringContaining("editor.command") },
  });

  await configure(
    api,
    JSON.stringify({ editor: { command: join(server.scratchDir, "no-such-editor") } }),
  );
  await expect(
    api.files.openEditor({
      scope: { taskId: task.id, workspaceRevision: 0 },
      path: "src/app.ts",
      size: SIZE,
    }),
  ).rejects.toMatchObject({ code: "EDITOR_NOT_FOUND" });
});

test("search matches full paths, honors ignores, and refuses escaping symlinks", async () => {
  const { api, repo, task } = await localTask();
  mkdirSync(join(repo, "apps", "web", "src", "modules", "chat"), { recursive: true });
  writeFileSync(
    join(repo, "apps", "web", "src", "modules", "chat", "chat-attachments.tsx"),
    "export {};\n",
  );
  mkdirSync(join(repo, "docs"), { recursive: true });
  writeFileSync(join(repo, "docs", "说明 笔记.md"), "# notes\n");
  writeFileSync(join(repo, "docs", "my notes.md"), "# notes\n");
  writeFileSync(join(repo, ".gitignore"), "ignored.txt\n");
  writeFileSync(join(repo, "ignored.txt"), "ignored\n");
  mkdirSync(join(repo, ".git", "info"), { recursive: true });
  writeFileSync(join(repo, ".git", "info", "exclude"), "info-excluded.txt\n");
  writeFileSync(join(repo, "info-excluded.txt"), "excluded\n");
  const outside = join(server.scratchDir, "search-secret.txt");
  writeFileSync(outside, "secret\n");
  symlinkSync(outside, join(repo, "escape.txt"));

  const scope = { taskId: task.id, workspaceRevision: 0 };
  for (const query of ["chatt", "chat/att", "chat att", "@chatt"]) {
    const result = await api.files.search({ scope, query });
    expect(result.entries.slice(0, 3).map((entry) => entry.path)).toContain(
      "apps/web/src/modules/chat/chat-attachments.tsx",
    );
    expect(result.entries[0]).toMatchObject({
      path: "apps/web/src/modules/chat/chat-attachments.tsx",
      name: "chat-attachments.tsx",
      kind: "file",
    });
  }

  const all = await api.files.search({ scope, query: "", limit: 80 });
  const paths = all.entries.map((entry) => entry.path);
  expect(paths).toContain("apps/web/src/modules/chat/chat-attachments.tsx");
  expect(paths).toContain("docs/my notes.md");
  expect(paths).toContain("docs/说明 笔记.md");
  expect(paths).not.toContain("ignored.txt");
  expect(paths).not.toContain("info-excluded.txt");
  expect(paths).not.toContain("escape.txt");
  expect(paths.some((path) => path === ".git" || path.startsWith(".git/"))).toBe(false);
  expect(all.truncated).toBe(false);
});

test("search resolves project, session and task scopes and enforces the workspace revision", async () => {
  const { api, project, repo, task } = await addTask(server, "Search scopes", "new-branch");
  writeFileSync(join(repo, "project-only.txt"), "main checkout\n");
  writeFileSync(join(task.workspacePath, "task-only.txt"), "worktree\n");
  const session = await api.sessions.start({ taskId: task.id, kind: "pi", size: SIZE });

  const byProject = await api.files.search({
    scope: { projectId: project.id },
    query: "project-only",
  });
  expect(byProject.entries.map((entry) => entry.path)).toEqual(["project-only.txt"]);
  expect(
    (await api.files.search({ scope: { projectId: project.id }, query: "task-only" })).entries,
  ).toEqual([]);

  const bySession = await api.files.search({
    scope: { sessionId: session.id },
    query: "task-only",
  });
  expect(bySession.entries.map((entry) => entry.path)).toEqual(["task-only.txt"]);

  const byTask = await api.files.search({
    scope: { taskId: task.id, workspaceRevision: task.workspaceRevision },
    query: "task-only",
  });
  expect(byTask.entries.map((entry) => entry.path)).toEqual(["task-only.txt"]);

  await expect(
    api.files.search({
      scope: { taskId: task.id, workspaceRevision: task.workspaceRevision + 1 },
      query: "",
    }),
  ).rejects.toMatchObject({ code: "WORKSPACE_CHANGED" });
  await expect(
    api.files.search({ scope: { projectId: "missing-project" }, query: "" }),
  ).rejects.toMatchObject({ code: "PROJECT_NOT_FOUND" });
  await expect(
    api.files.search({ scope: { sessionId: "missing-session" }, query: "" }),
  ).rejects.toMatchObject({ code: "SESSION_NOT_FOUND" });
});

test("search falls back to a bounded walk for a non-git scratch workspace", async () => {
  const api = await server.rpc();
  const task = await api.tasks.create({
    projectId: null,
    title: "Scratch search",
    workspace: { type: "scratch" },
  });
  mkdirSync(join(task.workspacePath, "src"), { recursive: true });
  writeFileSync(join(task.workspacePath, "src", "app.ts"), "export {};\n");
  mkdirSync(join(task.workspacePath, ".git"), { recursive: true });
  writeFileSync(join(task.workspacePath, ".git", "config"), "[core]\n");
  mkdirSync(join(task.workspacePath, "node_modules", "pkg"), { recursive: true });
  writeFileSync(
    join(task.workspacePath, "node_modules", "pkg", "index.js"),
    "module.exports = 1;\n",
  );

  const result = await api.files.search({
    scope: { taskId: task.id, workspaceRevision: 0 },
    query: "",
  });
  expect(result.entries.map((entry) => entry.path)).toEqual(["src/app.ts"]);
  expect(result.truncated).toBe(false);
});

test("readText reads a workspace text file, reports lines, and handles an empty file", async () => {
  const { api, task } = await localTask();
  const scope = { taskId: task.id, workspaceRevision: 0 };
  const text = await api.files.readText({ scope, path: "src/app.ts" });
  expect(text).toMatchObject({
    path: "src/app.ts",
    name: "app.ts",
    size: "const answer = 42;\n".length,
    binary: false,
    truncated: false,
    lineCount: 1,
    text: "const answer = 42;\n",
  });
  expect(text.mtimeMs).toBeGreaterThan(0);
});

test("readText returns an empty text for an empty file and zero lines", async () => {
  const { api, repo, task } = await localTask();
  writeFileSync(join(repo, "empty.txt"), "");
  const text = await api.files.readText({
    scope: { taskId: task.id, workspaceRevision: 0 },
    path: "empty.txt",
  });
  expect(text).toMatchObject({
    path: "empty.txt",
    name: "empty.txt",
    size: 0,
    binary: false,
    truncated: false,
    lineCount: 0,
    text: "",
  });
});

test("readText marks a binary file from a NUL byte in its first 8 KiB", async () => {
  const { api, repo, task } = await localTask();
  writeFileSync(join(repo, "blob.bin"), Buffer.from([0x41, 0x00, 0x42]));
  const binary = await api.files.readText({
    scope: { taskId: task.id, workspaceRevision: 0 },
    path: "blob.bin",
  });
  expect(binary).toMatchObject({
    path: "blob.bin",
    name: "blob.bin",
    size: 3,
    binary: true,
    truncated: false,
    lineCount: 0,
    text: null,
  });

  // A NUL after the sniff window is text, not binary.
  const late = Buffer.alloc(9000, 0x61);
  late[9000 - 1] = 0x00;
  writeFileSync(join(repo, "late.txt"), late);
  const text = await api.files.readText({
    scope: { taskId: task.id, workspaceRevision: 0 },
    path: "late.txt",
  });
  expect(text).toMatchObject({ binary: false, truncated: false, lineCount: 1 });
  expect(text.text).toHaveLength(9000);
});

test("readText truncates a file over 1 MiB at a clean line boundary and keeps the full size", async () => {
  const { api, repo, task } = await localTask();
  const line = `${"x".repeat(95)}\n`;
  const original = line.repeat(12000);
  writeFileSync(join(repo, "big.txt"), original);
  const text = await api.files.readText({
    scope: { taskId: task.id, workspaceRevision: 0 },
    path: "big.txt",
  });
  expect(text).toMatchObject({
    path: "big.txt",
    name: "big.txt",
    size: original.length,
    binary: false,
    truncated: true,
  });
  expect(text.text).not.toBeNull();
  const returned = text.text ?? "";
  expect(new TextEncoder().encode(returned).byteLength).toBeLessThanOrEqual(1024 * 1024);
  expect(returned.length).toBe(10922 * 96);
  expect(returned.endsWith("\n")).toBe(true);
  expect(original.startsWith(returned)).toBe(true);
  expect(text.lineCount).toBe(10922);
});

test("readText refuses missing paths, outside paths and escaping symlinks", async () => {
  const { api, repo, task } = await localTask();
  const scope = { taskId: task.id, workspaceRevision: 0 };
  await expect(api.files.readText({ scope, path: "src/missing.ts" })).rejects.toMatchObject({
    code: "FILE_NOT_FOUND",
    data: { path: "src/missing.ts" },
  });
  await expect(api.files.readText({ scope, path: "../outside.txt" })).rejects.toMatchObject({
    code: "FILE_OUTSIDE_WORKSPACE",
    data: { path: "../outside.txt" },
  });
  await expect(api.files.readText({ scope, path: "/etc/hostname" })).rejects.toMatchObject({
    code: "FILE_OUTSIDE_WORKSPACE",
  });

  const outside = join(server.scratchDir, "read-text-secret.txt");
  writeFileSync(outside, "secret\n");
  symlinkSync(outside, join(repo, "escape-text.txt"));
  await expect(api.files.readText({ scope, path: "escape-text.txt" })).rejects.toMatchObject({
    code: "FILE_OUTSIDE_WORKSPACE",
    data: { path: "escape-text.txt" },
  });
  await expect(api.files.readText({ scope, path: "src" })).rejects.toMatchObject({
    code: "FILE_IS_DIRECTORY",
  });
});

test("readText works for session scopes, refuses a stale task revision and an unknown session", async () => {
  const { api, task } = await localTask();
  const session = await api.sessions.start({ taskId: task.id, kind: "pi", size: SIZE });
  const bySession = await api.files.readText({
    scope: { sessionId: session.id },
    path: "src/app.ts",
  });
  expect(bySession).toMatchObject({ path: "src/app.ts", text: "const answer = 42;\n" });

  await expect(
    api.files.readText({
      scope: { taskId: task.id, workspaceRevision: task.workspaceRevision + 1 },
      path: "src/app.ts",
    }),
  ).rejects.toMatchObject({ code: "WORKSPACE_CHANGED" });
  await expect(
    api.files.readText({ scope: { sessionId: "missing-session" }, path: "src/app.ts" }),
  ).rejects.toMatchObject({ code: "SESSION_NOT_FOUND" });
});

test("readText trims a split multi-byte UTF-8 character at the 1 MiB cap when there is no newline", async () => {
  const { api, repo, task } = await localTask();
  const scope = { taskId: task.id, workspaceRevision: task.workspaceRevision };
  // Place a 3-byte UTF-8 character (`€` = E2 82 AC) so it straddles the 1 MiB boundary.
  const lead = Buffer.alloc(1024 * 1024 - 1, 0x61);
  const full = Buffer.concat([lead, Buffer.from("€tail", "utf8")]);
  writeFileSync(join(repo, "single-line-utf8.txt"), full);

  const result = await api.files.readText({ scope, path: "single-line-utf8.txt" });
  expect(result.truncated).toBe(true);
  expect(result.binary).toBe(false);
  expect(result.size).toBe(full.byteLength);
  expect(result.text).toBe("a".repeat(1024 * 1024 - 1));
  expect(result.text?.includes("\uFFFD")).toBe(false);
});

test("list reads root and nested directories, sorted directories-first with .git hidden", async () => {
  const { api, repo, task } = await localTask();
  mkdirSync(join(repo, "src", "nested"), { recursive: true });
  writeFileSync(join(repo, "src", "Zeta.ts"), "export {};\n");
  writeFileSync(join(repo, "src", "alpha.ts"), "export {};\n");
  mkdirSync(join(repo, "Docs"), { recursive: true });
  writeFileSync(join(repo, "root-b.txt"), "b\n");
  writeFileSync(join(repo, "Root-a.txt"), "a\n");
  const scope = { taskId: task.id, workspaceRevision: task.workspaceRevision };

  const root = await api.files.list({ scope });
  expect(root.path).toBe("");
  expect(root.truncated).toBe(false);
  const names = root.entries.map((entry) => entry.name);
  expect(names).not.toContain(".git");
  const firstFile = root.entries.findIndex((entry) => entry.kind === "file");
  expect(root.entries.slice(0, firstFile).every((entry) => entry.kind === "directory")).toBe(true);
  expect(names.indexOf("Docs")).toBeLessThan(names.indexOf("src"));
  expect(names.indexOf("Root-a.txt")).toBeLessThan(names.indexOf("root-b.txt"));
  expect(root.entries.find((entry) => entry.name === "src")).toMatchObject({
    path: "src",
    kind: "directory",
    ignored: false,
  });
  expect(root.entries.find((entry) => entry.name === "shot.png")).toMatchObject({
    path: "shot.png",
    kind: "file",
    ignored: false,
  });

  const nested = await api.files.list({ scope, path: "src" });
  expect(nested.path).toBe("src");
  expect(nested.entries.map((entry) => entry.path)).toEqual([
    "src/nested",
    "src/alpha.ts",
    "src/app.ts",
    "src/Zeta.ts",
  ]);

  const fresh = await api.files.list({
    scope: {
      sessionId: (await api.sessions.start({ taskId: task.id, kind: "pi", size: SIZE })).id,
    },
  });
  expect(fresh.entries.some((entry) => entry.name === "src")).toBe(true);
});

test("list marks gitignored entries in one batch and stays clean for a non-git scratch workspace", async () => {
  const { api, repo, task } = await localTask();
  writeFileSync(join(repo, ".gitignore"), "ignored.txt\nignored-dir/\n");
  writeFileSync(join(repo, "ignored.txt"), "ignored\n");
  mkdirSync(join(repo, "ignored-dir"), { recursive: true });
  writeFileSync(join(repo, "ignored-dir", "inside.txt"), "ignored\n");
  writeFileSync(join(repo, "normal.txt"), "normal\n");
  const scope = { taskId: task.id, workspaceRevision: task.workspaceRevision };

  const listed = await api.files.list({ scope });
  const byName = new Map(listed.entries.map((entry) => [entry.name, entry]));
  expect(byName.get("ignored.txt")).toMatchObject({ kind: "file", ignored: true });
  expect(byName.get("ignored-dir")).toMatchObject({ kind: "directory", ignored: true });
  expect(byName.get("normal.txt")).toMatchObject({ kind: "file", ignored: false });
  expect(byName.get("src")).toMatchObject({ kind: "directory", ignored: false });

  // A directory with no ignored entries still exits 1 from check-ignore: an answer, not a failure.
  const noMatches = await api.files.list({ scope, path: "src" });
  expect(noMatches.entries.map((entry) => [entry.name, entry.ignored])).toEqual([
    ["app.ts", false],
  ]);

  const scratch = await api.tasks.create({
    projectId: null,
    title: "Scratch list",
    workspace: { type: "scratch" },
  });
  mkdirSync(join(scratch.workspacePath, "src"), { recursive: true });
  mkdirSync(join(scratch.workspacePath, ".git"), { recursive: true });
  writeFileSync(join(scratch.workspacePath, "src", "app.ts"), "export {};\n");
  const scratchList = await api.files.list({
    scope: { taskId: scratch.id, workspaceRevision: 0 },
  });
  expect(scratchList.entries.map((entry) => [entry.name, entry.ignored])).toEqual([["src", false]]);
});

test("list refuses traversal, absolute paths, non-directories and skips escaping symlinks", async () => {
  const { api, repo, task } = await localTask();
  const scope = { taskId: task.id, workspaceRevision: task.workspaceRevision };
  const outside = join(server.scratchDir, "list-outside");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "secret.txt"), "secret\n");
  symlinkSync(join(outside, "secret.txt"), join(repo, "escape-file.txt"));
  symlinkSync(outside, join(repo, "escape-dir"));
  symlinkSync(join(repo, "src", "app.ts"), join(repo, "alias.ts"));
  symlinkSync(join(repo, "missing-target.ts"), join(repo, "dangling.ts"));
  symlinkSync(outside, join(repo, "src", "escape-inside.txt"));
  symlinkSync(join(repo, "src"), join(repo, "alias-dir"));

  const root = await api.files.list({ scope });
  expect(root.entries.map((entry) => entry.name)).toContain("alias.ts");
  expect(root.entries.find((entry) => entry.name === "alias.ts")).toMatchObject({
    path: "alias.ts",
    kind: "file",
  });
  expect(root.entries.map((entry) => entry.name)).not.toContain("escape-file.txt");
  expect(root.entries.map((entry) => entry.name)).not.toContain("escape-dir");
  expect(root.entries.map((entry) => entry.name)).not.toContain("dangling.ts");
  expect(root.entries.find((entry) => entry.name === "alias-dir")).toMatchObject({
    path: "alias-dir",
    kind: "directory",
  });
  const aliasListing = await api.files.list({ scope, path: "alias-dir" });
  expect(aliasListing.path).toBe("alias-dir");
  expect(aliasListing.entries.find((entry) => entry.name === "app.ts")).toMatchObject({
    path: "alias-dir/app.ts",
    kind: "file",
  });

  await expect(api.files.list({ scope, path: "../outside" })).rejects.toMatchObject({
    code: "FILE_OUTSIDE_WORKSPACE",
  });
  await expect(api.files.list({ scope, path: "src/../../outside" })).rejects.toMatchObject({
    code: "FILE_OUTSIDE_WORKSPACE",
  });
  await expect(api.files.list({ scope, path: join(repo, "src") })).rejects.toMatchObject({
    code: "FILE_OUTSIDE_WORKSPACE",
  });
  await expect(api.files.list({ scope, path: "/etc" })).rejects.toMatchObject({
    code: "FILE_OUTSIDE_WORKSPACE",
  });
  await expect(api.files.list({ scope, path: "src/app.ts" })).rejects.toMatchObject({
    code: "FILE_NOT_FOUND",
  });
  await expect(api.files.list({ scope, path: "src/missing" })).rejects.toMatchObject({
    code: "FILE_NOT_FOUND",
  });
  await expect(
    api.files.list({
      scope: { taskId: task.id, workspaceRevision: task.workspaceRevision + 1 },
    }),
  ).rejects.toMatchObject({ code: "WORKSPACE_CHANGED" });
  await expect(api.files.list({ scope: { sessionId: "missing-session" } })).rejects.toMatchObject({
    code: "SESSION_NOT_FOUND",
  });
});

test("list refuses escaping symlinked directories and preserves gitignore marks under in-workspace aliases", async () => {
  const { api, repo, task } = await localTask();
  writeFileSync(join(repo, ".gitignore"), "src/ignored-inside.txt\nsrc/ignored-dir/\n");
  writeFileSync(join(repo, "src", "ignored-inside.txt"), "ignored\n");
  mkdirSync(join(repo, "src", "ignored-dir"), { recursive: true });
  writeFileSync(join(repo, "src", "ignored-dir", "nested.txt"), "ignored\n");
  symlinkSync(join(repo, "src"), join(repo, "alias-dir"));
  const outside = join(server.scratchDir, "list-escape-dir");
  mkdirSync(outside, { recursive: true });
  symlinkSync(outside, join(repo, "escape-dir"));
  const scope = { taskId: task.id, workspaceRevision: task.workspaceRevision };

  const listed = await api.files.list({ scope, path: "alias-dir" });
  expect(listed.path).toBe("alias-dir");
  const byName = new Map(listed.entries.map((entry) => [entry.name, entry]));
  expect(byName.get("ignored-inside.txt")).toMatchObject({
    path: "alias-dir/ignored-inside.txt",
    kind: "file",
    ignored: true,
  });
  expect(byName.get("ignored-dir")).toMatchObject({
    path: "alias-dir/ignored-dir",
    kind: "directory",
    ignored: true,
  });
  expect(byName.get("app.ts")).toMatchObject({ path: "alias-dir/app.ts", ignored: false });

  await expect(api.files.list({ scope, path: "escape-dir" })).rejects.toMatchObject({
    code: "FILE_OUTSIDE_WORKSPACE",
  });
});

test("list caps one directory and sets truncated", async () => {
  const { api, repo, task } = await localTask();
  mkdirSync(join(repo, "many"), { recursive: true });
  for (let index = 0; index < FILE_LIST_MAX_ENTRIES + 1; index += 1) {
    writeFileSync(join(repo, "many", `${String(index).padStart(4, "0")}.txt`), "x\n");
  }
  const listed = await api.files.list({
    scope: { taskId: task.id, workspaceRevision: task.workspaceRevision },
    path: "many",
  });
  expect(listed.path).toBe("many");
  expect(listed.truncated).toBe(true);
  expect(listed.entries).toHaveLength(FILE_LIST_MAX_ENTRIES);
  expect(listed.entries[0]).toMatchObject({ name: "0000.txt", path: "many/0000.txt" });
  expect(listed.entries.at(-1)).toMatchObject({ name: "1999.txt" });
});

test("an invalid editor.command drops only itself and is reported", async () => {
  const { api, task } = await localTask();
  const state = await configure(
    api,
    JSON.stringify({
      editor: { command: 'code "unterminated' },
      tasks: { branchPrefix: "work/" },
    }),
  );

  expect(state.problems).toMatchObject([
    { severity: "error", path: "editor.command", message: expect.stringContaining("unterminated") },
  ]);
  // The rest of the file still applies, and nothing is configured for the editor.
  expect(state.config.tasks.branchPrefix.value).toBe("work/");
  await expect(
    api.files.openEditor({
      scope: { taskId: task.id, workspaceRevision: 0 },
      path: "src/app.ts",
      size: SIZE,
    }),
  ).rejects.toMatchObject({ code: "EDITOR_UNSET" });
  expect(
    await api.files.resolve({ scope: { taskId: task.id, workspaceRevision: 0 }, paths: [] }),
  ).toEqual({ results: [] });
});
