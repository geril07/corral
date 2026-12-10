import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { GitError } from "../git/git.ts";
import { AgentToolSessions } from "./session-tools.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tools() {
  const root = await mkdtemp(join(tmpdir(), "corral-session-tools-"));
  roots.push(root);
  const created: Array<{ branch?: string; base?: string }> = [];
  const registry = new AgentToolSessions({
    tasks: {
      attachWorktree: async (caller) => {
        if (!caller.authorized())
          throw new GitError("the calling agent session is no longer active");
        return {
          workspacePath: "/w",
          branch: "b",
          changed: false,
          ownsWorktree: false,
        };
      },
      createWorktree: async (caller, input) => {
        if (!caller.authorized())
          throw new GitError("the calling agent session is no longer active");
        created.push(input);
        return {
          workspacePath: "/created",
          branch: input.branch ?? "generated",
          changed: true,
          ownsWorktree: true,
        };
      },
    },
    dataDir: root,
    home: root,
    mcpUrl: () => "http://127.0.0.1:1/mcp",
  });
  return { registry, created };
}

test("a token is scoped to its launch, reused by the session's second leg, and dies on revoke", async () => {
  const { registry } = await tools();
  const first = registry.begin("s", "t", "/launch");
  expect(first.env["CORRAL_MCP_TOKEN"]).toMatch(/^[A-Za-z0-9_-]{40,}$/);
  expect(registry.accessFor(first.env["CORRAL_MCP_TOKEN"]!)).toBeDefined();

  // Codex's chat leg joins a live terminal: it must keep the credential that process already has.
  const second = registry.begin("s", "t", "/launch");
  expect(second.env["CORRAL_MCP_TOKEN"]).toBe(first.env["CORRAL_MCP_TOKEN"]);

  // A launch for another directory is a new registration, and the old token is dead.
  const moved = registry.begin("s", "t", "/launch-2");
  expect(moved.env["CORRAL_MCP_TOKEN"]).not.toBe(first.env["CORRAL_MCP_TOKEN"]);
  expect(registry.accessFor(first.env["CORRAL_MCP_TOKEN"]!)).toBeUndefined();

  registry.revoke("s");
  expect(registry.accessFor(moved.env["CORRAL_MCP_TOKEN"]!)).toBeUndefined();
  const after = registry.begin("s", "t", "/launch");
  expect(after.env["CORRAL_MCP_TOKEN"]).not.toBe(moved.env["CORRAL_MCP_TOKEN"]);
});

test("both worktree tools report the binding and the launch directory that did not move", async () => {
  const { registry, created } = await tools();
  const { env } = registry.begin("s", "t", "/launch");
  const access = registry.accessFor(env["CORRAL_MCP_TOKEN"]!)!;

  const attached = await registry.attach(access, "/from/path");
  expect(attached).toMatchObject({
    workspacePath: "/w",
    branch: "b",
    ownsWorktree: false,
    changed: false,
    sessionCwd: "/launch",
  });
  expect(attached.note).toContain("did not change");

  const made = await registry.create(access, { branch: "feature/x", base: "main" });
  expect(made).toMatchObject({
    workspacePath: "/created",
    branch: "feature/x",
    ownsWorktree: true,
    changed: true,
    sessionCwd: "/launch",
  });
  expect(made.note).toContain("did not change");
  expect(created).toEqual([{ branch: "feature/x", base: "main" }]);
});

test("a revoked launch cannot create or attach a worktree", async () => {
  const { registry } = await tools();
  const { env } = registry.begin("s", "t", "/launch");
  const access = registry.accessFor(env["CORRAL_MCP_TOKEN"]!)!;
  registry.revoke("s");

  await expect(registry.create(access, {})).rejects.toThrow("no longer active");
  await expect(registry.attach(access, "/from/path")).rejects.toThrow("no longer active");
});
