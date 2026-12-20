import type { Principal } from "@corral/protocol/auth";
import {
  ACCESS_TOKEN_REFUSED_CLOSE_CODE,
  ACCESS_TOKEN_SUBPROTOCOL,
  checkProtocolVersion,
  parseOfferedCredential,
  PROTOCOL_MISMATCH_CLOSE_CODE,
  TICKET_SUBPROTOCOL,
  WS_CLOSE_REASON_REVOKED,
  WS_CLOSE_REASON_TICKET_INVALID,
} from "@corral/protocol/handshake";
import { RPC_PATH, type ServerAccessInfo } from "@corral/protocol/rpc";
import {
  resolveConfigDir,
  secretsDirPath,
  settingsFilePath,
} from "@corral/protocol/server-endpoint";
import { RPCHandler } from "@orpc/server/ws";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import {
  createAdmissionService,
  type AdmissionFactoryOptions,
  type AdmissionService,
} from "../auth/admission.ts";
import { createAuthHttpHandler, type PairRateLimitOptions } from "../auth/auth-http.ts";
import { isLoopbackOnlyHost, listReachableEndpoints } from "../auth/network-endpoints.ts";
import { PairedDeviceStore } from "../auth/paired-devices.ts";
import { buildPairingUrl, PairingCodeStore } from "../auth/pairing-codes.ts";
import { PrincipalConnectionRegistry } from "../auth/principal-connection-registry.ts";
import { PublicDomainStore } from "../auth/public-domains.ts";
import { WsTicketStore, type WsTicketTarget } from "../auth/ws-tickets.ts";
import { ModelPreferencesStore } from "../models/model-preferences.ts";
import { CommandCatalogService } from "../models/command-catalog.ts";
import { ModelCatalogService } from "../models/model-catalog.ts";
import { ChatService } from "../chat/chat-service.ts";
import {
  ChatAttachmentStore,
  createChatAttachmentHttpHandler,
  DEFAULT_CHAT_ATTACHMENT_LIMITS,
  type ChatAttachmentLimits,
} from "../chat/chat-attachments.ts";
import { ChatMaintenance, type ChatMaintenanceOptions } from "../chat/chat-maintenance.ts";
import { DelegationManager } from "../chat/delegation-manager.ts";
import type { ChatDriverRegistry, ChatTimeouts } from "../chat/chat-driver.ts";
import type { ClaudeSdk } from "../chat/claude-driver.ts";
import { SqliteChatChoices } from "../chat/sqlite-chat-choices.ts";
import { SqliteChatRunStore } from "../chat/chat-runs.ts";
import { SqlitePendingFirstTurnStore } from "../chat/pending-first-turns.ts";
import { SqliteChatSubagentRunStore } from "../chat/subagent-runs.ts";
import { SqliteChatTimelineStore } from "../chat/chat-timeline-store.ts";
import { ChangesService } from "../changes/changes-service.ts";
import { PullRequestStore } from "../changes/pull-request-store.ts";
import { OpenCodeServers } from "../chat/opencode-server.ts";
import { watchConfigFile } from "../config/config-watcher.ts";
import { configNaming } from "../config/naming.ts";
import { configTaskSettings } from "../config/task-settings.ts";
import { FilesService } from "../files/files-service.ts";
import type { WorkspaceFileSearchOptions } from "../files/workspace-file-search.ts";
import { AgentToolSessions, handleMcpRequest, MCP_PATH } from "../mcp/session-tools.ts";
import { IssueImportService, issueImportTimeoutMs } from "../issues/issue-import.ts";
import { ProjectService } from "../projects/project-service.ts";
import { ImportService } from "../imports/import-service.ts";
import { ProjectStore } from "../projects/project-store.ts";
import { SessionService } from "../sessions/session-service.ts";
import { SessionStore } from "../sessions/session-store.ts";
import { SecretStore } from "../secrets/secret-store.ts";
import { openDatabase } from "../storage/database.ts";
import { readOrCreateServerId } from "../storage/server-meta.ts";
import { SERVER_FEATURES } from "../server-info.ts";
import { TaskService } from "../tasks/task-service.ts";
import { SerialQueue } from "../tasks/serial-queue.ts";
import type { TaskSettings } from "../tasks/task-settings.ts";
import { TaskStore } from "../tasks/task-store.ts";
import { TerminalRegistry } from "../terminals/terminal-registry.ts";
import { newAccessToken } from "./access-token.ts";
import { parsePublicUrl } from "./public-url.ts";
import { createRpcRouter } from "./rpc-router.ts";
import { DEFAULT_WEB_DIR, serveStaticWeb } from "./static-web.ts";
import { serveTerminalStream } from "./terminal-stream-socket.ts";

const DEFAULT_WS_PING_INTERVAL_MS = 25_000;

export interface RunningServer {
  readonly url: string;
  /**
   * The loopback-only origin of the agent listener. Agent processes receive URLs on this origin,
   * so a client listener bound to a LAN or tunnel address is never their destination.
   */
  readonly agentUrl: string;
  /** Per-run secret every client must present; clients get it from the endpoint file. */
  readonly accessToken: string;
  /** Warm default enabled/found model catalogs asynchronously if the server has not begun closing. */
  prewarmModelCatalog(): void;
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
  /**
   * The HTTPS origin a remote client will dial. Validated here so a malformed endpoint fails
   * before the server listens; the pairing flow that publishes it is a later slice.
   */
  publicUrl?: string;
  /** The built web client to serve; defaults to `apps/web/dist` beside this package. */
  webDir?: string;
  /** Server-initiated WebSocket liveness probe; tests shorten it. */
  wsPingIntervalMs?: number;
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
    subagentCoalesceMs?: number;
    drivers?: ChatDriverRegistry;
  };
  /** `gh`/`glab` deadline for the Changes tab's pull-request calls; tests shorten it. */
  pullRequestTimeoutMs?: number;
  /** Metadata process deadline; tests shorten it against isolated fake CLIs. */
  modelCatalogTimeoutMs?: number;
  commandCatalogTimeoutMs?: number;
  /**
   * Warm default enabled/found model catalogs asynchronously once listeners are ready.
   * Defaults to `false` so tests that start a server never spawn host or fake CLIs unexpectedly.
   */
  prewarmModelCatalog?: boolean;
  /** Probe installed agent CLIs with `--version` in the background; defaults to `false` for tests. */
  probeAgentVersions?: boolean;
  /** Test seam for Claude's SDK metadata probe; production uses the installed Agent SDK. */
  claudeSdk?: ClaudeSdk;
  /** Test seam for `POST /auth/pair` rate limiting; production uses 10 attempts per 5 minutes. */
  pairRateLimit?: PairRateLimitOptions;
  /** Server-side upload caps; tests shrink them, production runs the defaults. */
  attachmentLimits?: Partial<ChatAttachmentLimits>;
  /** Test seam: bounds the `files.search` index so truncation is observable without 25k files. */
  fileSearch?: WorkspaceFileSearchOptions;
  /** Chat retention and SQLite maintenance; tests shorten the windows and interval. */
  chatMaintenance?: Partial<Omit<ChatMaintenanceOptions, "dataDir" | "db">>;
  /**
   * Cross-origin access for the attachment routes. The browser test harness renders the app on
   * its own origin; production clients are served by this server and need no CORS. It never
   * enables credentials: the access-token header is still required.
   */
  attachmentCors?: boolean;
  /**
   * Test seam: builds the run's admission service once the per-run access token exists. Production
   * omits it; a suite uses it for synthetic principals and to hold the service for revocation.
   */
  admissionFactory?: (options: AdmissionFactoryOptions) => AdmissionService;
}): Promise<RunningServer> {
  const publicUrl = options.publicUrl === undefined ? undefined : parsePublicUrl(options.publicUrl);
  const webDir = options.webDir ?? DEFAULT_WEB_DIR;
  const wsPingIntervalMs = options.wsPingIntervalMs ?? DEFAULT_WS_PING_INTERVAL_MS;
  if (!Number.isFinite(wsPingIntervalMs) || wsPingIntervalMs <= 0) {
    throw new Error(`wsPingIntervalMs must be a positive number, got ${wsPingIntervalMs}`);
  }
  const temporaryDataDir =
    options.dataDir === undefined ? mkdtempSync(join(tmpdir(), "corral-data-")) : undefined;
  const dataDir = options.dataDir ?? temporaryDataDir!;
  const home = options.home ?? homedir();
  const accessToken = newAccessToken();
  const database = openDatabase(dataDir);
  const serverId = readOrCreateServerId(database);
  const registry = new PrincipalConnectionRegistry();
  const devices = new PairedDeviceStore(database);
  const publicDomains = new PublicDomainStore(database);
  const pairingCodes = new PairingCodeStore();
  const tickets = new WsTicketStore();
  const admission =
    options.admissionFactory?.({ accessToken, registry, devices, tickets }) ??
    createAdmissionService({ accessToken, registry, devices, tickets });
  // Known once the client listener binds; `devices.createPairingCode` runs only after that.
  let clientPort: number | undefined;
  const pairingUrlFor = (code: string): string | null =>
    clientPort === undefined
      ? null
      : buildPairingUrl({
          code,
          domains: publicDomains.listAll(publicUrl),
          host: options.host,
          port: clientPort,
        });
  const serverAccess = (): ServerAccessInfo => {
    const port = clientPort ?? 0;
    const domains = publicDomains.listAll(publicUrl);
    return {
      listenHost: options.host,
      listenPort: port,
      loopbackOnly: isLoopbackOnlyHost(options.host),
      domains,
      endpoints: listReachableEndpoints({ host: options.host, port, domains }),
    };
  };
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
  const { drivers: chatDrivers, subagentCoalesceMs, ...chatTimeouts } = options.chat ?? {};
  const attachments = new ChatAttachmentStore(
    database,
    dataDir,
    options.attachmentLimits ?? DEFAULT_CHAT_ATTACHMENT_LIMITS,
  );
  const chat = new ChatService({
    dataDir,
    // The session's choice, thinking memory and queue are server state: they outlive a restart
    // and are not part of the immutable launch snapshot.
    choices: new SqliteChatChoices(database),
    timelines: new SqliteChatTimelineStore(database, dataDir),
    attachments,
    runs: new SqliteChatRunStore(database),
    ...(options.chat === undefined ? {} : { timeouts: chatTimeouts }),
    ...(chatDrivers === undefined ? {} : { drivers: chatDrivers }),
    onWorkspaceChange: (sessionId) => changes.workspaceChanged(sessionId),
  });
  const chatMaintenance = new ChatMaintenance({
    dataDir,
    db: database,
    // A live frontend may still hold the scope whose pre-rewind epoch it is showing.
    retainScope: (scope) => chat.hasLiveFrontend(scope.sessionId),
    ...options.chatMaintenance,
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
  const secrets = new SecretStore(secretsDirPath(dataDir));
  const config = watchConfigFile(settingsFilePath(resolveConfigDir(process.env, home)), {
    dataDir,
    secrets,
    ...(options.probeAgentVersions === undefined
      ? {}
      : { probeVersions: options.probeAgentVersions }),
  });
  const modelPreferences = new ModelPreferencesStore(resolveConfigDir(process.env, home));
  const modelCatalog = new ModelCatalogService({
    config,
    projects: projectStore,
    tasks: taskStore,
    dataDir,
    openCodeServers,
    ...(options.modelCatalogTimeoutMs === undefined
      ? {}
      : { timeoutMs: options.modelCatalogTimeoutMs }),
    ...(options.claudeSdk === undefined ? {} : { claudeSdk: options.claudeSdk }),
  });
  const commandCatalog = new CommandCatalogService({
    config,
    projects: projectStore,
    tasks: taskStore,
    dataDir,
    openCodeServers,
    ...(options.commandCatalogTimeoutMs === undefined
      ? {}
      : { timeoutMs: options.commandCatalogTimeoutMs }),
    ...(options.claudeSdk === undefined ? {} : { claudeSdk: options.claudeSdk }),
  });
  // Known once the agent listener is bound, which is before any session starts.
  let agentOrigin = "";
  let taskService: TaskService | undefined;
  let delegationManager: DelegationManager | undefined;
  const taskSettings = options.settings ?? configTaskSettings(config, { home });
  const sessionTools = new AgentToolSessions({
    // Defined below, like `tasks` in the session service; a call arrives only after startup.
    tasks: {
      attachWorktree: (...args) => {
        if (taskService === undefined) throw new Error("tasks are not ready");
        return taskService.attachWorktree(...args);
      },
      createWorktree: (...args) => {
        if (taskService === undefined) throw new Error("tasks are not ready");
        return taskService.createWorktree(...args);
      },
    },
    // Only a chat session with persisted rows advertises the history tool; a brand-new chat has
    // nothing to read back.
    history: {
      available: (sessionId) => {
        const stored = sessionStore.get(sessionId);
        return stored !== undefined && chat.hasPersistedTimeline(sessionId);
      },
      read: (sessionId, query) => chat.readHistoryItems(sessionId, query),
    },
    // Only live chat parent sessions advertise delegation tools (depth = 1).
    delegation: {
      available: (sessionId) => {
        const stored = sessionStore.get(sessionId);
        return stored !== undefined && chat.hasLiveFrontend(sessionId);
      },
      listAgents: (sessionId) => {
        if (delegationManager === undefined) throw new Error("delegation is not ready");
        return delegationManager.listAgents(sessionId);
      },
      delegate: (sessionId, input) => {
        if (delegationManager === undefined) throw new Error("delegation is not ready");
        return delegationManager.delegate(sessionId, input);
      },
      status: (sessionId, subagentId) => {
        if (delegationManager === undefined) throw new Error("delegation is not ready");
        return delegationManager.status(sessionId, subagentId);
      },
      message: async (sessionId, subagentId, prompt) => {
        if (delegationManager === undefined) throw new Error("delegation is not ready");
        await delegationManager.message(sessionId, subagentId, prompt, { requireIdle: true });
        return { subagentId, status: "running" as const };
      },
      cancel: async (sessionId, subagentId) => {
        if (delegationManager === undefined) throw new Error("delegation is not ready");
        await delegationManager.cancel(sessionId, subagentId);
        return { subagentId, status: "canceled" as const };
      },
    },
    dataDir,
    home,
    mcpUrl: () => (agentOrigin === "" ? "" : `${agentOrigin}${MCP_PATH}`),
  });
  const delegation = new DelegationManager({
    chat,
    runs: new SqliteChatSubagentRunStore(database),
    sessions: sessionStore,
    tasks: taskStore,
    projects: projectStore,
    config,
    secrets,
    home,
    openCodeServers,
    taskSettings,
    modelCatalog,
    modelPreferences,
    tools: sessionTools,
    ...(subagentCoalesceMs === undefined ? {} : { coalesceWindowMs: subagentCoalesceMs }),
  });
  delegationManager = delegation;
  const sessions = new SessionService({
    store: sessionStore,
    tasks: taskStore,
    terminals,
    chat,
    openCodeServers,
    config,
    secrets,
    home,
    pendingFirstTurns: new SqlitePendingFirstTurnStore(database),
    // Defined below, once there is a TaskService to notify; called only after startup.
    taskEvents: {
      primarySessionRemoved: () => tasks.primarySessionRemoved(),
      taskForked: (task) => tasks.taskForked(task),
      taskActivated: (taskId) => tasks.taskActivated(taskId),
    },
    tools: sessionTools,
    delegation,
  });
  chat.setSubagentActivityHandler(() => sessions.notifySessionActivity());
  delegation.setSessionActivityHandler(() => sessions.notifySessionActivity());
  chat.setModelChangedHandler((sessionId, model) =>
    sessions.recordChatModelChange(sessionId, model),
  );
  chat.setProviderSwitchHandler((sessionId, entry) =>
    sessions.executeQueuedProviderSwitch(sessionId, entry),
  );
  const tasks = new TaskService({
    dataDir,
    store: taskStore,
    projects: projectStore,
    sessions,
    // A0's config supplies the worktree root, branch prefix and slug mode; tests may pass their own.
    settings: taskSettings,
    // `naming` and its profiles, read on every create so an edit applies without a restart.
    naming: configNaming(config, secrets, home),
    workspaces,
    attachments: {
      assertOwner: (ownerId, ids) => chat.assertStagedAttachmentsOwner(ownerId, ids),
      staged: (ownerId, ids) => chat.stagedAttachments(ownerId, ids),
    },
    workspaceChanged: (id) => changes.workspaceChanged(id, { byTask: true }),
  });
  taskService = tasks;
  const issues = new IssueImportService({ timeoutMs: issueImportTimeoutMs(process.env) });
  const projects = new ProjectService(projectStore, tasks, issues, { home });
  const imports = new ImportService({
    db: database,
    projects: projectStore,
    tasks: taskStore,
    taskService: tasks,
    sessions: sessionStore,
    sessionService: sessions,
    runs: chat.runs,
    workspaces,
    openCodeServers,
    ...(options.claudeSdk === undefined ? {} : { claudeSdk: options.claudeSdk }),
  });
  // A private import that never published is not a task the user made: drop it and its rows.
  imports.recover();
  const files = new FilesService({
    tasks,
    sessions: sessionStore,
    projects,
    terminals,
    config,
    fileSearch: options.fileSearch,
  });
  const rpc = new RPCHandler(
    createRpcRouter({
      admission,
      serverId,
      features: SERVER_FEATURES,
      devices,
      pairingCodes,
      pairingUrlFor,
      publicDomains,
      cliPublicUrl: publicUrl,
      serverAccess,
      config,
      secrets,
      projects,
      tasks,
      sessions,
      imports,
      chat,
      delegation,
      changes,
      terminals,
      files,
      modelPreferences,
      modelCatalog,
      commandCatalog,
    }),
  );
  const handleAuthHttp = createAuthHttpHandler({
    serverId,
    publicUrls: () => publicDomains.allUrls(publicUrl),
    clientPort: () => clientPort,
    admission,
    devices,
    pairingCodes,
    tickets,
    pairRateLimit: options.pairRateLimit,
  });
  const handleAttachmentHttp = createChatAttachmentHttpHandler({
    store: attachments,
    sessions: sessionStore,
    admission,
    publicUrls: () => publicDomains.allUrls(publicUrl),
    clientPort: () => clientPort,
    ...(options.attachmentCors === undefined ? {} : { cors: options.attachmentCors }),
  });
  // The client listener is the only address a browser, tunnel or LAN peer can reach: it serves the
  // auth routes, the static app, and the authenticated WebSockets, never the agent callbacks.
  const clientHttp = createServer((request, response) => {
    if (handleAuthHttp(request, response)) return;
    if (handleAttachmentHttp(request, response)) return;
    serveStaticWeb(request, response, webDir);
  });
  // The agent listener is loopback-only and unadvertised; agent processes learn its origin through
  // their launch environment, and nothing else is routed here.
  const agentHttp = createServer((request, response) => {
    const parsedUrl = parseRequestUrl(request.url, "http://localhost");
    if (parsedUrl === null) {
      response.writeHead(400).end();
      return;
    }
    const pathname = parsedUrl.pathname;
    if (pathname === MCP_PATH) {
      handleMcpRequest(request, response, sessionTools).catch(() => {
        if (!response.headersSent) response.writeHead(500);
        response.end();
      });
      return;
    }
    response.writeHead(404).end();
  });
  const wss = new WebSocketServer({
    noServer: true,
    // Negotiate only the marker, so the access token or ticket is never echoed in the response.
    handleProtocols: (protocols) => {
      if (protocols.has(ACCESS_TOKEN_SUBPROTOCOL)) return ACCESS_TOKEN_SUBPROTOCOL;
      if (protocols.has(TICKET_SUBPROTOCOL)) return TICKET_SUBPROTOCOL;
      return false;
    },
  });

  // A half-open socket (a sleeping laptop, a dead tunnel) otherwise occupies its principal and
  // terminal attachment forever. A client that answers the protocol ping keeps the socket; one
  // that misses a full interval is terminated on the next tick.
  const liveness = new WeakMap<WebSocket, { alive: boolean }>();
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      const state = liveness.get(ws);
      if (state === undefined) continue;
      if (!state.alive) {
        ws.terminate();
        continue;
      }
      state.alive = false;
      if (ws.readyState === ws.OPEN) ws.ping();
    }
  }, wsPingIntervalMs);
  heartbeat.unref();

  function completeUpgrade(
    request: Parameters<WebSocketServer["handleUpgrade"]>[0],
    socket: Parameters<WebSocketServer["handleUpgrade"]>[1],
    head: Parameters<WebSocketServer["handleUpgrade"]>[2],
    url: URL,
    route: Route,
    principal: Principal,
  ): void {
    wss.handleUpgrade(request, socket, head, (ws) => {
      const mismatch = checkProtocolVersion(url);
      if (mismatch) {
        ws.close(PROTOCOL_MISMATCH_CLOSE_CODE, JSON.stringify(mismatch));
        return;
      }
      // Re-check before tracking: a revocation may land between admission and this callback.
      if (admission.resolvePrincipal(principal.id) === null) {
        ws.close(ACCESS_TOKEN_REFUSED_CLOSE_CODE, WS_CLOSE_REASON_REVOKED);
        return;
      }
      const state = { alive: true };
      liveness.set(ws, state);
      ws.on("pong", () => {
        state.alive = true;
      });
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
  }

  clientHttp.on("upgrade", (request, socket, head) => {
    const offered = parseOfferedCredential(
      subprotocolsOf(request.headers["sec-websocket-protocol"]),
    );
    if (!offered.hasMarker) {
      // Before routing, so a probe that never names a credential learns nothing about paths.
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    if (offered.kind === "access-token") {
      const principal = admission.admitAccessToken(offered.token ?? "");
      if (principal === null) {
        // A marker with a bad token upgrades only to close 4002: browsers cannot read an HTTP
        // rejection of an upgrade, and routing before this check would leak a terminal-id oracle.
        wss.handleUpgrade(request, socket, head, (ws) => ws.close(ACCESS_TOKEN_REFUSED_CLOSE_CODE));
        return;
      }
      const url = parseRequestUrl(request.url, "ws://localhost");
      if (url === null) {
        socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      const route = routeOf(url.pathname);
      if (!route) {
        socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
        return;
      }
      completeUpgrade(request, socket, head, url, route, principal);
      return;
    }

    const url = parseRequestUrl(request.url, "ws://localhost");
    if (url === null) {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const route = routeOf(url.pathname);
    // Any non-route path can never match a valid ticket target; close 4002 without touching the
    // ticket store so unauthenticated probes cannot distinguish route shapes and real tickets are
    // never burned.
    if (!offered.token || !route) {
      wss.handleUpgrade(request, socket, head, (ws) =>
        ws.close(ACCESS_TOKEN_REFUSED_CLOSE_CODE, WS_CLOSE_REASON_TICKET_INVALID),
      );
      return;
    }
    const expectedTarget: WsTicketTarget =
      route.kind === "rpc" ? "rpc" : `terminal:${route.terminalId}`;
    const principal = admission.admitWsTicket(offered.token, expectedTarget);
    if (principal === null) {
      wss.handleUpgrade(request, socket, head, (ws) =>
        ws.close(ACCESS_TOKEN_REFUSED_CLOSE_CODE, WS_CLOSE_REASON_TICKET_INVALID),
      );
      return;
    }
    completeUpgrade(request, socket, head, url, route, principal);
  });

  let closing: Promise<void> | undefined;
  async function shutDown() {
    clearInterval(heartbeat);
    chatMaintenance.close();
    config.close();
    modelPreferences.close();
    terminateAll(wss.clients);
    clientHttp.closeAllConnections();
    agentHttp.closeAllConnections();
    await modelCatalog.close();
    await commandCatalog.close();
    await sessions.shutDown();
    await Promise.all([terminals.closeAll(), closeListener(clientHttp), closeListener(agentHttp)]);
    database.close();
    if (temporaryDataDir) rmSync(temporaryDataDir, { recursive: true, force: true });
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let listening = 0;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearInterval(heartbeat);
      chatMaintenance.close();
      config.close();
      modelPreferences.close();
      terminateAll(wss.clients);
      clientHttp.closeAllConnections();
      agentHttp.closeAllConnections();
      void closeListener(clientHttp);
      void closeListener(agentHttp);
      database.close();
      if (temporaryDataDir) rmSync(temporaryDataDir, { recursive: true, force: true });
      reject(error);
    };
    const start = () => {
      if (settled) return;
      listening += 1;
      if (listening < 2) return;
      const boundClientPort = portOf(clientHttp);
      const agentPort = portOf(agentHttp);
      if (boundClientPort === undefined || agentPort === undefined) {
        fail(new Error("one of the HTTP listeners reported no bound port"));
        return;
      }
      clientPort = boundClientPort;
      settled = true;
      agentOrigin = `http://127.0.0.1:${agentPort}`;
      sessions.restore();
      chatMaintenance.start();
      const prewarmModelCatalog = () => {
        if (closing !== undefined) return;
        queueMicrotask(() => {
          if (closing === undefined) void modelCatalog.prewarm();
        });
      };
      resolve({
        url: `ws://${loopbackHost(options.host)}:${clientPort}`,
        agentUrl: agentOrigin,
        accessToken,
        prewarmModelCatalog,
        close: () => (closing ??= shutDown()),
      });
      if (options.prewarmModelCatalog) prewarmModelCatalog();
    };
    clientHttp.once("error", fail);
    agentHttp.once("error", fail);
    agentHttp.listen(0, "127.0.0.1", start);
    clientHttp.listen(options.port, options.host, start);
  });
}

function portOf(server: Server): number | undefined {
  const address = server.address();
  return address === null || typeof address === "string" ? undefined : address.port;
}

function closeListener(server: Server): Promise<void> {
  // `close` also aborts a listen still waiting for its callback; it reports
  // ERR_SERVER_NOT_RUNNING to the callback instead of throwing, which is exactly the cleanup
  // wanted after the other listener failed to bind.
  return new Promise((done) => server.close(() => done()));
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

function parseRequestUrl(raw: string | undefined, base: string): URL | null {
  try {
    return new URL(raw ?? "/", base);
  } catch {
    return null;
  }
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
