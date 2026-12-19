import { execFile } from "node:child_process";

/**
 * The Codex CLI the metadata reader was measured against. 0.166.0's app-server is labelled
 * experimental and its JSON-RPC surface is not a compatibility promise, so an untested version
 * gets a visible refusal instead of a reader that half-works. Terminal launches are unaffected:
 * they run the plain CLI.
 */
const TESTED_CODEX_VERSION = "0.166.0";

/** `codex --version` prints `codex-cli 0.166.0`; a bare `0.166.0` is accepted too. */
function parseCodexVersion(output: string): string | undefined {
  const match = /(?:^|\s)(\d+\.\d+\.\d+)(?:\s|$)/.exec(output.trim());
  return match?.[1];
}

/**
 * How long `codex --version` may take. A wrapper that hangs must not hold a launch: the answer is
 * "unknown", which is treated as unsupported.
 */
const VERSION_TIMEOUT_MS = 5000;

const cache = new Map<string, Promise<string | undefined>>();

/**
 * The version the executable reports, or `undefined` when it could not be read. Cached per
 * executable for the process lifetime: the binary behind `agents.codex.command` does not change
 * under a running server, and every launch would otherwise pay for a second `execFile`.
 */
function codexVersion(
  command: string,
  env: Record<string, string | undefined>,
  timeoutMs: number = VERSION_TIMEOUT_MS,
): Promise<string | undefined> {
  const cached = cache.get(command);
  if (cached !== undefined) return cached;
  const reading = new Promise<string | undefined>((resolve) => {
    execFile(
      command,
      ["--version"],
      { env, timeout: Math.max(1, Math.min(VERSION_TIMEOUT_MS, timeoutMs)), windowsHide: true },
      (error, stdout) => {
        const version = error === null ? parseCodexVersion(stdout) : undefined;
        // A failure is not cached: a binary that was missing, busy or broken for one read must be
        // measured again next time instead of refusing discovery for the rest of the process's life.
        if (version === undefined) cache.delete(command);
        resolve(version);
      },
    );
  });
  cache.set(command, reading);
  return reading;
}

/**
 * Whether model discovery may read this executable, and why not. A tested version gets a separate
 * metadata server; an untested one gets no catalog instead of a half-understood model list.
 */
export async function codexCatalogSupport(
  command: string,
  env: Record<string, string | undefined>,
  options?: { timeoutMs?: number },
): Promise<{ supported: true; version: string } | { supported: false; reason: string }> {
  const version = await codexVersion(command, env, options?.timeoutMs);
  if (version === TESTED_CODEX_VERSION) return { supported: true, version };
  if (version === undefined)
    return {
      supported: false,
      reason: `could not read the version of ${command}; Codex model discovery needs ${TESTED_CODEX_VERSION}, the version this build was measured against.`,
    };
  return {
    supported: false,
    reason: `Codex ${version} is not the version this build's model discovery was measured against (${TESTED_CODEX_VERSION}).`,
  };
}
