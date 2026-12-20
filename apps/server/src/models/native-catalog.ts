import type { ChatModel } from "@corral/protocol/chat";
import type { AgentKind } from "@corral/protocol/config";
import { AcpDriver } from "../chat/acp-driver.ts";
import { antigravityChatArgs } from "../chat/antigravity-driver.ts";
import { PiDriver } from "../chat/pi-driver.ts";
import { ChatTimeline } from "../chat/timeline.ts";
import type { OpenCodeServers } from "../chat/opencode-server.ts";
import { pollOpenCodeModelCatalog, withOpenCodeServer } from "../chat/opencode-catalog.ts";
import {
  recordWriter,
  releasePreviousWriter,
  releaseWriter,
  writerPath,
} from "../chat/writer-claim.ts";
import { pi } from "../agents/pi.ts";
import { readCodexCatalog } from "./codex-discovery.ts";
import { readClaudeCatalog } from "./claude-discovery.ts";
import type { ClaudeSdk } from "../chat/claude-driver.ts";

export interface CatalogLaunch {
  kind: AgentKind;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  model: string | null;
  provider: string | null;
  recordDir: string;
  timeoutMs: number;
  sensitiveValues: string[];
}
export interface NativeCatalog {
  models: ChatModel[];
  partial: boolean;
}

const STABLE_CATALOG_ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "PATH",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_CONFIG_CONTENT",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "PI_CODING_AGENT_DIR",
] as const;

/**
 * Env entries that affect a provider's model/command catalog across server restarts.
 * Hashing all of `process.env` busts the disk cache on every reboot or new terminal session
 * (volatile vars like `SHLVL`, `XDG_SESSION_ID`, `WAYLAND_DISPLAY`, `TMUX_PANE`).
 */
export function catalogEnvFingerprint(
  env: Readonly<Record<string, string>>,
  configuredNames: Iterable<string>,
): [string, string | null][] {
  const keys = new Set<string>(STABLE_CATALOG_ENV_KEYS);
  for (const name of configuredNames) keys.add(name);
  return [...keys].toSorted((a, b) => a.localeCompare(b)).map((name) => [name, env[name] ?? null]);
}

/** Reads a provider's model catalog, reusing the shared OpenCode server when compatible. */
export async function readNativeCatalog(
  launch: CatalogLaunch,
  active: Set<() => Promise<void>>,
  claudeSdk?: ClaudeSdk,
  openCodeServers?: OpenCodeServers,
): Promise<NativeCatalog> {
  if (launch.kind === "codex") return readCodexCatalog(launch, active);
  if (launch.kind === "claude") return readClaudeCatalog(launch, active, claudeSdk);
  if (launch.kind === "antigravity") {
    const path = writerPath(launch.recordDir, "antigravity");
    await releasePreviousWriter(path);
    const deadline = Date.now() + launch.timeoutMs;
    const driver = new AcpDriver(
      {
        ...launch,
        sessionId: "metadata",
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
      const catalog = await driver.modelCatalog(deadline);
      await driver.discardSession(deadline - Date.now());
      return catalog;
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
      sessionId: "metadata",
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
      return { models: [...driver.state.models], partial: false };
    } finally {
      await stop();
      active.delete(stop);
    }
  }
  const deadline = Date.now() + launch.timeoutMs;
  return withOpenCodeServer(
    {
      ...(openCodeServers === undefined ? {} : { shared: openCodeServers }),
      owner: "models-metadata",
      launch,
      recordDir: launch.recordDir,
      timeoutMs: launch.timeoutMs,
      active,
    },
    async (address) => {
      const { models, partial } = await pollOpenCodeModelCatalog(address, launch.cwd, { deadline });
      return { models, partial };
    },
  );
}
