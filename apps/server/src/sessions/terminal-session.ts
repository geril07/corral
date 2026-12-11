import type { CreateTerminalInput, TerminalInfo, TerminalSize } from "@corral/protocol/rpc";
import type { StatusReport } from "@corral/protocol/status-report";
import { createHash } from "node:crypto";
import { AGENTS } from "../agents/agents.ts";
import { codexMcpArgs } from "../agents/codex.ts";
import { codexHome, watchForCodexSession } from "../agents/codex-sessions.ts";
import { isExecutable } from "../agents/executable-lookup.ts";
import { openCodeServerArgs } from "../agents/opencode.ts";
import { ChatLaunchError } from "../chat/chat-errors.ts";
import type { OpenCodeServerAddress } from "../chat/opencode-server.ts";
import { OpenCodeTerminalActivity } from "../chat/opencode-terminal-activity.ts";
import type { TerminalChatTarget } from "../chat/terminal-chat.ts";
import { isInsideResolved } from "../files/file-access.ts";
import { statusFromReport } from "../status/agent-status.ts";
import { tokensEqual } from "../status/status-token.ts";
import { AgentNotFoundError, LaunchSpawnError, TerminalCloseFailedError } from "./errors.ts";
import { redactLaunchError } from "./launch-diagnostics.ts";
import type { PrivateLaunchSpec } from "./private-launch.ts";
import {
  TUI_IDENTITY_FRESH_MS,
  openCodeOwner,
  type Live,
  type SessionRuntime,
  type StatusReportOutcome,
  type TuiIdentityReport,
} from "./session-runtime.ts";
import { adoptDiscoveredAgentSessionId, type StoredSession } from "./session-store.ts";

export interface TerminalLaunch {
  stored: StoredSession;
  size: TerminalSize;
  /** The shell's own launch is a plain PTY, so it has no private agent spec. */
  spec: PrivateLaunchSpec | null;
  /** The single launch's tool registration, shared with the chat leg's environment. */
  toolAccess: { readonly claudeArgs: readonly string[] } | undefined;
  env: Record<string, string>;
  statusToken: string;
  tuiIdentityToken: string;
  /** The single resume decision `launchFrontend` made, shared with the chat leg. */
  resumable: boolean;
  prompt: string | null;
  sensitiveValues: string[];
}

/**
 * Starts one session's terminal frontend: a plain shell PTY, or an agent TUI that reports its
 * status through the token this launch was given. A chat session has no terminal leg here.
 */
export async function launchTerminal(
  runtime: SessionRuntime,
  launch: TerminalLaunch,
): Promise<void> {
  const { stored, size, spec, env, resumable, prompt, sensitiveValues, toolAccess } = launch;
  const { statusToken, tuiIdentityToken } = launch;
  const adapter = stored.kind === "shell" ? undefined : AGENTS[stored.kind];
  const input: CreateTerminalInput = { cwd: stored.launchCwd, size };
  const liveBefore = runtime.live.get(stored.id);
  const previous = liveBefore;
  let standalone = previous?.standaloneOpenCode ?? false;
  let openCodeServer: OpenCodeServerAddress | undefined;
  // The conversation this terminal leg opens: the recorded one when it can be resumed, else none
  // (a new one, whose id Codex assigns and the launch then looks for).
  let conversationId: string | null = null;
  if (adapter) {
    // A chat frontend of this session may still hold pi's session file (a server that died, a
    // child that outlived its kill): the record is what stops it, and a terminal launch writes
    // the same file. Released or refused here, as a chat launch does — never two writers.
    try {
      await runtime.chat.releaseWriterBeforeTerminal(stored.id);
    } catch (error) {
      throw new LaunchSpawnError(
        stored.kind,
        error instanceof ChatLaunchError
          ? error.message
          : redactLaunchError(error, sensitiveValues),
      );
    }
    const command = spec!.command;
    env["CORRAL_STATUS_URL"] = runtime.statusUrl(stored.id);
    env["CORRAL_STATUS_TOKEN"] = statusToken;
    if (!isExecutable(command, env["PATH"])) throw new AgentNotFoundError(command);
    input.command = command;
    // Codex assigns a new id to a conversation it starts, and a conversation with no turn writes
    // no rollout: a recorded id with no rollout is forgotten, and the launch below starts a new
    // conversation and looks for its rollout.
    conversationId = resumable ? stored.agentSessionId : null;
    if (!resumable && stored.kind === "codex" && stored.agentSessionId !== null) {
      runtime.store.setAgentSessionId(stored.id, null);
      runtime.changes.notify();
    }
    let args = [
      // The instance's own flags first, the same order native model discovery uses; every flag
      // after them belongs to Corral's adapter and cannot be taken over by the instance.
      ...spec!.args,
      // Codex reads root -c overrides before its subcommand; the bearer is named by environment
      // variable, so the token itself never becomes an argv word.
      ...(stored.kind === "codex" ? codexMcpArgs(env) : []),
      ...adapter.launchArgs(stored.launch?.model ?? null, stored.launch?.provider ?? null),
      ...(resumable && stored.agentSessionId !== null
        ? adapter.resumeArgs(stored.agentSessionId)
        : adapter.startArgs(stored.agentSessionId)),
      // Claude's terminal leg takes its MCP servers as a file; the file names the token's env
      // variable, so the credential itself never becomes an argv word.
      ...(stored.kind === "claude" ? (toolAccess?.claudeArgs ?? []) : []),
      // A fallback start is a new conversation under the same id; only it may carry the prompt.
      ...(prompt !== null && !resumable ? adapter.promptArgs(prompt) : []),
    ];
    if (stored.kind === "opencode") {
      // The terminal is a client of the one server this run shares with the chat driver, so the
      // two frontends are live at once: `--server <url> --session <id>`. A server that cannot
      // start falls back to OpenCode's own private one and its status plugin; that session cannot
      // open chat (two servers would be two writers on one conversation) until it is stopped and
      // started again.
      try {
        openCodeServer = await runtime.openCodeServer("terminal", stored, command, env);
      } catch (error) {
        if (error instanceof ChatLaunchError)
          throw new LaunchSpawnError(stored.kind, error.message);
      }
      if (openCodeServer === undefined) {
        standalone = true;
        const plugin = runtime.openCode.launch(env);
        if (plugin) {
          args = [...plugin.args, ...args];
          Object.assign(env, plugin.env);
        }
      } else {
        env["OPENCODE_SERVER_PASSWORD"] = openCodeServer.password;
        args = [...openCodeServerArgs(openCodeServer.url), ...args];
      }
      // The route report is a CLI-side plugin: it must load even when the core config already
      // carries the status plugin through OPENCODE_CONFIG_CONTENT. The overlay re-emits every
      // configured CLI plugin and never writes the user's file.
      env["CORRAL_TUI_IDENTITY_URL"] = runtime.tuiIdentityUrl(stored.id);
      env["CORRAL_TUI_IDENTITY_TOKEN"] = tuiIdentityToken;
      env["CORRAL_TUI_IDENTITY_INSTANCE"] = stored.id;
      const identity = runtime.openCodeTuiIdentity.launch(env, stored.launchCwd);
      if (identity) Object.assign(env, identity.env);
    }
    input.args = args;
  }
  input.env = env;
  const spawnedAt = Date.now();
  let info: TerminalInfo;
  try {
    info = runtime.terminals.create(
      input,
      { taskId: stored.taskId, sessionId: stored.id },
      // The token names this launch: a terminal being replaced must not write over the new one's status.
      // OSC 7501 fills in only until the launch's first accepted HTTP report (Orca's rule: the plugin wins).
      (status) => {
        const current = runtime.live.get(stored.id);
        if (
          current?.terminalId === info.id &&
          current.statusToken === statusToken &&
          !current.reportedOverHttp
        )
          runtime.setStatus(stored.id, status);
      },
    );
  } catch (error) {
    // The pool client was acquired before the PTY existed; a spawn that failed leaves it behind.
    await runtime.openCodeServers.release(openCodeOwner("terminal", stored.id));
    throw new LaunchSpawnError(stored.kind, redactLaunchError(error, sensitiveValues));
  }
  if (previous === undefined) runtime.statuses.delete(stored.id);
  const discovery =
    stored.kind === "codex" && conversationId === null
      ? watchForCodexSession({
          home: codexHome(env),
          cwd: stored.launchCwd,
          since: spawnedAt,
          claimedIds: () => runtime.store.agentSessionIds("codex"),
          onFound: (agentSessionId) => {
            if (adoptDiscoveredAgentSessionId(runtime.store, stored.id, agentSessionId))
              runtime.changes.notify();
          },
        })
      : undefined;
  // One `Live` object per session, mutated by each leg: the callbacks of a chat frontend and of
  // a terminal created later both see the same record, so a leg ending cannot read a stale copy.
  const live: Live = previous ?? {
    terminalId: null,
    chat: false,
    discovery,
    statusToken,
    chatStatusToken: statusToken,
    reportedOverHttp: false,
    standaloneOpenCode: standalone,
    ...(openCodeServer === undefined ? {} : { openCodeServer }),
    tuiIdentityToken,
  };
  live.terminalId = info.id;
  live.discovery = discovery;
  live.statusToken = statusToken;
  live.reportedOverHttp = false;
  live.standaloneOpenCode = standalone;
  live.openCodeServer = openCodeServer;
  live.tuiIdentityToken = tuiIdentityToken;
  runtime.live.set(stored.id, live);
  runtime.tuiIdentityChanges.notify();
  live.openCodeActivity?.close();
  live.openCodeActivity = undefined;
  if (openCodeServer !== undefined && stored.agentSessionId !== null) {
    live.openCodeActivity = new OpenCodeTerminalActivity(
      openCodeServer,
      stored.agentSessionId,
      (status) => {
        if (
          runtime.live.get(stored.id) === live &&
          runtime.store.get(stored.id)?.view === "terminal"
        )
          runtime.setOpenCodeTerminalStatus(stored.id, status);
      },
    );
  }
  runtime.launchErrors.delete(stored.id);
  void runtime.terminals
    .get(info.id)
    ?.whenExitRecorded()
    .then(() => runtime.exitedByItself(stored.id, live, { terminalId: info.id }));
}

/**
 * An agent's HTTP status report. Only the launch that got the token can report, and only while its
 * process runs.
 */
export function reportStatus(
  runtime: SessionRuntime,
  id: string,
  token: string,
  report: StatusReport,
): StatusReportOutcome {
  if (!runtime.store.get(id)) return "unknown-session";
  const live = runtime.live.get(id);
  const running =
    live !== undefined &&
    live.terminalId !== null &&
    runtime.terminals.get(live.terminalId)?.info.exit === null;
  if (!live || !running || !tokensEqual(live.statusToken, token)) return "forbidden";
  live.reportedOverHttp = true;
  runtime.setStatus(id, statusFromReport(report, Date.now()));
  return "accepted";
}

/**
 * A TUI plugin's route report. The token names this launch, so a report from a terminal that was
 * replaced cannot bind the new one; the server never turns a stale heartbeat into "unchanged".
 */
export function reportTuiIdentity(
  runtime: SessionRuntime,
  id: string,
  token: string,
  report: TuiIdentityReport,
): StatusReportOutcome {
  if (!runtime.store.get(id)) return "unknown-session";
  const live = runtime.live.get(id);
  const running =
    live !== undefined &&
    live.terminalId !== null &&
    runtime.terminals.get(live.terminalId)?.info.exit === null;
  if (!live || !running || !tokensEqual(live.tuiIdentityToken, token)) return "forbidden";
  runtime.tuiIdentities.set(id, { token, report, at: Date.now() });
  runtime.tuiIdentityChanges.notify();
  // Freshness is time-based; a watcher has to wake when the last heartbeat ages out, not only
  // when another report arrives.
  setTimeout(() => runtime.tuiIdentityChanges.notify(), TUI_IDENTITY_FRESH_MS + 50).unref();
  return "accepted";
}

/**
 * What the terminal-backed chat may read now. Identity is only `available` while the same live
 * terminal's plugin heartbeat is fresh and names a native session; everything else is a reason
 * for the view to refuse a guessed transcript or send target.
 */
export function terminalChatTarget(
  runtime: SessionRuntime,
  id: string,
): TerminalChatTarget | undefined {
  const stored = runtime.store.get(id);
  if (stored === undefined) return undefined;
  if (stored.kind !== "opencode")
    return { kind: "unavailable", message: "Only an OpenCode terminal can be shown as chat." };
  const live = runtime.live.get(id);
  if (live === undefined || live.terminalId === null || !runtime.terminalAlive(id))
    return {
      kind: "unavailable",
      message: "This session's terminal is not running. Return to the terminal to continue.",
    };
  if (live.standaloneOpenCode)
    return {
      kind: "unavailable",
      message:
        "This terminal runs on OpenCode's own private server; its conversation cannot be read from chat.",
    };
  if (live.openCodeServer === undefined)
    return {
      kind: "unavailable",
      message: "This terminal is not attached to the server that owns its conversation.",
    };
  const identity = runtime.tuiIdentities.get(id);
  if (identity === undefined || identity.token !== live.tuiIdentityToken)
    return {
      kind: "unavailable",
      message: "The terminal's conversation is not confirmed. Return to the terminal to continue.",
    };
  if (Date.now() - identity.at > TUI_IDENTITY_FRESH_MS)
    return {
      kind: "unavailable",
      message:
        "The terminal's conversation is no longer confirmed. Return to the terminal to continue.",
    };
  const route = identity.report.route;
  if (route.type !== "session" || route.sessionID === undefined)
    return {
      kind: "unavailable",
      message: "The terminal is not showing a conversation. Return to the terminal to continue.",
    };
  return {
    kind: "available",
    terminalId: live.terminalId,
    conversationId: route.sessionID,
    server: live.openCodeServer,
    binding: terminalBinding(
      runtime.terminalBindingSalt,
      live.terminalId,
      route.sessionID,
      live.openCodeServer.url,
    ),
  };
}

/** The terminal chat's target now and after every route, terminal or launch change. */
export function watchTerminalChatTargets(
  runtime: SessionRuntime,
  id: string,
  signal: AbortSignal | undefined,
): AsyncGenerator<TerminalChatTarget | undefined> {
  return runtime.tuiIdentityChanges.watch(() => terminalChatTarget(runtime, id), signal);
}

/**
 * Closes every terminal whose cwd is `workspacePath` or inside it, loose ones included, and
 * resolves once each process is gone. Queued with starts, so a session terminal that was still
 * being opened is already listed; the task's own session terminals are gone by the time the
 * removal asks for this. A close that rejects names its terminal and stops the sweep: removal
 * must not go on while a process holds the directory it is about to delete.
 */
export function closeTerminalsIn(runtime: SessionRuntime, workspacePath: string): Promise<void> {
  return runtime.queue.run(async () => {
    for (const terminal of runtime.terminals.list()) {
      // oxlint-disable-next-line no-await-in-loop -- the compare and the close are per terminal
      if (!(await isInsideResolved(workspacePath, terminal.cwd))) continue;
      try {
        // oxlint-disable-next-line no-await-in-loop -- processes are closed one after the other
        await runtime.terminals.close(terminal.id);
      } catch (error) {
        throw new TerminalCloseFailedError(terminal, error);
      }
    }
  });
}

/** Stable for one target during this server run; a different terminal, conversation or server differs. */
function terminalBinding(
  salt: Buffer,
  terminalId: string,
  conversationId: string,
  serverUrl: string,
): string {
  return createHash("sha256")
    .update(salt)
    .update("\0")
    .update(terminalId)
    .update("\0")
    .update(conversationId)
    .update("\0")
    .update(serverUrl)
    .digest("base64url");
}
