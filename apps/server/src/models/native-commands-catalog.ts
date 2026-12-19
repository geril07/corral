import { join } from "node:path";
import type { AgentCommandItem, AgentSkillItem } from "@corral/protocol/chat";
import { AcpDriver } from "../chat/acp-driver.ts";
import { antigravityChatArgs } from "../chat/antigravity-driver.ts";
import {
  discoverAntigravitySkillsSync,
  offeredAntigravitySkills,
} from "../chat/antigravity-skills.ts";
import type { ClaudeSdk } from "../chat/claude-driver.ts";
import {
  openCodeCatalogSignature,
  parseOpenCodeCommands,
  parseOpenCodeSkills,
} from "../chat/opencode-commands.ts";
import {
  OpenCodeServers,
  openCodeAuthHeaders,
  type OpenCodeServerAddress,
} from "../chat/opencode-server.ts";
import { PiDriver } from "../chat/pi-driver.ts";
import { ChatTimeline } from "../chat/timeline.ts";
import {
  recordWriter,
  releasePreviousWriter,
  releaseWriter,
  writerPath,
} from "../chat/writer-claim.ts";
import { pi } from "../agents/pi.ts";
import { boundedJson } from "./catalog-json.ts";
import { readClaudeCommandsCatalog, type NativeCommandsCatalog } from "./claude-discovery.ts";
import type { CatalogLaunch } from "./native-catalog.ts";

/** Short grace for `available_commands_update` emitted immediately after `session/new`. */
const ACP_COMMANDS_GRACE_MS = 500;
/**
 * OpenCode v2 returns HTTP 200 `{ data: [] }` before async config/plugin activation completes
 * (observed: built-ins at ~610 ms, plugin commands/skills through ~4.2 s). A 2 s quiet window
 * bridges the gap between built-ins and late plugin registration; the 5 s plugin cap matches
 * OpenCode's own `waitForPlugins` when no plugins are installed.
 */
const OPENCODE_POLL_INTERVAL_MS = 200;
const OPENCODE_SETTLE_MS = 2_000;
const OPENCODE_PLUGIN_WAIT_MS = 5_000;
/** OpenCode embeds full `SKILL.md` bodies in `/api/skill`, so skills need extra headroom. */
const OPENCODE_SKILL_JSON_LIMIT = 16 * 1024 * 1024;

export interface OpenCodeCommandsPollOptions {
  pollIntervalMs?: number;
  settleMs?: number;
  pluginWaitMs?: number;
  deadline: number;
  signal?: AbortSignal;
}

class EndpointStatusError extends Error {
  readonly status: number;

  constructor(pathname: string, status: number) {
    super(`${pathname} unavailable (${status})`);
    this.status = status;
  }
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(
      () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      },
      Math.max(1, ms),
    );
    timer.unref();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isPluginArrayResponse(body: unknown): boolean {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return false;
  return Array.isArray((body as Record<string, unknown>)["data"]);
}

function hasActiveOpenCodePlugins(body: unknown): boolean {
  if (!isPluginArrayResponse(body)) return false;
  return ((body as Record<string, unknown>)["data"] as unknown[]).length > 0;
}

/**
 * Polls OpenCode's `/api/command`, `/api/skill`, and optional `/api/plugin` until items are
 * present, plugins appear active (or the plugin probe cap elapses), and the normalized signature
 * stays unchanged across the settle window. Returns `partial: true` if still empty or changing at
 * the deadline so callers never cache an incomplete startup snapshot as ready.
 */
export async function pollOpenCodeCommandsCatalog(
  address: OpenCodeServerAddress,
  cwd: string,
  options: OpenCodeCommandsPollOptions,
): Promise<NativeCommandsCatalog> {
  const headers = openCodeAuthHeaders(address);
  const pollIntervalMs = options.pollIntervalMs ?? OPENCODE_POLL_INTERVAL_MS;
  const settleMs = options.settleMs ?? OPENCODE_SETTLE_MS;
  const pluginWaitMs = options.pluginWaitMs ?? OPENCODE_PLUGIN_WAIT_MS;
  const startAt = Date.now();
  const { deadline, signal } = options;

  const fetchEndpoint = async (pathname: string, limit?: number): Promise<unknown> => {
    const url = new URL(pathname, address.url);
    url.searchParams.set("location[directory]", cwd);
    const timeoutSignal = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
    const response = await fetch(url, {
      headers,
      signal: signal === undefined ? timeoutSignal : AbortSignal.any([timeoutSignal, signal]),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new EndpointStatusError(pathname, response.status);
    }
    return boundedJson(response, limit);
  };

  let commands: AgentCommandItem[] = [];
  let skills: AgentSkillItem[] = [];
  let commandsOk = false;
  let skillsOk = false;
  let hasAnySuccess = false;
  let lastError: unknown;
  let lastSignature: string | undefined;
  let lastChangedAt = startAt;
  let pluginEndpointSupported = true;
  let pluginsActive = false;
  let pluginsSawEmpty = false;

  for (;;) {
    if (signal?.aborted) break;
    const probePlugins = pluginEndpointSupported && !pluginsActive;
    // oxlint-disable-next-line no-await-in-loop -- startup snapshots must be polled serially until settled
    const [commandsResult, skillsResult, pluginsResult] = await Promise.allSettled([
      fetchEndpoint("/api/command"),
      fetchEndpoint("/api/skill", OPENCODE_SKILL_JSON_LIMIT),
      probePlugins ? fetchEndpoint("/api/plugin") : Promise.resolve(undefined),
    ]);
    if (signal?.aborted) break;

    if (commandsResult.status === "fulfilled") {
      commands = parseOpenCodeCommands(commandsResult.value);
      commandsOk = true;
      hasAnySuccess = true;
    } else {
      commandsOk = false;
      lastError = commandsResult.reason;
    }

    if (skillsResult.status === "fulfilled") {
      skills = parseOpenCodeSkills(skillsResult.value);
      skillsOk = true;
      hasAnySuccess = true;
    } else {
      skillsOk = false;
      lastError = skillsResult.reason;
    }

    if (probePlugins) {
      if (pluginsResult.status === "fulfilled") {
        if (hasActiveOpenCodePlugins(pluginsResult.value)) {
          pluginsActive = true;
        } else if (isPluginArrayResponse(pluginsResult.value)) {
          pluginsSawEmpty = true;
        }
      } else if (
        pluginsResult.reason instanceof EndpointStatusError &&
        (pluginsResult.reason.status === 404 ||
          pluginsResult.reason.status === 405 ||
          pluginsResult.reason.status === 501)
      ) {
        pluginEndpointSupported = false;
      }
    }

    const now = Date.now();
    if (commandsResult.status === "fulfilled" || skillsResult.status === "fulfilled") {
      const signature = openCodeCatalogSignature(commands, skills);
      if (signature !== lastSignature) {
        lastSignature = signature;
        lastChangedAt = now;
      }
    }

    const hasItems = commands.length > 0 || skills.length > 0;
    const pluginsSettled =
      pluginsActive ||
      !pluginEndpointSupported ||
      !pluginsSawEmpty ||
      now - startAt >= pluginWaitMs;
    const quietEnough = now - lastChangedAt >= settleMs;
    if (hasItems && commandsOk && skillsOk && pluginsSettled && quietEnough) {
      return { commands, skills, partial: false };
    }

    if (now + pollIntervalMs >= deadline) break;
    // oxlint-disable-next-line no-await-in-loop -- bounded spacing between cold startup polls
    await abortableDelay(pollIntervalMs, signal);
  }

  if (!hasAnySuccess && lastError !== undefined && !signal?.aborted) {
    throw lastError;
  }
  return { commands, skills, partial: true };
}

/** Owns cold metadata runtimes, never the shared OpenCode server or a working chat session. */
export async function readNativeCommandsCatalog(
  launch: CatalogLaunch,
  active: Set<() => Promise<void>>,
  claudeSdk?: ClaudeSdk,
): Promise<NativeCommandsCatalog> {
  if (launch.kind === "claude") return readClaudeCommandsCatalog(launch, active, claudeSdk);

  if (launch.kind === "antigravity") {
    const path = writerPath(launch.recordDir, "antigravity");
    await releasePreviousWriter(path);
    const discoveredSkills = discoverAntigravitySkillsSync({ cwd: launch.cwd, env: launch.env });
    const driver = new AcpDriver(
      {
        ...launch,
        sessionId: "commands-metadata",
        timeline: new ChatTimeline(),
        args: [
          ...launch.args,
          ...antigravityChatArgs({
            model: launch.model,
            provider: launch.provider,
            agentSessionId: null,
            how: "start",
          }),
        ],
        how: "start",
        agentSessionId: null,
        prompt: null,
        readyTimeoutMs: launch.timeoutMs,
        exitGraceMs: 500,
        dialogTimeoutMs: launch.timeoutMs,
        writer: { record: (pid) => recordWriter(path, pid), release: () => releaseWriter(path) },
        onStatus: () => undefined,
        onExit: () => undefined,
      },
      "antigravity",
    );
    const stop = () => driver.stop();
    active.add(stop);
    try {
      driver.start();
      await driver.whenReady();
      const commands = await driver.waitForCommands(
        Math.min(ACP_COMMANDS_GRACE_MS, launch.timeoutMs),
      );
      await driver.discardSession();
      return {
        commands: [...commands],
        skills: offeredAntigravitySkills(discoveredSkills, commands),
        partial: false,
      };
    } catch {
      return {
        commands: [],
        skills: offeredAntigravitySkills(discoveredSkills, []),
        partial: true,
      };
    } finally {
      await stop();
      active.delete(stop);
    }
  }

  if (launch.kind === "pi") {
    const path = writerPath(launch.recordDir, "pi");
    await releasePreviousWriter(path);
    const driver = new PiDriver({
      ...launch,
      sessionId: "commands-metadata",
      timeline: new ChatTimeline(),
      args: [
        ...launch.args,
        "--mode",
        "rpc",
        "--no-session",
        ...pi.launchArgs(launch.model, launch.provider),
      ],
      how: "start",
      agentSessionId: null,
      prompt: null,
      readyTimeoutMs: launch.timeoutMs,
      exitGraceMs: 500,
      dialogTimeoutMs: launch.timeoutMs,
      writer: { record: (pid) => recordWriter(path, pid), release: () => releaseWriter(path) },
      onStatus: () => undefined,
      onExit: () => undefined,
    });
    const stop = () => driver.stop();
    active.add(stop);
    try {
      driver.start();
      await driver.whenReady();
      return {
        commands: [...(driver.state.commands ?? [])],
        skills: [...(driver.state.skills ?? [])],
        partial: false,
      };
    } finally {
      await stop();
      active.delete(stop);
    }
  }

  if (launch.kind === "opencode") {
    const deadline = Date.now() + launch.timeoutMs;
    const pool = new OpenCodeServers({
      dataDir: join(launch.recordDir, "opencode"),
      readyTimeoutMs: launch.timeoutMs,
      exitGraceMs: 500,
    });
    const abort = new AbortController();
    const stop = async () => {
      abort.abort();
      await pool.closeAll();
    };
    active.add(stop);
    try {
      const address = await pool.acquire("commands-metadata", launch);
      return await pollOpenCodeCommandsCatalog(address, launch.cwd, {
        deadline,
        signal: abort.signal,
      });
    } finally {
      await stop();
      active.delete(stop);
    }
  }

  return { commands: [], skills: [], partial: false };
}
