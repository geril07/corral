/* oxlint-disable no-await-in-loop -- startup snapshots must be polled serially until stable or timed out */
import type { ChatModel } from "@corral/protocol/chat";
import { modelKey } from "@corral/protocol/models";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { boundedJson } from "../models/catalog-json.ts";
import { openCodeProviderNames, withProviderName } from "../models/opencode-providers.ts";
import { OpenCodeVariantNames } from "../models/opencode-variants.ts";
import {
  OpenCodeServers,
  openCodeAuthHeaders,
  type OpenCodeServerAddress,
  type OpenCodeServerLaunch,
} from "./opencode-server.ts";

export interface OpenCodeModelCatalogSnapshot {
  models: ChatModel[];
  windows: Map<string, number>;
}

export interface OpenCodeModelCatalogPollResult extends OpenCodeModelCatalogSnapshot {
  partial: boolean;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_INTERVAL_MS = 250;
let metadataOwnerSequence = 0;

function combineSignals(deadline?: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(
    deadline === undefined ? DEFAULT_REQUEST_TIMEOUT_MS : Math.max(1, deadline - Date.now()),
  );
  return signal === undefined ? timeout : AbortSignal.any([timeout, signal]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) return undefined;
  const field = value[key];
  return typeof field === "string" && field !== "" ? field : undefined;
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Parses `GET /api/model` into enabled `ChatModel` entries and context window sizes.
 * Handles both `id` + `modelID` (OpenCode 2.2.5) and `id`-only (2.3.2+) shapes.
 */
export function parseOpenCodeModelCatalog(
  body: unknown,
  providerNames: ReadonlyMap<string, string> = new Map(),
): OpenCodeModelCatalogSnapshot {
  const models: ChatModel[] = [];
  const windows = new Map<string, number>();
  const data = isRecord(body) && Array.isArray(body["data"]) ? body["data"] : [];
  for (const entry of data) {
    if (!isRecord(entry)) continue;
    const provider = stringField(entry, "providerID");
    const id = stringField(entry, "id") ?? stringField(entry, "modelID");
    if (provider === undefined || id === undefined) continue;
    if (entry["enabled"] === false) continue;
    const name = stringField(entry, "name");
    let variants: string[] | undefined;
    if (entry["variants"] !== undefined) {
      const parsedVariants = OpenCodeVariantNames.safeParse(entry["variants"]);
      if (!parsedVariants.success) {
        throw new Error(`malformed variants for opencode model ${provider}/${id}`);
      }
      variants = parsedVariants.data;
    }
    models.push(
      withProviderName(
        {
          provider,
          id,
          name: name ?? id,
          ...(variants === undefined ? {} : { variants }),
        },
        providerNames,
      ),
    );
    const limit = isRecord(entry["limit"]) ? entry["limit"] : undefined;
    const context = positiveNumber(limit?.["context"]);
    if (context !== undefined) windows.set(`${provider}/${id}`, context);
  }
  return { models, windows };
}

/** Single read of `/api/model` and `/api/provider` against a running `opencode serve`. */
export async function readOpenCodeModelCatalog(
  address: OpenCodeServerAddress,
  cwd: string,
  options: {
    deadline?: number;
    signal?: AbortSignal;
    providerNames?: ReadonlyMap<string, string>;
  } = {},
): Promise<OpenCodeModelCatalogSnapshot> {
  const headers = openCodeAuthHeaders(address);
  const fetchProviderNames = async (): Promise<ReadonlyMap<string, string>> => {
    if (options.providerNames !== undefined) return options.providerNames;
    try {
      const url = new URL("/api/provider", address.url);
      url.searchParams.set("location[directory]", cwd);
      const providerDeadline =
        options.deadline === undefined
          ? Date.now() + 3_000
          : Math.min(options.deadline, Date.now() + 3_000);
      const response = await fetch(url, {
        headers,
        signal: combineSignals(providerDeadline, options.signal),
      });
      if (!response.ok) return new Map();
      return openCodeProviderNames(await boundedJson(response));
    } catch {
      return new Map();
    }
  };

  const fetchModels = async (): Promise<unknown> => {
    const url = new URL("/api/model", address.url);
    url.searchParams.set("location[directory]", cwd);
    const response = await fetch(url, {
      headers,
      signal: combineSignals(options.deadline, options.signal),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`model list unavailable (${response.status})`);
    }
    return boundedJson(response);
  };

  const [modelsBody, providerNames] = await Promise.all([fetchModels(), fetchProviderNames()]);
  return parseOpenCodeModelCatalog(modelsBody, providerNames);
}

/**
 * Polls `/api/model` until two consecutive non-empty snapshots match or the deadline expires.
 * OpenCode v2 can return `[]` or partial plugin lists immediately after `serve` starts.
 */
export async function pollOpenCodeModelCatalog(
  address: OpenCodeServerAddress,
  cwd: string,
  options: { deadline: number; pollIntervalMs?: number; signal?: AbortSignal },
): Promise<OpenCodeModelCatalogPollResult> {
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const headers = openCodeAuthHeaders(address);
  const providerNames = await (async () => {
    try {
      const url = new URL("/api/provider", address.url);
      url.searchParams.set("location[directory]", cwd);
      const response = await fetch(url, {
        headers,
        signal: combineSignals(Math.min(options.deadline, Date.now() + 3_000), options.signal),
      });
      if (!response.ok) return new Map<string, string>();
      return openCodeProviderNames(await boundedJson(response));
    } catch {
      return new Map<string, string>();
    }
  })();

  let previous: string | undefined;
  const observed = new Map<string, ChatModel>();
  const windows = new Map<string, number>();
  const partial = (): OpenCodeModelCatalogPollResult => ({
    models: [...observed.values()],
    windows,
    partial: true,
  });

  for (;;) {
    try {
      const snapshot = await readOpenCodeModelCatalog(address, cwd, {
        deadline: options.deadline,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        providerNames,
      });
      for (const model of snapshot.models) observed.set(modelKey(model), model);
      for (const [key, value] of snapshot.windows) windows.set(key, value);
      const fingerprint = JSON.stringify(snapshot.models);
      // Two equal non-empty snapshots mean the startup inventory has settled.
      if (snapshot.models.length > 0 && fingerprint === previous) {
        return { models: [...observed.values()], windows, partial: false };
      }
      previous = fingerprint;
    } catch (error) {
      if (observed.size === 0) throw error;
      return partial();
    }
    if (options.signal?.aborted || Date.now() + pollIntervalMs >= options.deadline) {
      return partial();
    }
    await delay(pollIntervalMs);
  }
}

/**
 * Runs `fn` against the shared `OpenCodeServers` pool when its store/command matches (zero spawn
 * cost when a session is already running), or falls back to an isolated temporary pool otherwise.
 */
export async function withOpenCodeServer<T>(
  options: {
    shared?: OpenCodeServers;
    owner: string;
    launch: OpenCodeServerLaunch;
    recordDir: string;
    timeoutMs: number;
    active: Set<() => Promise<void>>;
    abort?: AbortController;
  },
  fn: (address: OpenCodeServerAddress) => Promise<T>,
): Promise<T> {
  const owner = `${options.owner}:${++metadataOwnerSequence}`;
  if (options.shared !== undefined && options.shared.canReuse(options.launch)) {
    const shared = options.shared;
    const stop = async () => {
      options.abort?.abort();
      await shared.release(owner);
    };
    options.active.add(stop);
    try {
      const address = await shared.acquire(owner, options.launch);
      return await fn(address);
    } finally {
      await stop();
      options.active.delete(stop);
    }
  }

  const pool = new OpenCodeServers({
    dataDir: join(options.recordDir, "opencode"),
    readyTimeoutMs: options.timeoutMs,
    exitGraceMs: 500,
  });
  const stop = async () => {
    options.abort?.abort();
    await pool.closeAll();
  };
  options.active.add(stop);
  try {
    const address = await pool.acquire(owner, options.launch);
    return await fn(address);
  } finally {
    await stop();
    options.active.delete(stop);
  }
}
