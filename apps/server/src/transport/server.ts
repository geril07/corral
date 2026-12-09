import {
  CAPABILITY_REFUSED_CLOSE_CODE,
  CAPABILITY_SUBPROTOCOL,
  checkProtocolVersion,
  parseOfferedCapability,
  PROTOCOL_MISMATCH_CLOSE_CODE,
} from "@corral/protocol/handshake";
import { RPC_PATH } from "@corral/protocol/rpc";
import {
  resolveConfigDir,
  secretsDirPath,
  settingsFilePath,
} from "@corral/protocol/server-endpoint";
import { statusReportPath } from "@corral/protocol/status-report";
import { RPCHandler } from "@orpc/server/ws";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { createAdmissionService, type AdmissionService } from "../auth/admission.ts";
import { PrincipalConnectionRegistry } from "../auth/principal-connection-registry.ts";
import { ModelPreferencesStore } from "../models/model-preferences.ts";
import { ModelCatalogService } from "../models/model-catalog.ts";
import { ChatService } from "../chat/chat-service.ts";
import type { ChatDriverRegistry, ChatTimeouts } from "../chat/chat-driver.ts";
import type { ClaudeSdk } from "../chat/claude-driver.ts";
import { SqliteChatChoices } from "../chat/sqlite-chat-choices.ts";
import { ChangesService } from "../changes/changes-service.ts";
import { PullRequestStore } from "../changes/pull-request-store.ts";
import { CodexServers } from "../chat/codex-server.ts";
import { OpenCodeServers } from "../chat/opencode-server.ts";
import { watchConfigFile } from "../config/config-watcher.ts";
import { configNaming } from "../config/naming.ts";
import { configTaskSettings } from "../config/task-settings.ts";
import { FilesService } from "../files/files-service.ts";
import { AgentToolSessions, handleMcpRequest, MCP_PATH } from "../mcp/session-tools.ts";
import { IssueImportService, issueImportTimeoutMs } from "../issues/issue-import.ts";
import { ProjectService } from "../projects/project-service.ts";
import { ProjectStore } from "../projects/project-store.ts";
import { SessionService } from "../sessions/session-service.ts";
import { SessionStore } from "../sessions/session-store.ts";
import { SecretStore } from "../secrets/secret-store.ts";
import { OpenCodeIntegration } from "../status/opencode-integration.ts";
import { OpenCodeTuiIdentity } from "../chat/opencode-tui-identity.ts";
import { TerminalChatService } from "../chat/terminal-chat.ts";
import {
  handleTuiIdentityReport,
  tuiIdentityPath,
  tuiIdentitySessionId,
} from "../chat/tui-identity-http.ts";
import { handleStatusReport, statusReportSessionId } from "../status/status-report-http.ts";
import { openDatabase } from "../storage/database.ts";
import { readOrCreateServerId } from "../storage/server-meta.ts";
import { SERVER_FEATURES } from "../server-info.ts";
import { TaskService } from "../tasks/task-service.ts";
import { SerialQueue } from "../tasks/serial-queue.ts";
import type { TaskSettings } from "../tasks/task-settings.ts";
import { TaskStore } from "../tasks/task-store.ts";
import { TerminalRegistry } from "../terminals/terminal-registry.ts";
import { newCapability } from "./capability.ts";
import { createRpcRouter } from "./rpc-router.ts";
import { serveTerminalStream } from "./terminal-stream-socket.ts";

export interface RunningServer {
  readonly url: string;
  /** Per-run secret every client must present; clients get it from the endpoint file. */
  readonly capability: string;
  close(): Promise<void>;
}

/**
 * Port 0 picks a free port; the chosen one is in `url`. Projects, tasks and worktrees live in
 * `dataDir`; without one the server uses a temporary directory that `close` deletes.
 */
export function startServer(options: {
  host: string;
  port: number;
  dataDir?: string;
  /** Task settings; A0 supplies the config-backed ones, tests may pass their own. */
  settings?: TaskSettings;
  /** The home directory `~` names; production uses the user's, tests pass their own. */
  home?: string;
  /**
   * Chat driver deadlines; tests shorten them, production runs the defaults. `drivers` is the
   * service's test seam (`ChatServiceOptions.drivers`): a suite can register a recording driver and
   * exercise the session service's launch wiring without the real agent SDK.
   */
  chat?: Partial<ChatTimeouts> & {
    writerWaitMs?: number;
    boundaryWaitMs?: number;
    drivers?: ChatDriverRegistry;
  };
  /** `gh`/`glab` deadline for the Changes tab's pull-request calls; tests shorten it. */
  pullRequestTimeoutMs?: number;
  /** Metadata process deadline; tests shorten it against isolated fake CLIs. */
  modelCatalogTimeoutMs?: number;
  /** Test seam for Claude's SDK metadata probe; production uses the installed Agent SDK. */
  claudeSdk?: ClaudeSdk;
  /** Test barrier for the reserved OpenCode terminal launch. */
  beforeOpenCodeTerminal?: (sessionId: string) => Promise<void>;
  /**
   * Test seam: builds the run's admission service once the per-run capability exists. Production
   * omits it; a suite uses it for synthetic principals and to hold the service for revocation.
   */
  admissionFactory?: (options: {
    capability: string;
    registry: PrincipalConnectionRegistry;
  }) => AdmissionService;
}): Promise<RunningServer> {
  const temporaryDataDir =
    options.dataDir === undefined ? mkdtempSync(join(tmpdir(), "corral-data-")) : undefined;
  const dataDir = options.dataDir ?? temporaryDataDir!;
  const home = options.home ?? homedir();
  const capability = newCapability();
  const database = openDatabase(dataDir);
  const serverId = readOrCreateServerId(database);
  const registry = new PrincipalConnectionRegistry();
  const admission =
    options.admissionFactory?.({ capability, registry }) ??
    createAdmissionService({ capability, registry });
  const terminals = new TerminalRegistry();
  const projectStore = new ProjectStore(database);
  const taskStore = new TaskStore(database);
  const sessionStore = new SessionStore(database);
  const workspaces = new SerialQueue();
  // Built before the chat service, which tells it when an agent's tool call may have changed a
  // workspace; neither waits for the other, because the changes read model only knows the stores.
  // The pull request is its own row (C6 decision b), so a link and a state refresh never rewrite
  // the task.
  const changes = new ChangesService({
    tasks: taskStore,
    projects: projectStore,
    sessions: sessionStore,
    pullRequests: new PullRequestStore(database),
    workspaces,
    ...(options.pullRequestTimeoutMs === undefined
      ? {}
      : { pullRequestTimeoutMs: options.pullRequestTimeoutMs }),
  });
  const { drivers: chatDrivers, ...chatTimeouts } = options.chat ?? {};
  const chat = new ChatService({
    dataDir,
    // The session's choice, thinking memory and queue are server state: they outlive a restart
    // and are not part of the immutable launch snapshot.
    choices: new SqliteChatChoices(database),
    ...(options.chat === undefined ? {} : { timeouts: chatTimeouts }),
    ...(chatDrivers === undefined ? {} : { drivers: chatDrivers }),
    onWorkspaceChange: (sessionId) => changes.workspaceChanged(sessionId),
  });
  // One `opencode serve` for this run: both legs of an OpenCode session attach to it, so its
  // lifetime is the session service's, not one driver's (C1).
  const openCodeServers = new OpenCodeServers({
    dataDir,
    ...(options.chat === undefined
      ? {}
      : {
          ...(options.chat.readyTimeoutMs === undefined
            ? {}
            : { readyTimeoutMs: options.chat.readyTimeoutMs }),
          ...(options.chat.exitGraceMs === undefined
            ? {}
            : { exitGraceMs: options.chat.exitGraceMs }),
        }),
  });
  // One `codex app-server` per Codex session: the chat driver and the terminal leg are clients of
  // it, so the two views are live at once and the process is the session's writer (C3).
  const codexServers = new CodexServers({
    dataDir,
    ...(options.chat === undefined
      ? {}
      : {
          ...(options.chat.readyTimeoutMs === undefined
            ? {}
            : { readyTimeoutMs: options.chat.readyTimeoutMs }),
          ...(options.chat.exitGraceMs === undefined
            ? {}
            : { exitGraceMs: options.chat.exitGraceMs }),
        }),
  });
  const secrets = new SecretStore(secretsDirPath(dataDir));
  const config = watchConfigFile(settingsFilePath(resolveConfigDir(process.env, home)), {
    dataDir,
    secrets,
  });
  const modelPreferences = new ModelPreferencesStore(resolveConfigDir(process.env, home));
  const modelCatalog = new ModelCatalogService({
    config,
    projects: projectStore,
    tasks: taskStore,
    dataDir,
    ...(options.modelCatalogTimeoutMs === undefined
      ? {}
      : { timeoutMs: options.modelCatalogTimeoutMs }),
    ...(options.claudeSdk === undefined ? {} : { claudeSdk: options.claudeSdk }),
  });
  // Known once the server listens, which is before any session starts.
  let httpOrigin = "";
  let taskService: TaskService | undefined;
  const sessionTools = new AgentToolSessions({
    // Defined below, like `tasks` in the session service; a call arrives only after startup.
    tasks: {
      attachWorktree: (...args) => {
        if (taskService === undefined) throw new Error("tasks are not ready");
        return taskService.attachWorktree(...args);
      },
    },
    dataDir,
    home,
    mcpUrl: () => (httpOrigin === "" ? "" : `${httpOrigin}${MCP_PATH}`),
  });
  const sessions = new SessionService({
    store: sessionStore,
    tasks: taskStore,
    terminals,
    chat,
    ...(options.beforeOpenCodeTerminal === undefined
      ? {}
      : { beforeOpenCodeTerminal: options.beforeOpenCodeTerminal }),
    statusUrl: (sessionId) => `${httpOrigin}${statusReportPath(sessionId)}`,
    tuiIdentityUrl: (sessionId) => `${httpOrigin}${tuiIdentityPath(sessionId)}`,
    openCode: OpenCodeIntegration.install(dataDir),
    openCodeTuiIdentity: OpenCodeTuiIdentity.install(dataDir),
    openCodeServers,
    codexServers,
    config,
    secrets,
    home,
    modelCatalog,
    // Defined below, once there is a TaskService to notify; called only after startup.
    taskEvents: {
      primarySessionRemoved: () => tasks.primarySessionRemoved(),
      taskActivated: (taskId) => tasks.taskActivated(taskId),
    },
    tools: sessionTools,
  });
  const tasks = new TaskService({
    dataDir,
    store: taskStore,
    projects: projectStore,
    sessions,
    // A0's config supplies the worktree root, branch prefix and slug mode; tests may pass their own.
    settings: options.settings ?? configTaskSettings(config, { home }),
    // `naming` and its profiles, read on every create so an edit applies without a restart.
    naming: configNaming(config, secrets, home),
    workspaces,
    workspaceChanged: (id) => changes.workspaceChanged(id, { byTask: true }),
  });
  taskService = tasks;
  const issues = new IssueImportService({ timeoutMs: issueImportTimeoutMs(process.env) });
  const projects = new ProjectService(projectStore, tasks, issues, { home });
  const files = new FilesService({ tasks, sessions: sessionStore, terminals, config });
  const terminalChat = new TerminalChatService({
    terminals,
    target: (sessionId) => sessions.terminalChatTarget(sessionId),
    watchTargets: (sessionId, signal) => sessions.watchTerminalChatTargets(sessionId, signal),
  });
  const rpc = new RPCHandler(
    createRpcRouter({
      admission,
      serverId,
      features: SERVER_FEATURES,
      config,
      secrets,
      projects,
      tasks,
      sessions,
      chat,
      terminalChat,
      changes,
      terminals,
      files,
      modelPreferences,
      modelCatalog,
    }),
  );
  const http = createServer((request, response) => {
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    if (pathname === MCP_PATH) {
      handleMcpRequest(request, response, sessionTools).catch(() => {
        if (!response.headersSent) response.writeHead(500);
        response.end();
      });
      return;
    }
    const identitySession = tuiIdentitySessionId(pathname);
    if (identitySession !== undefined) {
      handleTuiIdentityReport(request, response, identitySession, sessions).catch(() => {
        if (!response.headersSent) response.writeHead(500);
        response.end();
      });
      return;
    }
    const sessionId = statusReportSessionId(pathname);
    if (sessionId === undefined) {
      response.writeHead(404).end();
      return;
    }
    handleStatusReport(request, response, sessionId, sessions).catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  const wss = new WebSocketServer({
    noServer: true,
    // Negotiate only the marker, so the token is not echoed in the handshake response.
    handleProtocols: (protocols) =>
      protocols.has(CAPABILITY_SUBPROTOCOL) ? CAPABILITY_SUBPROTOCOL : false,
  });

  http.on("upgrade", (request, socket, head) => {
    const offered = parseOfferedCapability(
      subprotocolsOf(request.headers["sec-websocket-protocol"]),
    );
    if (!offered.hasMarker) {
      // Before routing, so a probe that never names the capability learns nothing about paths.
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const principal = admission.admitCapability(offered.token ?? "");
    if (principal === null) {
      // A marker with a bad token upgrades only to close 4002: browsers cannot read an HTTP
      // rejection of an upgrade, and routing before this check would leak a terminal-id oracle.
      wss.handleUpgrade(request, socket, head, (ws) => ws.close(CAPABILITY_REFUSED_CLOSE_CODE));
      return;
    }
    const url = new URL(request.url ?? "/", "ws://localhost");
    const route = routeOf(url.pathname);
    if (!route) {
      socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      const mismatch = checkProtocolVersion(url);
      if (mismatch) {
        ws.close(PROTOCOL_MISMATCH_CLOSE_CODE, JSON.stringify(mismatch));
        return;
      }
      // Re-check before tracking: a revocation may land between admission and this callback.
      if (admission.resolvePrincipal(principal.id) === null) {
        ws.close(CAPABILITY_REFUSED_CLOSE_CODE);
        return;
      }
      if (route.kind === "rpc") {
        const untrack = registry.track(principal.id, ws);
        ws.once("close", untrack);
        // `RPCHandler` exposes no abort hook; its peer aborts in-flight requests when the Close
        // frame lands, which is prompt enough for a cooperative client.
        void rpc.upgrade(ws, { context: { principalId: principal.id } });
        return;
      }
      const detach = serveTerminalStream(
        ws,
        terminals.get(route.terminalId),
        principal.id,
        admission,
      );
      // The stream's teardown is also its revocation hook: a stalled peer that ignores the Close
      // frame must not keep the attachment for `ws`'s close timeout.
      const untrack = registry.track(principal.id, ws, detach);
      ws.once("close", untrack);
    });
  });

  let closing: Promise<void> | undefined;
  async function shutDown() {
    config.close();
    modelPreferences.close();
    terminateAll(wss.clients);
    http.closeAllConnections();
    await modelCatalog.close();
    await sessions.shutDown();
    await Promise.all([terminals.closeAll(), new Promise((done) => http.close(done))]);
    database.close();
    if (temporaryDataDir) rmSync(temporaryDataDir, { recursive: true, force: true });
  }

  return new Promise((resolve, reject) => {
    http.once("error", (error) => {
      modelPreferences.close();
      database.close();
      reject(error);
    });
    http.listen(options.port, options.host, () => {
      const address = http.address();
      if (address === null || typeof address === "string")
        throw new Error(`unexpected address ${address}`);
      httpOrigin = `http://${loopbackHost(options.host)}:${address.port}`;
      sessions.restore();
      resolve({
        url: `ws://${loopbackHost(options.host)}:${address.port}`,
        capability,
        close: () => (closing ??= shutDown()),
      });
    });
  });
}

/**
 * The host a process on this machine dials for a server bound to `host`: a wildcard bind is not a
 * destination, and an IPv6 literal needs brackets before it can sit beside a port in a URL.
 */
export function loopbackHost(host: string): string {
  if (host === "" || host === "0.0.0.0") return "127.0.0.1";
  if (host === "::") return "[::1]";
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

type Route = { kind: "rpc" } | { kind: "terminal-stream"; terminalId: string };

const TERMINAL_STREAM_PATH = /^\/terminals\/([^/]+)$/;

function routeOf(pathname: string): Route | undefined {
  if (pathname === RPC_PATH) return { kind: "rpc" };
  const match = TERMINAL_STREAM_PATH.exec(pathname);
  if (!match) return undefined;
  try {
    return { kind: "terminal-stream", terminalId: decodeURIComponent(match[1]!) };
  } catch {
    return undefined;
  }
}

function terminateAll(sockets: Iterable<WebSocket>): void {
  for (const socket of sockets) socket.terminate();
}

/** `Sec-WebSocket-Protocol` is a comma-separated list; Node may hand it over as one or many. */
function subprotocolsOf(header: string | string[] | undefined): string[] {
  if (header === undefined) return [];
  const text = Array.isArray(header) ? header.join(",") : header;
  return text
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}
