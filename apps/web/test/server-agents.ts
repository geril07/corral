import { mkdirSync, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { testRunSubdir } from "../../../test/temp-root.ts";
import { openDatabase } from "../../server/src/storage/database.ts";

const FAKE_BIN = join(import.meta.dirname, "../../server/test/fake-agents/bin");

/**
 * Puts the fake agents first on the server's `PATH` and gives Codex and Claude Code private config directories, so
 * that no test can start a real agent or touch `~/.codex` or `~/.claude`. The server runs in this process.
 */
export function useFakeAgents() {
  const root = testRunSubdir("agents");
  mkdirSync(join(root, "codex"), { recursive: true });
  mkdirSync(join(root, "claude"), { recursive: true });
  mkdirSync(join(root, "opencode"), { recursive: true });
  process.env["PATH"] = `${FAKE_BIN}${delimiter}${process.env["PATH"] ?? ""}`;
  process.env["CODEX_HOME"] = join(root, "codex");
  process.env["CLAUDE_CONFIG_DIR"] = join(root, "claude");
  process.env["OPENCODE_CONFIG_DIR"] = join(root, "opencode");
  process.env["OPENCODE_CONFIG_CONTENT"] = "";
  process.env["FAKE_CLAUDE_TRANSCRIPT"] = "lazy";
  process.env["FAKE_AGENT_LOG"] = join(root, "launches.jsonl");
  process.env["FAKE_OPENCODE_LOG"] = join(root, "opencode-server.jsonl");
  process.env["FAKE_OPENCODE_STATE"] = join(root, "opencode-state");
  process.env["FAKE_PI_RPC_HOME"] = join(root, "pi-rpc");
  process.env["FAKE_CODEX_ROLLOUT"] = "eager";
}

export function agentLaunches(): unknown[] {
  return readJournal(join(testRunSubdir("agents"), "launches.jsonl"));
}

export function openCodeJournal(): unknown[] {
  return readJournal(join(testRunSubdir("agents"), "opencode-server.jsonl"));
}

function readJournal(path: string): unknown[] {
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line): unknown => JSON.parse(line));
  } catch {
    return [];
  }
}

/** Sets (`null`: unsets) a variable of the server's environment; returns what it was before. */
export function serverEnv(_context: unknown, name: string, value: string | null): string | null {
  const before = process.env[name] ?? null;
  if (value === null) delete process.env[name];
  else process.env[name] = value;
  return before;
}

/**
 * Forgets shared chat memory between browser tests. The one real server outlives each test, and a
 * remembered model would otherwise change the next test's default launch.
 */
export function clearModelMemory(_context: unknown): void {
  const dataDir = process.env["CORRAL_TEST_DATA_DIR"];
  if (dataDir === undefined) return;
  const db = openDatabase(dataDir);
  try {
    db.exec("DELETE FROM model_selection_memory; DELETE FROM chat_thinking_memory;");
  } finally {
    db.close();
  }
}
