import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { AgentToolSessions } from "./session-tools.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tools() {
  const root = await mkdtemp(join(tmpdir(), "corral-session-tools-"));
  roots.push(root);
  return new AgentToolSessions({
    tasks: {
      attachWorktree: async () => ({
        workspacePath: "/w",
        branch: "b",
        changed: false,
        ownsWorktree: false,
      }),
    },
    dataDir: root,
    home: root,
    mcpUrl: () => "http://127.0.0.1:1/mcp",
  });
}

test("a token is scoped to its launch, reused by the session's second leg, and dies on revoke", async () => {
  const registry = await tools();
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
