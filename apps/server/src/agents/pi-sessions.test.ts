import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { readPiSessionTitle } from "./pi-sessions.ts";

const HEADER = JSON.stringify({
  type: "session",
  version: 3,
  id: "019fb4b5-28f1-70fa-be76-253cee86f669",
  timestamp: "2026-07-30T20:26:39.217Z",
  cwd: "/work/app",
});

function message(role: string, text: string): string {
  return JSON.stringify({
    type: "message",
    id: "entry",
    message: { role, content: [{ type: "text", text }] },
  });
}

function sessionInfo(name: string): string {
  return JSON.stringify({ type: "session_info", id: "info", parentId: null, name });
}

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "corral-pi-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("the first user message names the session when no rename exists", async () => {
  const path = join(root, "session.jsonl");
  writeFileSync(
    path,
    [
      HEADER,
      JSON.stringify({ type: "model_change", provider: "deepseek", modelId: "deepseek-v4-flash" }),
      message("assistant", "ready"),
      message("user", "Fix the focus return"),
      message("user", "A later question"),
    ].join("\n"),
  );
  expect(await readPiSessionTitle(path)).toEqual({ firstUserText: "Fix the focus return" });
});

test("the latest session_info name within the prefix wins over the first user line", async () => {
  const path = join(root, "session.jsonl");
  writeFileSync(
    path,
    [
      HEADER,
      sessionInfo("Draft title"),
      message("user", "Fix the focus return"),
      sessionInfo("  Restore sidebar drafts  "),
    ].join("\n"),
  );
  expect(await readPiSessionTitle(path)).toEqual({
    title: "Restore sidebar drafts",
    firstUserText: "Fix the focus return",
  });
});

test("a session_info with an empty name clears an earlier rename", async () => {
  const path = join(root, "session.jsonl");
  writeFileSync(
    path,
    [
      HEADER,
      sessionInfo("Draft title"),
      message("user", "Fix the focus return"),
      sessionInfo(""),
    ].join("\n"),
  );
  expect(await readPiSessionTitle(path)).toEqual({ firstUserText: "Fix the focus return" });
});

test("a session_info without a name field clears an earlier rename", async () => {
  const path = join(root, "session.jsonl");
  writeFileSync(
    path,
    [
      HEADER,
      sessionInfo("Draft title"),
      JSON.stringify({ type: "session_info", id: "info", parentId: null }),
    ].join("\n"),
  );
  expect(await readPiSessionTitle(path)).toEqual({});
});

test("a user message outside the bounded prefix is not found", async () => {
  const path = join(root, "session.jsonl");
  writeFileSync(
    path,
    [
      HEADER,
      JSON.stringify({
        type: "message",
        id: "filler",
        message: { role: "system", content: "x".repeat(200 * 1024) },
      }),
      message("user", "Beyond the bound"),
    ].join("\n"),
  );
  expect(await readPiSessionTitle(path)).toEqual({});
});

test("a missing file has no title and no first user message", async () => {
  expect(await readPiSessionTitle(join(root, "absent.jsonl"))).toEqual({});
});
