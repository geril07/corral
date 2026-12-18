import type { AgentCommandItem, AgentSkillItem, ChatModel } from "@corral/protocol/chat";
import type { ModelInfo, Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  CLAUDE_SDK,
  claudeCommandsOf,
  type ClaudeSdk,
  type ClaudeSdkQuery,
} from "../chat/claude-driver.ts";
import {
  dedupeClaudeCommands,
  discoverClaudeSkillsSync,
  toOfferedClaudeSkills,
} from "../chat/claude-skills.ts";
import type { CatalogLaunch, NativeCatalog } from "./native-catalog.ts";

export interface NativeCommandsCatalog {
  commands: AgentCommandItem[];
  skills: AgentSkillItem[];
  partial: boolean;
}

/**
 * Claude has no CLI model-list command. The Agent SDK answers `supportedModels()` after local
 * initialization, so the metadata probe starts a separate CLI, never sends a prompt and never
 * resumes a working conversation. It is not a sandbox: settings, hooks and plugin loading can have
 * side effects, which is why the probe disables hooks and MCP and keeps its stderr private.
 */
export async function readClaudeCatalog(
  launch: CatalogLaunch,
  active: Set<() => Promise<void>>,
  sdk: ClaudeSdk = CLAUDE_SDK,
): Promise<NativeCatalog> {
  const abort = new AbortController();
  let query: ClaudeSdkQuery | undefined;
  const stop = async (): Promise<void> => {
    abort.abort();
    try {
      query?.close();
    } catch {
      // The query already ended; there is nothing left to close.
    }
  };
  active.add(stop);
  try {
    const options: Options = {
      cwd: launch.cwd,
      env: launch.env,
      pathToClaudeCodeExecutable: launch.command,
      persistSession: false,
      abortController: abort,
      settingSources: ["user", "project", "local"],
      settings: { disableAllHooks: true },
      allowedTools: [],
      mcpServers: {},
      strictMcpConfig: true,
      stderr: () => undefined,
    };
    query = sdk.query({ prompt: never(abort.signal), options });
    const models = await bounded(query.supportedModels(), launch.timeoutMs);
    return { models: models.map(modelOf), partial: false };
  } finally {
    await stop();
    active.delete(stop);
  }
}

/**
 * Reads Claude Code's slash commands from SDK `initializationResult()` and user-invocable skills
 * from the profile's `CLAUDE_CONFIG_DIR`, workspace `.claude/skills` and plugin roots, deduping
 * skill names out of `/` commands.
 */
export async function readClaudeCommandsCatalog(
  launch: CatalogLaunch,
  active: Set<() => Promise<void>>,
  sdk: ClaudeSdk = CLAUDE_SDK,
): Promise<NativeCommandsCatalog> {
  const discoveredSkills = discoverClaudeSkillsSync({
    cwd: launch.cwd,
    env: launch.env,
    args: launch.args,
  });
  const abort = new AbortController();
  let query: ClaudeSdkQuery | undefined;
  const stop = async (): Promise<void> => {
    abort.abort();
    try {
      query?.close();
    } catch {
      // The query already ended; there is nothing left to close.
    }
  };
  active.add(stop);
  let nativeCommands: AgentCommandItem[] = [];
  let partial = false;
  try {
    const options: Options = {
      cwd: launch.cwd,
      env: launch.env,
      pathToClaudeCodeExecutable: launch.command,
      persistSession: false,
      abortController: abort,
      settingSources: ["user", "project", "local"],
      settings: { disableAllHooks: true },
      allowedTools: [],
      mcpServers: {},
      strictMcpConfig: true,
      stderr: () => undefined,
    };
    query = sdk.query({ prompt: never(abort.signal), options });
    const init =
      query.initializationResult === undefined
        ? undefined
        : await bounded(query.initializationResult(), launch.timeoutMs);
    if (init?.commands !== undefined) {
      nativeCommands = claudeCommandsOf(init.commands);
    } else {
      partial = true;
    }
  } catch {
    // Still return filesystem-discovered skills as a partial snapshot when SDK init fails.
    partial = true;
  } finally {
    await stop();
    active.delete(stop);
  }
  return {
    commands: dedupeClaudeCommands(nativeCommands, discoveredSkills),
    skills: toOfferedClaudeSkills(discoveredSkills),
    partial,
  };
}

function bounded<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Claude metadata discovery timed out")),
      Math.max(1, timeoutMs),
    );
    timer.unref();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function modelOf(info: ModelInfo): ChatModel {
  return {
    provider: null,
    id: info.value,
    name: info.displayName,
    ...(info.supportedEffortLevels === undefined
      ? {}
      : { reasoningLevels: [...info.supportedEffortLevels] }),
  };
}

/**
 * A prompt that never yields: initialization is local IPC, and nothing reaches a model request or
 * produces a turn. Ending it is the probe's only shutdown signal, alongside `query.close()`.
 */
// eslint-disable-next-line require-yield -- the point is that no prompt reaches the model
async function* never(signal: AbortSignal): AsyncGenerator<SDKUserMessage> {
  await new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}
