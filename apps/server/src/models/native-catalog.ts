/* oxlint-disable no-await-in-loop -- native startup snapshots must be read serially until stable or timed out */
import type { ChatModel } from "@corral/protocol/chat";
import type { AgentKind } from "@corral/protocol/config";
import { modelKey } from "@corral/protocol/models";
import { z } from "zod";
import { join } from "node:path";
import { AcpDriver } from "../chat/acp-driver.ts";
import { antigravityChatArgs } from "../chat/antigravity-driver.ts";
import { PiDriver } from "../chat/pi-driver.ts";
import { ChatTimeline } from "../chat/timeline.ts";
import { OpenCodeServers } from "../chat/opencode-server.ts";
import {
  recordWriter,
  releasePreviousWriter,
  releaseWriter,
  writerPath,
} from "../chat/writer-claim.ts";
import { pi } from "../agents/pi.ts";
import { setTimeout as delay } from "node:timers/promises";
import { boundedJson } from "./catalog-json.ts";
import { readCodexCatalog } from "./codex-discovery.ts";
import { readClaudeCatalog } from "./claude-discovery.ts";
import type { ClaudeSdk } from "../chat/claude-driver.ts";
import { OpenCodeVariantNames } from "./opencode-variants.ts";
import { openCodeProviderNames, withProviderName } from "./opencode-providers.ts";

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

const OpenCodeModels = z.object({
  data: z.array(
    z.object({
      id: z.string().min(1),
      providerID: z.string().min(1),
      name: z.string(),
      enabled: z.boolean(),
      variants: OpenCodeVariantNames.optional(),
    }),
  ),
});

/** Own metadata runtimes, never the shared OpenCode server or a working chat's pi child. */
export async function readNativeCatalog(
  launch: CatalogLaunch,
  active: Set<() => Promise<void>>,
  claudeSdk?: ClaudeSdk,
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
  const pool = new OpenCodeServers({
    dataDir: join(launch.recordDir, "opencode"),
    readyTimeoutMs: launch.timeoutMs,
    exitGraceMs: 500,
  });
  const stop = () => pool.closeAll();
  active.add(stop);
  try {
    const address = await pool.acquire("metadata", launch);
    const headers = {
      authorization: "Basic " + Buffer.from("opencode:" + address.password).toString("base64"),
    };
    const providerNames = await (async () => {
      try {
        const url = new URL("/api/provider", address.url);
        url.searchParams.set("location[directory]", launch.cwd);
        const response = await fetch(url, {
          headers,
          signal: AbortSignal.timeout(Math.max(1, Math.min(deadline - Date.now(), 3000))),
        });
        if (!response.ok) return new Map<string, string>();
        return openCodeProviderNames(await boundedJson(response));
      } catch {
        return new Map<string, string>();
      }
    })();
    let previous: string | undefined;
    const observed = new Map<string, ChatModel>();
    const partial = () => ({ models: [...observed.values()], partial: true });
    for (;;) {
      try {
        const url = new URL("/api/model", address.url);
        url.searchParams.set("location[directory]", launch.cwd);
        const response = await fetch(url, {
          headers,
          signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
        });
        if (!response.ok) throw new Error("model list unavailable");
        const data = OpenCodeModels.parse(await boundedJson(response));
        const models = data.data
          .filter((m) => m.enabled)
          .map((m) => {
            const model: ChatModel = withProviderName(
              {
                provider: m.providerID,
                id: m.id,
                name: m.name || m.id,
              },
              providerNames,
            );
            if (m.variants !== undefined) model.variants = m.variants;
            return model;
          });
        const fingerprint = JSON.stringify(models);
        for (const model of models) observed.set(modelKey(model), model);
        // Two equal snapshots are not proof that asynchronous plugins have finished: nothing in
        // the API reports plugin settlement, so the list stays partial. A model or level missing
        // from it is therefore not evidence of removal.
        if (models.length > 0 && fingerprint === previous) return partial();
        previous = fingerprint;
      } catch (error) {
        if (observed.size === 0) throw error;
        return partial();
      }
      if (Date.now() + 250 >= deadline) return partial();
      // Poll a changing startup snapshot to a bounded deadline; equality is the observable signal.
      await delay(250);
    }
  } finally {
    await stop();
    active.delete(stop);
  }
}
