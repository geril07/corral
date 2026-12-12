import {
  agentCommand,
  type AcpAgentDefinition,
  type AgentKind,
  type LaunchProfile,
} from "@corral/protocol/config";
import type {
  AgentStatus,
  ChatLaunchThinking,
  Session,
  SessionKind,
  SessionView,
  Task,
  TerminalSize,
} from "@corral/protocol/rpc";
import type { StatusReport } from "@corral/protocol/status-report";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import type { CodexSessionWatch } from "../agents/codex-sessions.ts";
import { applyLaunchEnv, resolveLaunchEnv } from "../agents/launch-env.ts";
import type { ChatService } from "../chat/chat-service.ts";
import type { DelegationManager } from "../chat/delegation-manager.ts";
import type { OpenCodeServerAddress, OpenCodeServers } from "../chat/opencode-server.ts";
import type { OpenCodeTerminalActivity } from "../chat/opencode-terminal-activity.ts";
import type { OpenCodeTuiIdentity } from "../chat/opencode-tui-identity.ts";
import {
  MemoryPendingFirstTurnStore,
  type PendingFirstTurnStore,
} from "../chat/pending-first-turns.ts";
import { ChangeFeed } from "../changes/change-feed.ts";
import type { ConfigWatcher } from "../config/config-watcher.ts";
import type { AgentToolSessions } from "../mcp/session-tools.ts";
import type { ModelCatalogService } from "../models/model-catalog.ts";
import type { SecretReader } from "../secrets/secret-store.ts";
import { sameStatus, statusAfterExit, statusFromReport } from "../status/agent-status.ts";
import type { OpenCodeIntegration } from "../status/opencode-integration.ts";
import { TaskNotFoundError } from "../tasks/errors.ts";
import { SerialQueue } from "../tasks/serial-queue.ts";
import type { TaskStore } from "../tasks/task-store.ts";
import type { TerminalRegistry } from "../terminals/terminal-registry.ts";
import {
  AcpAgentDisabledError,
  AcpAgentUnknownError,
  LaunchArgsUnsupportedError,
  LaunchInstanceDisabledError,
  LaunchProfileChangedError,
  LaunchProfileKindMismatchError,
  LaunchProfileRevisionWithoutProfileError,
  LaunchProfileUnknownError,
  LaunchSpawnError,
  LaunchViewUnsupportedError,
  SessionNotFoundError,
  ShellPromptError,
} from "./errors.ts";
import { launchSnapshotFor } from "./launch-snapshot.ts";
import { instanceLaunchArgsProblem, type PrivateLaunchSpec } from "./private-launch.ts";
import type { SessionStore, StoredSession } from "./session-store.ts";

/** Sessions started with no client to size them yet: a restored one, or a task's primary session. */
export const UNATTACHED_SIZE: TerminalSize = { cols: 80, rows: 24 };

/**
 * What a session tells its task: a removal clears the primary reference through the database's
 * foreign key, and new work in a settled task makes it active before anything starts.
 */
export interface SessionTasks {
  primarySessionRemoved(): void;
  /**
   * Inserts a task row for a fork without publishing it: the caller adds the fork's session and
   * primary reference before `taskActivated` notifies, so no client sees a task without its chat.
   */
  taskForked(task: Task): void;
  /**
   * Makes a settled task active or wakes an active snoozed one in the same queued transition as
   * the event that asked for it. This must be the plain task-row write plus a feed notification,
   * never `TaskService.setState`: this call runs inside the session queue and must not wait on
   * another queue to write one field. A settle racing this write is last-write-wins; a start that
   * fails after this write leaves the task active.
   */
  taskActivated(taskId: string): void;
}

/** The launch choices a session start may carry; the launch snapshot is made from them. */
export interface SessionStartChoice {
  profileId?: string | undefined;
  /** Which configured `acpAgents.<id>` the launch runs; required for `kind: "acp"`. */
  acpAgentId?: string | undefined;
  expectedProfileRevision?: string | undefined;
  model?: string | undefined;
  expectedModel?: { provider: string | null; id: string } | undefined;
  thinking?: ChatLaunchThinking | undefined;
  /** What the agent starts working on; the first launch is the only one that gets it. */
  prompt?: string | undefined;
  /** Staged uploads the creating principal owns; claimed to this session before dispatch. */
  attachments?: { ownerId: string; ids: readonly string[] } | undefined;
  /** `terminal` when omitted; `chat` needs an agent with a chat driver. */
  view?: SessionView | undefined;
}

/**
 * What a session runs in: a terminal, or for a chat session the RPC child and its chat timeline;
 * the search for the Codex id while there is none yet; and the token this launch reports status
 * with.
 */
export interface Live {
  /** The terminal of a `terminal` session; null while a chat session is the live frontend. */
  terminalId: string | null;
  /** Whether the live frontend is a chat child rather than a terminal. */
  chat: boolean;
  discovery: CodexSessionWatch | undefined;
  /** The terminal leg's launch token: its OSC reports and the HTTP status report carry it. */
  statusToken: string;
  /**
   * The chat leg's launch token, kept apart from the terminal's so neither leg's reports can be
   * read as the other's.
   */
  chatStatusToken: string;
  /** Once this launch has had an HTTP report accepted, its OSC 7501 reports no longer change the status. */
  reportedOverHttp: boolean;
  openCodeActivity?: OpenCodeTerminalActivity | undefined;
  /** A terminal leg that fell back to OpenCode's own private server because the shared one could not start. */
  standaloneOpenCode: boolean;
  /**
   * The shared OpenCode server this terminal leg joined, when it did. The terminal-backed chat
   * reads the identified conversation through it; a private-server fallback has none.
   */
  openCodeServer?: OpenCodeServerAddress | undefined;
  /** This launch's identity-report token; a report from a previous terminal is refused. */
  tuiIdentityToken: string;
}

export type StatusReportOutcome = "accepted" | "unknown-session" | "forbidden";

/** What a TUI plugin reports about the route this Corral-managed terminal currently shows. */
export interface TuiIdentityReport {
  instance?: string | undefined;
  pid?: number | undefined;
  route: { type: string; sessionID?: string | undefined };
}

/** A missing heartbeat is unknown identity, not "unchanged": the plugin polls every 100 ms. */
export const TUI_IDENTITY_FRESH_MS = 2500;

export interface SessionRuntimeOptions {
  store: SessionStore;
  tasks: TaskStore;
  terminals: TerminalRegistry;
  /** The chat frontends; a `view: "chat"` session launches here instead of a PTY. */
  chat: ChatService;
  /** Where an agent of this session POSTs its status; resolved at launch, when the server is listening. */
  statusUrl: (sessionId: string) => string;
  /** Where this launch's TUI plugin reports its active route; resolved at launch. */
  tuiIdentityUrl: (sessionId: string) => string;
  openCode: OpenCodeIntegration;
  /** Installs and overlays the TUI identity plugin without touching the user's config. */
  openCodeTuiIdentity: OpenCodeTuiIdentity;
  /** The shared OpenCode server of this run; started lazily, stopped with its last client. */
  openCodeServers: OpenCodeServers;
  /** The current config, for the instance a new session names. Never read to resume one. */
  config: Pick<ConfigWatcher, "state" | "resolveInstance">;
  /** The host's secret store; a launch resolves its saved `secretRef` entries through it. */
  secrets: SecretReader;
  /** The home a native root's leading `~` names; defaults to the server user's home. */
  home?: string;
  modelCatalog?: Pick<ModelCatalogService, "catalog">;
  /** Told when a removal took a task's primary session away, so the task feed republishes it. */
  taskEvents: SessionTasks;
  /** The launch-scoped agent tool registry; absent in a build without the tool. */
  tools?: Pick<AgentToolSessions, "begin" | "revoke" | "revokeAll">;
  /** Corral-managed subagent orchestrator for cascade stop, status aggregation, and cleanup. */
  delegation?: DelegationManager;
  /** The first turns a chat launch definitely did not dispatch; defaults to memory. */
  pendingFirstTurns?: PendingFirstTurnStore;
}

/**
 * The state both legs of a session share: the stored rows, the live frontends, their statuses and
 * the config-derived launch decisions. The terminal and chat modules own their own lifecycle; they
 * come here for what "this session" means to the rest of the server.
 */
export class SessionRuntime {
  readonly store: SessionStore;
  readonly tasks: TaskStore;
  readonly terminals: TerminalRegistry;
  readonly chat: ChatService;
  readonly statusUrl: (sessionId: string) => string;
  readonly tuiIdentityUrl: (sessionId: string) => string;
  readonly openCode: OpenCodeIntegration;
  readonly openCodeTuiIdentity: OpenCodeTuiIdentity;
  /** The one `opencode serve` of this Corral run; both legs of an OpenCode session are its clients. */
  readonly openCodeServers: OpenCodeServers;
  /** The current config, for the instance a new session names; never read to resume one. */
  readonly config: Pick<ConfigWatcher, "state" | "resolveInstance">;
  /** Where a saved snapshot's `secretRef` entries resolve on every launch and restart. */
  readonly secrets: SecretReader;
  /** The home a native root's leading `~` names; production uses the user's home. */
  readonly home: string;
  readonly modelCatalog: Pick<ModelCatalogService, "catalog"> | undefined;
  readonly taskEvents: SessionTasks;
  readonly pendingFirstTurns: PendingFirstTurnStore;
  readonly live = new Map<string, Live>();
  // Kept after the process is gone: a `done` or `error` outlives it. Not persisted.
  readonly statuses = new Map<string, AgentStatus>();
  // Why the last launch failed; visible to clients that connect after a restore. Not persisted.
  readonly launchErrors = new Map<string, string>();
  readonly changes = new ChangeFeed();
  /** Identity reports by session; token-checked so a replaced terminal cannot report again. */
  readonly tuiIdentities = new Map<
    string,
    { token: string; report: TuiIdentityReport; at: number }
  >();
  /** Terminal chat watches wake when a route, terminal or launch changes, not on every status. */
  readonly tuiIdentityChanges = new ChangeFeed();
  /** Per-run salt: a binding is opaque and cannot be reconstructed from public session facts. */
  readonly terminalBindingSalt = randomBytes(32);
  // Starting, stopping and removing wait for processes; one at a time keeps a session's steps in order.
  readonly queue = new SerialQueue();
  readonly tools: Pick<AgentToolSessions, "begin" | "revoke" | "revokeAll"> | undefined;
  readonly delegation: DelegationManager | undefined;
  /** True when an imported terminal session must resume its binding, never start fresh. */
  importedSession: ((sessionId: string) => boolean) | undefined;
  /** Revalidates an imported native source before a stopped session is resumed. */
  importedSourceGuard: ((sessionId: string) => Promise<void>) | undefined;
  shuttingDown = false;

  constructor(options: SessionRuntimeOptions) {
    this.store = options.store;
    this.tasks = options.tasks;
    this.taskEvents = options.taskEvents;
    this.terminals = options.terminals;
    this.chat = options.chat;
    this.statusUrl = options.statusUrl;
    this.tuiIdentityUrl = options.tuiIdentityUrl;
    this.openCode = options.openCode;
    this.openCodeTuiIdentity = options.openCodeTuiIdentity;
    this.openCodeServers = options.openCodeServers;
    this.config = options.config;
    this.secrets = options.secrets;
    this.home = options.home ?? homedir();
    this.tools = options.tools;
    this.delegation = options.delegation;
    this.modelCatalog = options.modelCatalog;
    this.pendingFirstTurns = options.pendingFirstTurns ?? new MemoryPendingFirstTurnStore();
  }

  stored(id: string): StoredSession {
    const stored = this.store.get(id);
    if (!stored) throw new SessionNotFoundError(id);
    return stored;
  }

  task(id: string): Task {
    const task = this.tasks.get(id);
    if (!task) throw new TaskNotFoundError(id);
    return task;
  }

  /**
   * Effective session status incorporating live Corral-managed subagent activity: a child waiting
   * on a `user-request` surfaces as `blocked`, and any running child keeps the task `working`.
   */
  effectiveStatus(id: string): AgentStatus | null {
    const base = this.statuses.get(id) ?? null;
    const activity = this.delegation?.sessionActivity(id);
    if (activity === undefined) return base;
    if (activity.pendingRequestCount > 0) {
      const askedAt = Math.max(base?.updatedAt ?? 0, activity.pendingRequestAt ?? 0) || Date.now();
      if (base?.state !== "blocked") {
        return {
          state: "blocked",
          kind: "question",
          message: "Subagent awaiting input",
          updatedAt: askedAt,
        };
      }
      // An existing question may be snoozed; a newer subagent ask has to move the timestamp so
      // the wake rule can tell that it is new.
      if (askedAt > base.updatedAt) return { ...base, updatedAt: askedAt };
    }
    if (activity.runningCount > 0 && base?.state !== "working" && base?.state !== "blocked") {
      return {
        state: "working",
        updatedAt: base?.updatedAt ?? Date.now(),
      };
    }
    return base;
  }

  withTerminal(stored: StoredSession): Session {
    const live = this.live.get(stored.id);
    return {
      ...stored,
      terminalId: live?.terminalId ?? null,
      status: this.effectiveStatus(stored.id),
      launchError: this.launchErrors.get(stored.id) ?? null,
      pendingFirstTurn: this.pendingFirstTurns.get(stored.id),
    };
  }

  profile(id: string): LaunchProfile {
    const profile = this.config.state().profiles.find((candidate) => candidate.id === id);
    if (!profile) throw new LaunchProfileUnknownError(id);
    return profile;
  }

  /** The task's prompt, only for its primary session. */
  taskPrompt(stored: StoredSession): string | undefined {
    const task = this.tasks.get(stored.taskId);
    // Only an agent becomes primary, so a prompt never lands on a shell here.
    return task?.primarySessionId === stored.id ? (task.prompt ?? undefined) : undefined;
  }

  /**
   * The prompt a caller asked for, or `null`. A shell runs no agent, so it takes none: dropping
   * one silently would lose the user's words without a trace.
   */
  promptFor(kind: SessionKind, prompt: string | undefined): string | null {
    if (prompt === undefined || prompt.trim() === "") return null;
    if (kind === "shell") throw new ShellPromptError();
    return prompt;
  }

  /** Whether this build can run the agent as chat at all; task creation asks before applying a view. */
  hasChatDriver(kind: SessionKind): boolean {
    return this.chat.hasDriver(kind);
  }

  agentEnabled(kind: AgentKind): boolean {
    return this.config.state().config.agents[kind].enabled.value;
  }

  /** The configured ACP entry a launch names: a missing id and an unknown one are refusals. */
  acpAgent(id: string | null | undefined): { id: string; definition: AcpAgentDefinition } {
    if (id == null) throw new LaunchSpawnError("acp", "This launch names no ACP agent.");
    const definition = this.config.state().config.acpAgents[id];
    if (definition === undefined) throw new AcpAgentUnknownError(id);
    return { id, definition };
  }

  /** The view a start runs in; a chat view needs an agent with a chat driver in this build. */
  viewFor(kind: SessionKind, view: SessionView | undefined): SessionView {
    // A local ACP agent has no terminal leg: its model, level and prompt are ACP requests.
    if (kind === "acp") {
      if (view === "terminal") throw new LaunchViewUnsupportedError(kind, view);
      return "chat";
    }
    const resolved = view ?? "terminal";
    if (resolved === "chat" && !this.chat.hasDriver(kind))
      throw new LaunchViewUnsupportedError(kind, resolved);
    return resolved;
  }

  /** The launch choices as they are stored on the session; resolves the profile the caller named. */
  launchSnapshot(
    kind: SessionKind,
    profile: LaunchProfile | undefined,
    choice: SessionStartChoice,
  ) {
    if (choice.expectedProfileRevision !== undefined) {
      if (profile === undefined) throw new LaunchProfileRevisionWithoutProfileError();
      if (profile.revision !== choice.expectedProfileRevision)
        throw new LaunchProfileChangedError(profile.id);
    }
    const acpAgent =
      kind === "acp"
        ? (() => {
            const { id, definition } = this.acpAgent(choice.acpAgentId);
            if (!definition.enabled) throw new AcpAgentDisabledError(id);
            return { id, env: definition.env };
          })()
        : undefined;
    return launchSnapshotFor({
      kind,
      profile,
      modelOverride: choice.model,
      ...(acpAgent === undefined ? {} : { acpAgent }),
    });
  }

  /**
   * The private launch data of a NEW session: the instance's executable and argv, captured now so
   * an edit, disable or deletion cannot move a later restart. Environment entries stay in the
   * public snapshot as names and resolve fresh on every launch; nothing here is sent to a client.
   */
  newLaunchSpec(
    kind: AgentKind,
    profile: LaunchProfile | undefined,
    acpAgentId?: string | null,
  ): PrivateLaunchSpec {
    let command: string;
    let args: string[] = [];
    if (kind === "acp") {
      if (profile !== undefined) throw new LaunchProfileKindMismatchError(profile.id, kind);
      const { id, definition } = this.acpAgent(acpAgentId);
      if (!definition.enabled) throw new AcpAgentDisabledError(id);
      command = definition.command;
      args = [...definition.args];
    } else if (profile !== undefined) {
      // A disabled instance is not offered; a new launch names it only by a direct RPC call.
      // Checked before resolution: a disabled instance with an unavailable reference is still a
      // disabled instance, not a different error.
      if (profile.enabled === false) throw new LaunchInstanceDisabledError(profile.id, kind);
      const instance = this.config.resolveInstance(profile.id);
      if (instance === undefined) throw new LaunchProfileUnknownError(profile.id);
      if (instance.agent !== profile.agent)
        throw new LaunchProfileKindMismatchError(profile.id, kind);
      if (!instance.enabled) throw new LaunchInstanceDisabledError(profile.id, kind);
      command = instance.command;
      args = [...instance.args];
    } else {
      command = agentCommand(this.config.state().config, kind);
    }
    const problem = instanceLaunchArgsProblem(kind, args);
    if (problem !== undefined) throw new LaunchArgsUnsupportedError(kind, problem);
    return { instanceId: profile?.id ?? null, command, args };
  }

  /**
   * The private launch data a launch runs with. A start hands over what it just captured; a
   * restart reads it back, and must not consult the instance's current config — that is what lets
   * a disabled or deleted instance keep its session restartable. A row from before this table
   * falls back to the effective agent command, without re-enabling a disabled agent.
   */
  launchSpec(stored: StoredSession, provided?: PrivateLaunchSpec | null): PrivateLaunchSpec | null {
    if (stored.kind === "shell") return null;
    const spec =
      provided ??
      this.store.privateLaunch(stored.id) ??
      this.fallbackLaunchSpec(stored.kind, stored.acpAgentId ?? null);
    const problem = instanceLaunchArgsProblem(stored.kind, spec.args);
    if (problem !== undefined) throw new LaunchArgsUnsupportedError(stored.kind, problem);
    return spec;
  }

  fallbackLaunchSpec(kind: AgentKind, acpAgentId?: string | null): PrivateLaunchSpec {
    if (kind === "acp") {
      const { definition } = this.acpAgent(acpAgentId);
      return { instanceId: null, command: definition.command, args: [...definition.args] };
    }
    return {
      instanceId: null,
      command: agentCommand(this.config.state().config, kind),
      args: [],
    };
  }

  /**
   * The effective environment of one launch: the server's own with the snapshot's entries resolved
   * fresh against the server environment and the secret store. `CORRAL_*` variables win over all of
   * them. A missing reference fails here, before anything is spawned, even after the originating
   * profile was edited, disabled or deleted. Nothing is written to `process.env`; an instance's
   * environment lives only in the copy handed to its child.
   */
  launchEnv(stored: StoredSession): { env: Record<string, string>; sensitiveValues: string[] } {
    const resolved = resolveLaunchEnv(
      stored.launch?.env ?? [],
      process.env,
      this.secrets,
      stored.launch?.profile?.id ?? null,
      this.home,
    );
    const { env, sensitiveValues } = applyLaunchEnv(process.env, resolved);
    env["CORRAL_SESSION_ID"] = stored.id;
    env["CORRAL_TASK_ID"] = stored.taskId;
    return { env, sensitiveValues };
  }

  /** One leg's registration as a client of the shared OpenCode server of this run. */
  openCodeServer(
    leg: "chat" | "terminal",
    stored: StoredSession,
    command: string,
    env: Record<string, string>,
  ): Promise<{ url: string; password: string }> {
    return this.openCodeServers.acquire(openCodeOwner(leg, stored.id), {
      command,
      cwd: stored.launchCwd,
      env,
    });
  }

  /**
   * Makes a settled task active, or wakes an active snoozed one, in the same queued transition as
   * the work that asked for it. A settled task runs what it was already running, so nothing is
   * resumed here: the start body launches its own session, and no sibling was ever stopped.
   */
  activate(taskId: string): void {
    const task = this.tasks.get(taskId);
    if (task === undefined) return;
    if (task.state === "settled" || task.snoozedUntil !== null)
      this.taskEvents.taskActivated(taskId);
  }

  setStatus(id: string, status: AgentStatus | null): void {
    const previous = this.statuses.get(id) ?? null;
    if (sameStatus(previous, status)) return;
    if (status) this.statuses.set(id, status);
    else this.statuses.delete(id);
    const stored = this.store.get(id);
    // A blocked agent that moves on was answered, declined or gave up. That hand is spent, so the
    // snooze must not hide the task again; ordinary working and done transitions never clear it.
    if (
      stored !== undefined &&
      previous?.state === "blocked" &&
      status?.state !== "blocked" &&
      this.tasks.get(stored.taskId)?.snoozedUntil != null
    )
      this.taskEvents.taskActivated(stored.taskId);
    this.changes.notify();
  }

  setOpenCodeTerminalStatus(id: string, status: StatusReport | null): void {
    const current = this.statuses.get(id) ?? null;
    const next = status === null ? null : statusFromReport(status, Date.now());
    if (sameStatus(current, next)) this.changes.notify();
    else this.setStatus(id, next);
  }

  /** A session whose process is gone: `stopped`, unless it is a Codex session whose id was never learned. */
  settle(id: string): void {
    this.tools?.revoke(id);
    this.setStatus(id, statusAfterExit(this.statuses.get(id) ?? null));
    const stored = this.store.get(id);
    if (!stored) return;
    // Codex learns its id from a rollout; an Antigravity terminal has no id Corral can name, so a
    // restart there is a new TUI conversation and the pane must say so.
    const lost =
      (stored.kind === "codex" && stored.agentSessionId === null) ||
      (stored.kind === "antigravity" && stored.view === "terminal");
    this.store.setState(id, lost ? "unresumable" : "stopped");
  }

  /** Whether this session's terminal leg is still running (an exited one is listed but dead). */
  terminalAlive(sessionId: string): boolean {
    const live = this.live.get(sessionId);
    if (live?.terminalId === null || live?.terminalId === undefined) return false;
    return this.terminals.get(live.terminalId)?.info.exit === null;
  }

  /**
   * The session's process ended on its own: no status change from the server, only what the agent
   * reported. A chat session's frontend is gone with it; a terminal stays listed until it is closed.
   */
  exitedByItself(
    sessionId: string,
    live: Live,
    leg: { chatStatusToken: string } | { terminalId: string },
  ): Promise<void> {
    return this.queue.run(async () => {
      if (this.shuttingDown || this.live.get(sessionId) !== live) return;
      if (
        "terminalId" in leg
          ? leg.terminalId !== live.terminalId
          : leg.chatStatusToken !== live.chatStatusToken
      )
        return;
      await live.discovery?.finish();
      live.discovery = undefined;
      if ("terminalId" in leg) {
        live.openCodeActivity?.close();
        live.openCodeActivity = undefined;
        // The terminal keeps its place in the registry and this session's id: an exited terminal
        // is still listed until it is closed or the session starts again.
        await this.openCodeServers.release(openCodeOwner("terminal", sessionId));
      } else {
        live.chat = false;
        await this.openCodeServers.release(openCodeOwner("chat", sessionId));
      }
      if (!live.chat && !this.terminalAlive(sessionId)) {
        await this.delegation?.stopAllForSession(sessionId);
        if (live.terminalId === null) this.live.delete(sessionId);
        this.settle(sessionId);
      }
      this.tuiIdentityChanges.notify();
      this.changes.notify();
    });
  }

  /** Kills the session's frontend, closes its terminal and ends the search for its id. */
  async halt(id: string): Promise<void> {
    // The process is about to be gone; its credential must not outlive it, even when no live
    // record is left (a failed launch can have registered one).
    this.tools?.revoke(id);
    await this.delegation?.stopAllForSession(id);
    const live = this.live.get(id);
    if (!live) return;
    if (live.chat) {
      await this.chat.stop(id);
      // The database release happens even when the driver already did it from `onExit`: it then
      // waits for the stop in flight, so an immediate restart cannot join a dying server.
      await this.openCodeServers.release(openCodeOwner("chat", id));
    }
    if (live.terminalId !== null) {
      live.openCodeActivity?.close();
      live.openCodeServer = undefined;
      await this.terminals.close(live.terminalId);
      await this.openCodeServers.release(openCodeOwner("terminal", id));
    }
    await live.discovery?.finish();
    this.live.delete(id);
    this.tuiIdentities.delete(id);
    this.tuiIdentityChanges.notify();
  }
}

/** Names one leg of a session's launch as a client of the shared server (acquire/release idempotent). */
export function openCodeOwner(leg: "chat" | "terminal", sessionId: string): string {
  return `${leg}:${sessionId}`;
}
