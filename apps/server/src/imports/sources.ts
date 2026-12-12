import type { SDKSessionInfo } from "@anthropic-ai/claude-agent-sdk";
import type { AgentKind } from "@corral/protocol/rpc";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  listCodexSessions,
  readCodexThreadNames,
  readRolloutFirstUserText,
  type ListedCodexSession,
} from "../agents/codex-sessions.ts";
import { codexHome } from "../agents/codex-sessions.ts";
import {
  piSessionsRoot,
  listPiSessions,
  readPiSessionTitle,
  type PiSessionHead,
} from "../agents/pi-sessions.ts";
import { AcpClient } from "../chat/acp-client.ts";
import { CLAUDE_SDK, type ClaudeSdk } from "../chat/claude-driver.ts";
import { openCodeAuthHeaders, type OpenCodeServers } from "../chat/opencode-server.ts";
import {
  ImportSessionUnresumableError,
  ImportSourceReadError,
  ImportUnsupportedError,
} from "./errors.ts";

const execFileAsync = promisify(execFile);
const CHILD_TIMEOUT_MS = 20_000;
const ACP_TIMEOUT_MS = 8_000;
const MAX_SESSIONS = 1000;

export interface RawSession {
  agentSessionId: string;
  cwd: string;
  /** A title the listing already returned (Claude, OpenCode, ACP). */
  title?: string;
  /** pi/Codex: the store file whose bounded prefix supplies title and first user line. */
  titleFile?: string;
  updatedAt: number | null;
  view: "chat" | "terminal";
  model: { id: string; provider: string | null } | null;
  /** The provider reports this conversation as actively running. */
  busy?: boolean;
}

export interface SourceDiscovery {
  sessions: RawSession[];
  truncated: boolean;
}

export interface SourceContext {
  kind: AgentKind;
  acpAgentId: string | null;
  profileId: string | null;
  storeKey: string;
  command: string;
  args: readonly string[];
  env: Record<string, string>;
  projectPath: string;
  /** A test seam for Claude's SDK; production reads the store in-process or in a child. */
  claudeSdk?: ClaudeSdk | undefined;
  openCodeServers: OpenCodeServers;
}

/**
 * A server-private identity of the effective native store. Profile names are not stores: two
 * profiles may share one, and two stores may contain equal ids. Values are hashed, never exposed.
 */
export function storeIdentity(
  context: Pick<SourceContext, "kind" | "acpAgentId" | "command" | "args" | "env">,
): string {
  const hash = createHash("sha256");
  hash
    .update(context.kind)
    .update("\0")
    .update(context.acpAgentId ?? "");
  if (context.kind === "acp" || context.kind === "antigravity") {
    hash.update("\0").update(context.command);
    for (const arg of context.args) hash.update("\0").update(arg);
    for (const name of Object.keys(context.env).sort()) {
      hash
        .update("\0")
        .update(name)
        .update("=")
        .update(context.env[name] ?? "");
    }
    return hash.digest("hex");
  }
  const name =
    context.kind === "claude"
      ? "CLAUDE_CONFIG_DIR"
      : context.kind === "codex"
        ? "CODEX_HOME"
        : context.kind === "pi"
          ? "PI_CODING_AGENT_DIR"
          : undefined;
  if (name !== undefined) {
    const configured = context.env[name];
    const fallback =
      context.kind === "claude"
        ? join(homedir(), ".claude")
        : context.kind === "codex"
          ? join(homedir(), ".codex")
          : join(homedir(), ".pi", "agent");
    hash.update("\0").update(configured === undefined || configured === "" ? fallback : configured);
    return hash.digest("hex");
  }
  for (const key of [
    "HOME",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "OPENCODE_CONFIG_DIR",
    "OPENCODE_CONFIG_CONTENT",
  ]) {
    hash
      .update("\0")
      .update(key)
      .update("=")
      .update(context.env[key] ?? "");
  }
  return hash.digest("hex");
}

function titleOf(value: string | undefined, fallback: string, max = 200): string {
  const text =
    value
      // oxlint-disable-next-line no-control-regex -- titles and first lines come from native stores
      ?.replace(/[\u0000-\u001f\u007f]/gu, " ")
      .replace(/\s+/gu, " ")
      .trim() ?? "";
  return text === "" ? fallback : text.slice(0, max);
}

/** A native title wins; a first user line is the fallback; the agent and short id are last. */
function sessionTitle(
  native: string | undefined,
  firstUser: string | undefined,
  fallback: string,
): string {
  const title = titleOf(native, "");
  if (title !== "") return title;
  return titleOf(firstUser, fallback, 100);
}

function shortId(id: string): string {
  return id.length <= 8 ? id : id.slice(0, 8);
}

function nativeName(kind: AgentKind): string {
  return kind === "claude"
    ? "Claude"
    : kind === "codex"
      ? "Codex"
      : kind === "opencode"
        ? "OpenCode"
        : kind;
}

/**
 * The display title for one conversation, read on demand so a page pays only for its own rows.
 * Native title wins; for pi and Codex a bounded prefix supplies it and the first user line.
 */
export async function resolveSessionTitle(
  context: Pick<SourceContext, "kind">,
  raw: RawSession,
): Promise<string> {
  const fallback = `${nativeName(context.kind)} · ${shortId(raw.agentSessionId)}`;
  if (raw.titleFile === undefined) return sessionTitle(raw.title, undefined, fallback);
  if (context.kind === "pi") {
    const { title, firstUserText } = await readPiSessionTitle(raw.titleFile);
    return sessionTitle(title ?? raw.title, firstUserText, fallback);
  }
  const firstUserText = await readRolloutFirstUserText(raw.titleFile);
  return sessionTitle(raw.title, firstUserText, fallback);
}

function claudeRoot(env: Record<string, string>): string {
  const configured = env["CLAUDE_CONFIG_DIR"];
  if (configured !== undefined && configured !== "") return configured;
  const home = env["HOME"];
  return join(home === undefined || home === "" ? homedir() : home, ".claude");
}

function sameClaudeStore(env: Record<string, string>): boolean {
  const processDir = process.env["CLAUDE_CONFIG_DIR"];
  const own = claudeRoot(env);
  return processDir !== undefined && processDir !== ""
    ? own === processDir
    : own === join(process.env["HOME"] || homedir(), ".claude");
}

interface ClaudeListPage {
  sessions: SDKSessionInfo[];
}

async function claudeListPage(
  context: SourceContext,
  offset: number,
  limit: number,
): Promise<SDKSessionInfo[]> {
  if (context.claudeSdk !== undefined) {
    return context.claudeSdk.listSessions({ offset, limit, includeWorktrees: false });
  }
  if (sameClaudeStore(context.env)) {
    return CLAUDE_SDK.listSessions({ offset, limit, includeWorktrees: false });
  }
  const script = join(import.meta.dirname, "../chat/claude-store-child.ts");
  const { stdout } = await execFileAsync(
    process.execPath,
    [script, "list", String(offset), String(limit)],
    {
      env: { ...context.env, CLAUDE_CONFIG_DIR: claudeRoot(context.env) },
      timeout: CHILD_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
    },
  );
  return (JSON.parse(stdout) as ClaudeListPage).sessions;
}

async function claudeInfo(
  context: SourceContext,
  agentSessionId: string,
): Promise<SDKSessionInfo | undefined> {
  if (context.claudeSdk !== undefined) return context.claudeSdk.getSessionInfo(agentSessionId);
  if (sameClaudeStore(context.env)) return CLAUDE_SDK.getSessionInfo(agentSessionId);
  const script = join(import.meta.dirname, "../chat/claude-store-child.ts");
  const { stdout } = await execFileAsync(process.execPath, [script, "info", agentSessionId], {
    env: { ...context.env, CLAUDE_CONFIG_DIR: claudeRoot(context.env) },
    timeout: CHILD_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
  });
  return (JSON.parse(stdout) as { session: SDKSessionInfo | null }).session ?? undefined;
}

async function discoverClaude(context: SourceContext): Promise<SourceDiscovery> {
  const sessions: RawSession[] = [];
  const seen = new Set<string>();
  let truncated = false;
  const page = 200;
  for (let offset = 0; offset < MAX_SESSIONS; offset += page) {
    // oxlint-disable-next-line no-await-in-loop -- the cursor is the page boundary
    const list = await claudeListPage(context, offset, page);
    for (const info of list) {
      if (seen.has(info.sessionId) || info.cwd === undefined) continue;
      seen.add(info.sessionId);
      sessions.push({
        agentSessionId: info.sessionId,
        cwd: info.cwd,
        title: titleOf(
          info.customTitle ?? info.summary ?? info.firstPrompt,
          `Claude · ${shortId(info.sessionId)}`,
        ),
        updatedAt: Number.isFinite(info.lastModified) ? Math.floor(info.lastModified) : null,
        view: "chat",
        model: null,
      });
    }
    if (list.length < page) break;
    if (offset + page >= MAX_SESSIONS) truncated = true;
  }
  return { sessions, truncated };
}

async function discoverPi(context: SourceContext): Promise<SourceDiscovery> {
  const { sessions, truncated } = await listPiSessions(context.env, { maxFiles: MAX_SESSIONS });
  return {
    truncated,
    sessions: sessions.map((session: PiSessionHead) => ({
      agentSessionId: session.id,
      cwd: session.cwd,
      titleFile: session.file,
      updatedAt: Math.floor(session.updatedAt),
      view: "chat",
      model: null,
    })),
  };
}

async function discoverCodex(context: SourceContext): Promise<SourceDiscovery> {
  const home = codexHome(context.env);
  const [{ sessions, truncated }, names] = await Promise.all([
    listCodexSessions(home, { maxFiles: MAX_SESSIONS }),
    // One tail read names every renamed thread; a rollout itself carries no title.
    readCodexThreadNames(home),
  ]);
  return {
    truncated,
    sessions: sessions.map((session: ListedCodexSession) => {
      const title = names.get(session.id);
      return {
        agentSessionId: session.id,
        cwd: session.cwd,
        ...(title === undefined ? {} : { title }),
        titleFile: session.file,
        updatedAt: Math.floor(session.updatedAt),
        view: "terminal",
        model: null,
      };
    }),
  };
}

interface OpenCodeSessionInfo {
  id?: unknown;
  title?: unknown;
  directory?: unknown;
  location?: { directory?: unknown };
  parentID?: unknown;
  busy?: unknown;
  time?: { created?: unknown; updated?: unknown; busy?: unknown };
  model?: { id?: unknown; providerID?: unknown };
}

async function discoverOpenCode(context: SourceContext): Promise<SourceDiscovery> {
  const owner = `import:discovery:${context.storeKey}:${Date.now()}`;
  const server = await context.openCodeServers
    .acquire(owner, {
      command: context.command,
      cwd: context.projectPath,
      env: context.env,
    })
    .catch((error: unknown) => {
      throw new ImportUnsupportedError(
        "opencode",
        error instanceof Error ? error.message : String(error),
      );
    });
  try {
    const response = await fetch(`${server.url}/api/session?limit=${MAX_SESSIONS}`, {
      headers: openCodeAuthHeaders(server),
      signal: AbortSignal.timeout(ACP_TIMEOUT_MS),
    });
    if (!response.ok)
      throw new ImportUnsupportedError(
        "opencode",
        `opencode answered ${response.status} for its session list`,
      );
    const body = (await response.json()) as { data?: unknown };
    const rows = Array.isArray(body.data) ? (body.data as OpenCodeSessionInfo[]) : [];
    const sessions: RawSession[] = [];
    for (const row of rows) {
      if (typeof row.id !== "string" || row.id === "" || row.parentID !== undefined) continue;
      const directory =
        typeof row.directory === "string"
          ? row.directory
          : typeof row.location?.directory === "string"
            ? row.location.directory
            : "";
      if (directory === "") continue;
      const updated = row.time?.updated ?? row.time?.created;
      const model =
        typeof row.model?.id === "string" && row.model.id !== ""
          ? {
              id: row.model.id,
              provider: typeof row.model.providerID === "string" ? row.model.providerID : null,
            }
          : null;
      const busy = row.time?.busy !== undefined || row.busy === true;
      sessions.push({
        agentSessionId: row.id,
        cwd: directory,
        title: titleOf(
          typeof row.title === "string" ? row.title : undefined,
          `OpenCode · ${shortId(row.id)}`,
        ),
        updatedAt:
          typeof updated === "number" && Number.isFinite(updated) ? Math.floor(updated) : null,
        view: "chat",
        model,
        busy,
      });
    }
    return { sessions, truncated: rows.length >= MAX_SESSIONS };
  } finally {
    await context.openCodeServers.release(owner);
  }
}

interface AcpSessionRow {
  sessionId: string;
  cwd?: string;
  title?: string;
  updatedAt?: string;
}

async function discoverAcp(context: SourceContext): Promise<SourceDiscovery> {
  const client = new AcpClient({
    command: context.command,
    args: context.args,
    cwd: context.projectPath,
    env: context.env,
    onNotification: () => undefined,
    exitGraceMs: 1000,
  });
  client.start();
  try {
    const initialized = await client.request<Record<string, unknown>>(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: "corral", version: "1.0.0" },
      },
      ACP_TIMEOUT_MS,
    );
    const capabilities = initialized["agentCapabilities"];
    const sessionCapabilities =
      capabilities !== null && typeof capabilities === "object" && !Array.isArray(capabilities)
        ? (capabilities as Record<string, unknown>)["sessionCapabilities"]
        : undefined;
    const listSupported =
      sessionCapabilities !== null &&
      typeof sessionCapabilities === "object" &&
      !Array.isArray(sessionCapabilities) &&
      (sessionCapabilities as Record<string, unknown>)["list"] !== undefined;
    const loadSupported =
      sessionCapabilities !== null &&
      typeof sessionCapabilities === "object" &&
      !Array.isArray(sessionCapabilities) &&
      (sessionCapabilities as Record<string, unknown>)["load"] !== undefined;
    if (!listSupported || !loadSupported)
      throw new ImportSessionUnresumableError(
        context.kind,
        "this ACP agent cannot list and load existing sessions",
      );
    const listed = await client.request<{ sessions?: unknown }>("session/list", {}, ACP_TIMEOUT_MS);
    const rows = Array.isArray(listed.sessions) ? (listed.sessions as AcpSessionRow[]) : [];
    const sessions: RawSession[] = [];
    for (const row of rows.slice(0, MAX_SESSIONS)) {
      if (typeof row.sessionId !== "string" || row.sessionId === "" || typeof row.cwd !== "string")
        continue;
      const updated = typeof row.updatedAt === "string" ? Date.parse(row.updatedAt) : Number.NaN;
      sessions.push({
        agentSessionId: row.sessionId,
        cwd: row.cwd,
        title: titleOf(row.title, `${context.kind} · ${shortId(row.sessionId)}`),
        updatedAt: Number.isNaN(updated) ? null : Math.floor(updated),
        view: "chat",
        model: null,
      });
    }
    return { sessions, truncated: rows.length >= MAX_SESSIONS };
  } finally {
    await client.stop();
  }
}

export async function discoverSource(context: SourceContext): Promise<SourceDiscovery> {
  try {
    switch (context.kind) {
      case "claude":
        return await discoverClaude(context);
      case "pi":
        return await discoverPi(context);
      case "codex":
        return await discoverCodex(context);
      case "opencode":
        return await discoverOpenCode(context);
      case "antigravity":
      case "acp":
        return await discoverAcp(context);
    }
    throw new Error("unreachable agent kind");
  } catch (error) {
    if (
      error instanceof ImportUnsupportedError ||
      error instanceof ImportSessionUnresumableError ||
      error instanceof ImportSourceReadError
    )
      throw error;
    throw new ImportSourceReadError(
      context.kind,
      `the ${context.kind} store could not be read: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export interface RevalidatedSession {
  session: RawSession;
}

/** Re-reads one conversation by id; a missing record is `undefined`. */
export async function revalidateSource(
  context: SourceContext,
  agentSessionId: string,
): Promise<RawSession | undefined> {
  if (context.kind === "claude") {
    const info = await claudeInfo(context, agentSessionId);
    if (info === undefined || info.cwd === undefined) return undefined;
    return {
      agentSessionId,
      cwd: info.cwd,
      title: titleOf(
        info.customTitle ?? info.summary ?? info.firstPrompt,
        `Claude · ${shortId(agentSessionId)}`,
      ),
      updatedAt: Number.isFinite(info.lastModified) ? Math.floor(info.lastModified) : null,
      view: "chat",
      model: null,
    };
  }
  const discovered = await discoverSource(context);
  return discovered.sessions.find((session) => session.agentSessionId === agentSessionId);
}

export function piStoreRoot(env: Record<string, string>): string {
  return piSessionsRoot(env);
}
