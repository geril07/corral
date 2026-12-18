import { join } from "node:path";
import { AcpDriver } from "../chat/acp-driver.ts";
import { antigravityChatArgs } from "../chat/antigravity-driver.ts";
import {
  discoverAntigravitySkillsSync,
  offeredAntigravitySkills,
} from "../chat/antigravity-skills.ts";
import type { ClaudeSdk } from "../chat/claude-driver.ts";
import { parseOpenCodeCommands, parseOpenCodeSkills } from "../chat/opencode-commands.ts";
import { OpenCodeServers, openCodeAuthHeaders } from "../chat/opencode-server.ts";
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
    const stop = () => pool.closeAll();
    active.add(stop);
    try {
      const address = await pool.acquire("commands-metadata", launch);
      const headers = openCodeAuthHeaders(address);
      const fetchEndpoint = async (pathname: string) => {
        const url = new URL(pathname, address.url);
        url.searchParams.set("location[directory]", launch.cwd);
        const response = await fetch(url, {
          headers,
          signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
        });
        if (!response.ok) throw new Error(`${pathname} unavailable (${response.status})`);
        return boundedJson(response);
      };
      const [commandsResult, skillsResult] = await Promise.allSettled([
        fetchEndpoint("/api/command"),
        fetchEndpoint("/api/skill"),
      ]);
      if (commandsResult.status === "rejected" && skillsResult.status === "rejected") {
        throw commandsResult.reason;
      }
      return {
        commands:
          commandsResult.status === "fulfilled" ? parseOpenCodeCommands(commandsResult.value) : [],
        skills: skillsResult.status === "fulfilled" ? parseOpenCodeSkills(skillsResult.value) : [],
        partial: commandsResult.status === "rejected" || skillsResult.status === "rejected",
      };
    } finally {
      await stop();
      active.delete(stop);
    }
  }

  return { commands: [], skills: [], partial: false };
}
