import { agentCommand, type AgentKind, type LaunchProfile } from "@corral/protocol/config";
import type {
  AgentStatus,
  ChatLaunchThinking,
  CreateTerminalInput,
  Session,
  SessionKind,
  SessionView,
  Task,
  TaskAgent,
  TerminalInfo,
  TerminalSize,
} from "@corral/protocol/rpc";
import { normalizeLabel } from "@corral/protocol/label";
import { terminalToChatRefusal } from "@corral/protocol/session-view";
import type { StatusReport } from "@corral/protocol/status-report";
import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { AGENTS } from "../agents/agents.ts";
import { codexRemoteArgs } from "../agents/codex.ts";
import { codexChatSupport } from "../agents/codex-version.ts";
import { openCodeServerArgs } from "../agents/opencode.ts";
import type { ChatService } from "../chat/chat-service.ts";
import { ChatLaunchError, type ChatSubject } from "../chat/chat-errors.ts";
import type { CodexServers } from "../chat/codex-server.ts";
import type { OpenCodeServerAddress, OpenCodeServers } from "../chat/opencode-server.ts";
import { OpenCodeTerminalActivity } from "../chat/opencode-terminal-activity.ts";
import { OpenCodeTuiIdentity } from "../chat/opencode-tui-identity.ts";
import type { TerminalChatTarget } from "../chat/terminal-chat.ts";
import {
  codexHome,
  watchForCodexSession,
  type CodexSessionWatch,
} from "../agents/codex-sessions.ts";
import { isExecutable } from "../agents/executable-lookup.ts";
import { isReservedEnvName, resolveEnvRefs, ReservedEnvRefError } from "../agents/launch-env.ts";
import { ChangeFeed } from "../changes/change-feed.ts";
import type { ConfigWatcher } from "../config/config-watcher.ts";
import type { ModelCatalogService } from "../models/model-catalog.ts";
import { isInsideResolved, workspaceExists } from "../files/file-access.ts";
import { WorkspaceMissingError } from "../files/errors.ts";
import { newId } from "../storage/ids.ts";
import { TaskNotFoundError } from "../tasks/errors.ts";
import { SerialQueue } from "../tasks/serial-queue.ts";
import type { TaskStore } from "../tasks/task-store.ts";
import { sameStatus, statusAfterExit, statusFromReport } from "../status/agent-status.ts";
import type { OpenCodeIntegration } from "../status/opencode-integration.ts";
import { newStatusToken, tokensEqual } from "../status/status-token.ts";
import type { TerminalRegistry } from "../terminals/terminal-registry.ts";
import {
  AgentDisabledError,
  AgentNotFoundError,
  AlreadyRunningError,
  LaunchArgsUnsupportedError,
  LaunchInstanceDisabledError,
  LaunchProfileChangedError,
  LaunchProfileKindMismatchError,
  LaunchProfileRevisionWithoutProfileError,
  LaunchProfileUnknownError,
  LaunchSpawnError,
  LaunchViewUnsupportedError,
  SessionNotFoundError,
  SessionViewBusyError,
  ShellPromptError,
  TerminalCloseFailedError,
} from "./errors.ts";
import { launchDiagnostic, launchFailureReason, redactLaunchError } from "./launch-diagnostics.ts";
import { launchSnapshotFor } from "./launch-snapshot.ts";
import type { AgentToolSessions } from "../mcp/session-tools.ts";
import { instanceLaunchArgsProblem, type PrivateLaunchSpec } from "./private-launch.ts";
import type { SessionStore, StoredSession } from "./session-store.ts";

/** Sessions started with no client to size them yet: a restored one, or a task's primary session. */
const UNATTACHED_SIZE: TerminalSize = { cols: 80, rows: 24 };

/**
 * What a session tells its task: a removal clears the primary reference through the database's
 * foreign key, and new work in a settled task makes it active before anything starts.
 */
export interface SessionTasks {
  primarySessionRemoved(): void;
  /**
   * Makes a settled task active in the same queued transition as the start that asked for it. This
   * must be the plain task-row write plus a feed notification, never `TaskService.setState`: this
   * call runs inside the session queue and must not wait on another queue to write one field. A
   * settle racing this write is last-write-wins; a start that fails after this write leaves the
   * task active.
   */
  taskActivated(taskId: string): void;
}

/** What `start` and `startPrimary` let the caller choose; the launch snapshot is made from it. */
export interface SessionStartChoice {
  profileId?: string | undefined;
  expectedProfileRevision?: string | undefined;
  model?: string | undefined;
  expectedModel?: { provider: string | null; id: string } | undefined;
  thinking?: ChatLaunchThinking | undefined;
  /** What the agent starts working on; the first launch is the only one that gets it. */
  prompt?: string | undefined;
  /** `terminal` when omitted; `chat` needs an agent with a chat driver. */
  view?: SessionView | undefined;
}

/**
 * What a session runs in: a terminal, or for a chat session the RPC child and its chat timeline;
 * the search for the Codex id while there is none yet; and the token this launch reports status
 * with.
 */
interface Live {
  /** The terminal of a `terminal` session; null while a chat session is the live frontend. */
  terminalId: string | null;
  /** Whether the live frontend is a chat child rather than a terminal. */
  chat: boolean;
  discovery: CodexSessionWatch | undefined;
  /** The terminal leg's launch token: its OSC reports and the HTTP status report carry it. */
  statusToken: string;
  /**
   * The chat leg's launch token. It is separate on purpose: a both-live session has two frontends,
   * and opening the terminal must not rotate the identity the live chat driver reports with.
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
  /**
   * A Codex terminal leg that runs plain `codex` (its own managed daemon) because the tested
   * app-server is not available: an untested CLI version, or a server that would not start.
   * Chat refuses such a session for this run, because a second app-server would be a second
   * writer on the same thread.
   */
  standaloneCodex: boolean;
  /** Why chat is refused for a standalone Codex leg; visible as the refusal's sentence. */
  codexChatReason: string | undefined;
}

export type StatusReportOutcome = "accepted" | "unknown-session" | "forbidden";

/** What a TUI plugin reports about the route this Corral-managed terminal currently shows. */
export interface TuiIdentityReport {
  instance?: string | undefined;
  pid?: number | undefined;
  route: { type: string; sessionID?: string | undefined };
}

/** A missing heartbeat is unknown identity, not "unchanged": the plugin polls every 100 ms. */
const TUI_IDENTITY_FRESH_MS = 2500;

/**
 * A chat launch's frontend is started by the same resume decision as its terminal leg: one
 * computation in `#launch`, passed to `#launchChat` as a boolean. The rule itself is the terminal
 * leg's — `AgentAdapter.hasConversation`, because Claude writes no transcript before its first
 * prompt and an SDK `resume` of an id without one fails instead of starting the task.
 */

export class SessionService {
  readonly #store: SessionStore;
  readonly #tasks: TaskStore;
  readonly #terminals: TerminalRegistry;
  readonly #chat: ChatService;
  readonly #beforeOpenCodeTerminal: ((sessionId: string) => Promise<void>) | undefined;
  readonly #live = new Map<string, Live>();
  readonly #statusUrl: (sessionId: string) => string;
  readonly #tuiIdentityUrl: (sessionId: string) => string;
  readonly #openCode: OpenCodeIntegration;
  readonly #openCodeTuiIdentity: OpenCodeTuiIdentity;
  /** The one `opencode serve` of this Corral run; both legs of an OpenCode session are its clients. */
  readonly #openCodeServers: OpenCodeServers;
  /** One `codex app-server` per Codex session; both of that session's legs are its clients. */
  readonly #codexServers: CodexServers;
  /** The current config, for the instance a new session names; never read to resume one. */
  readonly #config: Pick<ConfigWatcher, "state" | "resolveInstance">;
  readonly #modelCatalog: Pick<ModelCatalogService, "catalog"> | undefined;
  readonly #taskEvents: SessionTasks;
  // Kept after the process is gone: a `done` or `error` outlives it. Not persisted.
  readonly #statuses = new Map<string, AgentStatus>();
  // Why the last launch failed; visible to clients that connect after a restore. Not persisted.
  readonly #launchErrors = new Map<string, string>();
  readonly #changes = new ChangeFeed();
  /** Identity reports by session; token-checked so a replaced terminal cannot report again. */
  readonly #tuiIdentities = new Map<
    string,
    { token: string; report: TuiIdentityReport; at: number }
  >();
  /** Terminal chat watches wake when a route, terminal or launch changes, not on every status. */
  readonly #tuiIdentityChanges = new ChangeFeed();
  /** Per-run salt: a binding is opaque and cannot be reconstructed from public session facts. */
  readonly #terminalBindingSalt = randomBytes(32);
  // Starting, stopping and removing wait for processes; one at a time keeps a session's steps in order.
  readonly #queue = new SerialQueue();
  readonly #tools: Pick<AgentToolSessions, "begin" | "revoke" | "revokeAll"> | undefined;
  #shuttingDown = false;

  constructor(options: {
    store: SessionStore;
    tasks: TaskStore;
    terminals: TerminalRegistry;
    /** The chat frontends; a `view: "chat"` session launches here instead of a PTY. */
    chat: ChatService;
    /** Test barrier after the terminal reservation, before the launch begins. */
    beforeOpenCodeTerminal?: (sessionId: string) => Promise<void>;
    /** Where an agent of this session POSTs its status; resolved at launch, when the server is listening. */
    statusUrl: (sessionId: string) => string;
    /** Where this launch's TUI plugin reports its active route; resolved at launch. */
    tuiIdentityUrl: (sessionId: string) => string;
    openCode: OpenCodeIntegration;
    /** Installs and overlays the TUI identity plugin without touching the user's config. */
    openCodeTuiIdentity: OpenCodeTuiIdentity;
    /** The shared OpenCode server of this run; started lazily, stopped with its last client. */
    openCodeServers: OpenCodeServers;
    /** The per-session Codex app-servers; started lazily, stopped with each session's last client. */
    codexServers: CodexServers;
    /** The current config, for the instance a new session names. Never read to resume one. */
    config: Pick<ConfigWatcher, "state" | "resolveInstance">;
    modelCatalog?: Pick<ModelCatalogService, "catalog">;
    /** Told when a removal took a task's primary session away, so the task feed republishes it. */
    taskEvents: SessionTasks;
    /** The launch-scoped agent tool registry; absent in a build without the tool. */
    tools?: Pick<AgentToolSessions, "begin" | "revoke" | "revokeAll">;
  }) {
    this.#store = options.store;
    this.#tasks = options.tasks;
    this.#taskEvents = options.taskEvents;
    this.#terminals = options.terminals;
    this.#chat = options.chat;
    this.#beforeOpenCodeTerminal = options.beforeOpenCodeTerminal;
    this.#statusUrl = options.statusUrl;
    this.#tuiIdentityUrl = options.tuiIdentityUrl;
    this.#openCode = options.openCode;
    this.#openCodeTuiIdentity = options.openCodeTuiIdentity;
    this.#openCodeServers = options.openCodeServers;
    this.#codexServers = options.codexServers;
    this.#config = options.config;
    this.#tools = options.tools;
    this.#modelCatalog = options.modelCatalog;
  }

  list(): Session[] {
    return this.#store.list().map((stored) => this.#withTerminal(stored));
  }

  watch(signal: AbortSignal | undefined): AsyncGenerator<Session[]> {
    return this.#changes.watch(() => this.list(), signal);
  }

  start(
    taskId: string,
    kind: SessionKind,
    size: TerminalSize,
    choice: SessionStartChoice = {},
  ): Promise<Session> {
    return this.#queue.run(() => this.#start(taskId, kind, size, choice, false));
  }

  /**
   * Starts the agent session a task was created with, before any client is attached. Unlike
   * `start`, a launch that fails keeps the session: it stays `stopped` with its launch error, so the
   * task keeps what the user made and can start it again. Nothing here throws for the launch
   * itself; the caller keeps the task either way.
   */
  startPrimary(taskId: string, agent: TaskAgent, prompt: string | null): Promise<Session> {
    return this.#queue.run(() =>
      this.#start(
        taskId,
        agent.kind,
        UNATTACHED_SIZE,
        {
          profileId: agent.profileId,
          expectedProfileRevision: agent.expectedProfileRevision,
          model: agent.model,
          expectedModel: agent.expectedModel,
          thinking: agent.thinking,
          prompt: prompt ?? undefined,
          view: agent.view,
        },
        true,
      ),
    );
  }

  async #start(
    taskId: string,
    kind: SessionKind,
    size: TerminalSize,
    choice: SessionStartChoice,
    keepFailedLaunch: boolean,
  ): Promise<Session> {
    const task = this.#task(taskId);
    this.#activate(taskId);
    // The requested view, until `#viewFor` resolves it. A task created with a view this build
    // cannot show keeps a stopped session with that view and the launch error (below), rather
    // than throwing past `keepFailedLaunch` and leaving its worktree with no row.
    const stored: StoredSession = {
      id: newId(),
      taskId,
      launchCwd: task.workspacePath,
      kind,
      view: choice.view ?? "terminal",
      agentSessionId: kind === "shell" ? null : AGENTS[kind].newSessionId(),
      state: "running",
      label: null,
      createdAt: Date.now(),
      launch: null,
    };
    let privateLaunch: PrivateLaunchSpec | null = null;
    let inserted = false;
    try {
      stored.view = this.#viewFor(kind, choice.view);
      // A disabled agent is not offered anywhere; a new launch of it is refused rather than run
      // behind the pickers' back. An existing session can still be stopped and resumed. Inside
      // the try, so a task created with one keeps its stopped session like any failed launch.
      if (kind !== "shell" && !this.#agentEnabled(kind)) throw new AgentDisabledError(kind);
      const profile = choice.profileId === undefined ? undefined : this.#profile(choice.profileId);
      stored.launch = this.#launchSnapshot(kind, profile, choice);
      const thinking = choice.thinking;
      // OpenCode has no model launch flag: a pre-launch model choice is carried on the
      // conversation and applied before the first prompt. pi, Claude and Codex name the model on
      // their launch flag, so the flag and the catalog choice must agree.
      const expected =
        choice.expectedModel ??
        (kind === "opencode" && thinking !== undefined ? thinking.model : undefined);
      if (expected !== undefined) {
        const model = stored.launch?.model;
        const launchMatches =
          (kind === "pi" || kind === "claude" || kind === "codex") &&
          stored.view === "chat" &&
          model != null &&
          (model === expected.id || model === `${expected.provider}/${expected.id}`) &&
          (stored.launch?.provider == null || stored.launch.provider === expected.provider) &&
          (thinking === undefined ||
            (thinking.model.id === expected.id && thinking.model.provider === expected.provider));
        const conversationMatches =
          kind === "opencode" &&
          stored.view === "chat" &&
          expected.provider !== null &&
          (thinking === undefined || thinking.level === undefined) &&
          (thinking === undefined ||
            (thinking.model.id === expected.id && thinking.model.provider === expected.provider));
        if (!launchMatches && !conversationMatches) {
          throw new LaunchSpawnError(kind, "This launch cannot confirm the selected model.");
        }
        stored.launch = {
          ...(stored.launch ?? { kind, profile: null, model: null, provider: null, env: [] }),
          expectedModel: expected,
        };
      }
      privateLaunch = kind === "shell" ? null : this.#newLaunchSpec(kind, profile);
      const prompt = this.#promptFor(kind, choice.prompt);
      if (thinking !== undefined) {
        const chosen = thinking.model;
        const model = stored.launch?.model;
        if (kind === "opencode") {
          if (
            stored.view !== "chat" ||
            thinking.level !== undefined ||
            thinking.variant === undefined ||
            stored.launch?.model != null
          )
            throw new LaunchSpawnError(
              kind,
              "This launch cannot apply the selected model and variant.",
            );
        } else if (kind === "pi" || kind === "claude" || kind === "codex") {
          if (
            stored.view !== "chat" ||
            thinking.level === undefined ||
            thinking.variant !== undefined ||
            model == null ||
            (model !== chosen.id && model !== `${chosen.provider}/${chosen.id}`) ||
            (stored.launch?.provider != null && stored.launch.provider !== chosen.provider)
          )
            throw new LaunchSpawnError(
              kind,
              "This launch cannot apply the selected model and thinking level.",
            );
        } else {
          throw new LaunchSpawnError(kind, "This agent cannot select a level before launch.");
        }
      }
      // Codex records the explicit launch preference before any refusal; the other agents wait
      // for the live driver to confirm the value.
      if (kind === "codex" && thinking?.level !== undefined && thinking.remembered !== true)
        this.#chat.rememberLevel(
          { kind, profileId: profile?.id ?? null },
          thinking.model,
          thinking.level,
        );
      if (
        (kind === "codex" || kind === "claude") &&
        thinking?.level !== undefined &&
        thinking.remembered !== true
      ) {
        // A ready catalog is the pre-spawn refusal. A failed discovery is not evidence that the
        // level is gone, so it must not block an otherwise valid configured launch; the live
        // driver revalidates before the first prompt.
        const catalog = await this.#modelCatalog?.catalog({
          scope: { kind, profileId: profile?.id ?? null },
          context: { taskId },
          refresh: true,
          ...(choice.expectedProfileRevision === undefined
            ? {}
            : { expectedProfileRevision: choice.expectedProfileRevision }),
        });
        if (catalog?.status === "ready") {
          const selected = catalog.models.find(
            (model) => model.provider === thinking.model.provider && model.id === thinking.model.id,
          );
          if (!selected?.reasoningLevels?.includes(thinking.level))
            throw new LaunchSpawnError(
              kind,
              `The selected ${kind === "codex" ? "Codex" : "Claude"} thinking level was not confirmed.`,
            );
        }
      }
      // A launch that names a model but no level is the picker's remembered row: what it showed
      // selected is what the first prompt must run. OpenCode's variant and Codex's explicitly
      // chosen effort are the remembered values; whether the live agent still offers them is
      // decided by its fresh report before dispatch, not assumed from the memory.
      const remembered =
        thinking === undefined &&
        expected !== undefined &&
        (kind === "codex" || kind === "opencode")
          ? this.#chat.rememberedChoice({ kind, profileId: profile?.id ?? null }, expected)
          : undefined;
      const selectionThinking =
        thinking === undefined
          ? remembered === undefined || (remembered.level === null && remembered.variant === null)
            ? undefined
            : {
                model: expected!,
                level: kind === "opencode" ? null : remembered.level,
                ...(kind === "opencode" && remembered.variant !== null
                  ? { variant: remembered.variant }
                  : {}),
              }
          : {
              model: thinking.model,
              level: thinking.level ?? null,
              ...(thinking.variant === undefined ? {} : { variant: thinking.variant }),
            };
      this.#store.insert(
        stored,
        privateLaunch,
        kind !== "shell" &&
          (selectionThinking !== undefined ||
            ((kind === "codex" || kind === "opencode") && expected !== undefined))
          ? () =>
              this.#chat.initializeSelection(
                stored.id,
                { kind, profileId: profile?.id ?? null },
                selectionThinking ?? { model: expected!, level: null },
                thinking !== undefined && thinking.remembered !== true,
              )
          : undefined,
      );
      inserted = true;
      await this.#launch(stored, size, "start", prompt, privateLaunch);
    } catch (error) {
      this.#chat.cancelInitialSelection(stored.id);
      // A start that finds the workspace gone keeps its session like a primary creation does:
      // the pane then names the sentence instead of the raw PTY line a missing cwd prints.
      if (!keepFailedLaunch && !(error instanceof WorkspaceMissingError)) {
        this.#tools?.revoke(stored.id);
        if (inserted) this.#store.delete(stored.id);
        throw error;
      }
      const reason = launchFailureReason(error);
      const failed: StoredSession = { ...stored, state: "stopped" };
      this.#tools?.revoke(failed.id);
      if (inserted) this.#store.setState(failed.id, "stopped");
      else this.#store.insert(failed, privateLaunch);
      this.#launchErrors.set(failed.id, reason);
      this.#changes.notify();
      console.error(
        `corral-server: could not start ${keepFailedLaunch ? "the primary session" : "a session"} of task ${taskId} (${kind}): ${reason}`,
        launchDiagnostic(error),
      );
      return this.#withTerminal(failed);
    }
    this.#changes.notify();
    return this.#withTerminal(stored);
  }

  /** The launch choices as they are stored on the session; resolves the profile the caller named. */
  #launchSnapshot(
    kind: SessionKind,
    profile: LaunchProfile | undefined,
    choice: SessionStartChoice,
  ) {
    if (choice.expectedProfileRevision !== undefined) {
      if (profile === undefined) throw new LaunchProfileRevisionWithoutProfileError();
      if (profile.revision !== choice.expectedProfileRevision)
        throw new LaunchProfileChangedError(profile.id);
    }
    return launchSnapshotFor({ kind, profile, modelOverride: choice.model });
  }

  /**
   * The private launch data of a NEW session: the instance's executable and argv and its literal
   * environment values, captured now so an edit, disable or deletion cannot move a later restart.
   * The public snapshot stays names-only; nothing here is ever sent to a client.
   */
  #newLaunchSpec(kind: AgentKind, profile: LaunchProfile | undefined): PrivateLaunchSpec {
    let command: string;
    let args: string[] = [];
    let literalEnv: PrivateLaunchSpec["literalEnv"] = [];
    if (profile !== undefined) {
      // A disabled instance is not offered; a new launch names it only by a direct RPC call.
      // Checked before resolution: a disabled instance with an unavailable reference is still a
      // disabled instance, not a different error.
      if (profile.enabled === false) throw new LaunchInstanceDisabledError(profile.id, kind);
      const instance = this.#config.resolveInstance(profile.id);
      if (instance === undefined) throw new LaunchProfileUnknownError(profile.id);
      if (instance.agent !== profile.agent)
        throw new LaunchProfileKindMismatchError(profile.id, kind);
      if (!instance.enabled) throw new LaunchInstanceDisabledError(profile.id, kind);
      command = instance.command;
      args = [...instance.args];
      literalEnv = (profile.literalEnvNames ?? []).flatMap((targetName) => {
        const value = instance.env[targetName];
        return value === undefined ? [] : [{ targetName, value }];
      });
    } else {
      command = agentCommand(this.#config.state().config, kind);
    }
    const problem = instanceLaunchArgsProblem(kind, args);
    if (problem !== undefined) throw new LaunchArgsUnsupportedError(kind, problem);
    return { instanceId: profile?.id ?? null, command, args, literalEnv };
  }

  /**
   * Starts a stopped session again. `prompt` is used only when the agent has no conversation to
   * resume and starts one instead — Claude Code that failed before writing its transcript — so the
   * caller decides whether to hand it over again; a real resume drops it. The task's primary
   * session gets its task's prompt again by itself: that is the work the task was made for, and
   * only a start that never reached the agent gets it.
   */
  restart(
    id: string,
    size: TerminalSize,
    choice: { prompt?: string | undefined } = {},
  ): Promise<Session> {
    return this.#queue.run(async () => {
      const stored = this.#stored(id);
      if (stored.state === "running") throw new AlreadyRunningError(id);
      if (stored.kind === "opencode" && stored.view === "terminal")
        this.#chat.reserveOpenCodeTerminal(id, this.#openCodeServers.address)();
      // Starting work in a settled task is new work: the task becomes active before the restart,
      // so no client keeps the session it is watching marked as shelved.
      this.#activate(stored.taskId);
      const prompt = this.#promptFor(stored.kind, choice.prompt ?? this.#taskPrompt(stored));
      // The exited terminal of a session that stopped by itself stays listed until now; a chat
      // session is stopped before anything new spawns, so one session never has two writers.
      const previous = this.#live.get(id);
      // Read before the launch: the live record is one object per session, and the launch replaces
      // its terminal id in place.
      const exitedTerminal = previous?.terminalId ?? null;
      if (previous?.chat) {
        await this.#chat.stop(id);
        await this.#openCodeServers.release(openCodeOwner("chat", id));
        await this.#codexServers.release(codexOwner("chat", id), id);
      }
      try {
        await this.#launch(stored, size, "resume", prompt);
      } catch (error) {
        const reason = launchFailureReason(error);
        this.#tools?.revoke(stored.id);
        this.#launchErrors.set(id, reason);
        this.#changes.notify();
        console.error(
          `corral-server: could not restart session ${stored.id} (${stored.kind}): ${reason}`,
          launchDiagnostic(error),
        );
        throw error;
      }
      if (exitedTerminal !== null) await this.#terminals.close(exitedTerminal);
      this.#store.setState(id, "running");
      this.#changes.notify();
      return this.#withTerminal({ ...stored, state: "running" });
    });
  }

  /**
   * Makes a settled task active in the same queued transition as the start that asked for it. A
   * settled task runs what it was already running, so nothing is resumed here: the start body
   * launches its own session, and no sibling was ever stopped.
   */
  #activate(taskId: string): void {
    if (this.#tasks.get(taskId)?.state === "settled") this.#taskEvents.taskActivated(taskId);
  }

  /**
   * Changes the session's view without recreating its row. Both-live drivers attach the other
   * frontend to the same agent server; switching to chat waits for that attach and then retires an
   * idle terminal leg, while switching back opens a fresh terminal client on the same conversation.
   * Handoff-only drivers stop the previous frontend before starting the next on the same agent
   * session id.
   *
   * During a handoff from chat, a working turn is aborted first so the transcript settles before exit.
   * The conversation is the agent's, so history survives the frontend; in-flight output and pending
   * requests do not, which is what the confirmation in the client says. A handoff whose second
   * start fails leaves the session `stopped` (and settled, so a dead session does not keep its task
   * in "working") in the target view with the launch error, so `restart` (or `setView` back) is the
   * retry; a stopped session only records the view its next start opens in. A running session
   * switches views like any other, whatever its task's shelf state: settling is metadata, so it
   * never blocks a frontend that is already live.
   *
   * Asking for the view the session already has touches nothing: two windows on one session, or a
   * second `prefix v` before the first one's answer arrives, would otherwise kill and respawn a
   * perfectly good frontend.
   */
  setView(id: string, view: SessionView, size: TerminalSize): Promise<Session> {
    return this.#queue.run(async () => {
      const stored = this.#stored(id);
      const target = this.#viewFor(stored.kind, view);
      if (stored.view === target) return this.#withTerminal(stored);
      await this.#requireViewSwitchAvailable(stored, target);
      if (stored.state === "running" && this.#bothLive(stored.kind)) {
        // This agent's two frontends are clients of one server, so a view can be added beside the
        // live one. The session keeps one tab; the stored view says which frontend the main area
        // shows. A chat attach retires an idle terminal once it has joined the same conversation;
        // the terminal view is then a fresh client, not the retired PTY.
        const chatWasLive = this.#live.get(id)?.chat ?? false;
        const terminalWasAlive = this.#terminalAlive(id);
        const attached = target === "chat" ? chatWasLive : terminalWasAlive;
        try {
          if (!attached) {
            await this.#launch(
              { ...stored, view: target },
              size,
              "resume",
              // A switch attaches to a conversation the other view already opened; the task prompt
              // belongs to the start that began it and must not be handed over again.
              null,
              undefined,
              // Chat's own readiness is what proves it joined the terminal's conversation before
              // that terminal may be retired.
              target === "chat",
            );
          }
          if (target === "chat") await this.#chat.whenReady(id);
        } catch (error) {
          if (target === "chat" && !chatWasLive) await this.#rollbackChatAttach(id);
          const failure =
            error instanceof ChatLaunchError
              ? new LaunchSpawnError(stored.kind, error.message)
              : error;
          const reason = launchFailureReason(failure);
          this.#launchErrors.set(id, reason);
          console.error(
            `corral-server: could not open the ${target} view of session ${stored.id} (${stored.kind}): ${reason}`,
            launchDiagnostic(failure),
          );
          throw failure;
        }
        if (target === "chat" && terminalWasAlive) {
          // A terminal can report new work while the other frontend is attaching.
          try {
            await this.#requireViewSwitchAvailable(stored, target);
          } catch (error) {
            if (!chatWasLive) await this.#rollbackChatAttach(id);
            throw error;
          }
        }
        if (target === "chat") {
          // The native conversation may have changed model while the terminal was shown. Read it
          // before anything can drain or send on the choice stored before the handoff. The final
          // readiness check and the retirement run inside that serialized window: a terminal that
          // starts work during the read refuses the handoff before its saved choice is dropped.
          // They stay separate callbacks so chat re-checks its frontend after the awaited check
          // and retires in the same tick, rather than closing a PTY on behalf of a dead driver.
          try {
            await this.#chat.reconcileHandoff(id, {
              beforeCommit: terminalWasAlive
                ? async () => {
                    await this.#requireViewSwitchAvailable(stored, target);
                  }
                : undefined,
              retire: terminalWasAlive
                ? async () => {
                    await this.#retireTerminal(id);
                  }
                : undefined,
            });
          } catch (error) {
            if (!chatWasLive) await this.#rollbackChatAttach(id);
            throw error;
          }
        }
        this.#store.setView(id, target);
        const activity = this.#live.get(id)?.openCodeActivity;
        if (target === "terminal" && activity !== undefined)
          this.#setOpenCodeTerminalStatus(id, activity.status);
        this.#changes.notify();
        return this.#withTerminal(this.#stored(id));
      }
      if (stored.state === "running") {
        const prompt = this.#taskPrompt(stored) ?? null;
        if (stored.view === "chat") await this.#chat.abortWorking(id);
        await this.#halt(id);
        try {
          await this.#launch({ ...stored, view: target }, size, "resume", prompt);
        } catch (error) {
          const reason = launchFailureReason(error);
          this.#store.setView(id, target);
          this.#launchErrors.set(id, reason);
          // The second frontend never started, so what the first one reported no longer holds:
          // a `working` status on a stopped session would keep its task in "Working" forever.
          this.#settle(id);
          this.#changes.notify();
          console.error(
            `corral-server: could not hand session ${stored.id} over to ${target} (${stored.kind}): ${reason}`,
            launchDiagnostic(error),
          );
          throw error;
        }
      }
      this.#store.setView(id, target);
      this.#changes.notify();
      return this.#withTerminal(this.#stored(id));
    });
  }

  async #requireViewSwitchAvailable(stored: StoredSession, target: SessionView): Promise<void> {
    if (target !== "chat" || !this.#terminalAlive(stored.id)) return;
    const activity = this.#live.get(stored.id)?.openCodeActivity;
    const observed = activity === undefined ? undefined : await activity.confirm();
    if (!this.#terminalAlive(stored.id)) return;
    const report = this.#chat.hasPendingTerminalRequests(stored.id)
      ? ({ state: "blocked" } as const)
      : observed;
    const reason = terminalToChatRefusal({
      view: stored.view,
      state: stored.state,
      status: report
        ? statusFromReport(report, Date.now())
        : (this.#statuses.get(stored.id) ?? null),
      ...(observed === null ? { terminalActivityUnconfirmed: true } : {}),
    });
    if (reason !== undefined) throw new SessionViewBusyError(reason);
    // Structured chat resumes the conversation Corral stored. The TUI can be showing another one
    // after /resume, and retiring that PTY would hand chat to a conversation the user left.
    if (stored.kind === "opencode") {
      const target = this.terminalChatTarget(stored.id);
      if (
        stored.agentSessionId === null ||
        target?.kind !== "available" ||
        target.conversationId !== stored.agentSessionId
      )
        throw new SessionViewBusyError(
          "The terminal is showing a different conversation, or its route is not confirmed. Continue in the terminal.",
        );
    }
  }

  stop(id: string): Promise<Session> {
    return this.#queue.run(async () => {
      const stored = this.#stored(id);
      // A turn that is still running is aborted before the frontend goes, so the agent records
      // the aborted turn it already wrote instead of losing it to an exit. Bounded like a
      // handoff's abort; the stop itself is what removes the frontend.
      await this.#chat.abortWorking(id);
      await this.#halt(id);
      if (stored.state === "running") this.#settle(id);
      this.#changes.notify();
      return this.#withTerminal(this.#stored(id));
    });
  }

  remove(id: string): Promise<void> {
    return this.#queue.run(async () => {
      const stored = this.#stored(id);
      // Read before the delete: the foreign key takes the reference away with the row.
      const wasPrimary = this.#tasks.get(stored.taskId)?.primarySessionId === id;
      await this.#halt(id);
      this.#store.delete(id);
      this.#statuses.delete(id);
      this.#launchErrors.delete(id);
      this.#chat.forget(id);
      this.#changes.notify();
      if (wasPrimary) this.#taskEvents.primarySessionRemoved();
    });
  }

  /**
   * Names the session for the user; a blank label takes the name away again. Only the stored
   * name changes, so the process, the agent conversation and the terminal stay as they are.
   */
  setLabel(id: string, label: string | null): Session {
    this.#stored(id);
    this.#store.setLabel(id, normalizeLabel(label));
    this.#changes.notify();
    return this.#withTerminal(this.#stored(id));
  }

  /**
   * What the chat procedures need to know about a session, or undefined for an unknown id. The
   * chat drivers stay in `chat/`; this is the session facts they are keyed by.
   */
  chatSubject(id: string): ChatSubject | undefined {
    const stored = this.#store.get(id);
    return stored === undefined
      ? undefined
      : { sessionId: stored.id, kind: stored.kind, view: stored.view, state: stored.state };
  }

  /**
   * The subject of a chat prompt. A prompt in a settled task is new work, so the task becomes
   * active before the turn runs; the session itself keeps running, because settle never stopped it.
   */
  promptSubject(id: string): ChatSubject | undefined {
    const stored = this.#store.get(id);
    if (stored === undefined) return undefined;
    this.#activate(stored.taskId);
    return {
      sessionId: stored.id,
      kind: stored.kind,
      view: stored.view,
      state: stored.state,
    };
  }

  /** An agent's HTTP status report. Only the launch that got the token can report, and only while its process runs. */
  reportStatus(id: string, token: string, report: StatusReport): StatusReportOutcome {
    if (!this.#store.get(id)) return "unknown-session";
    const live = this.#live.get(id);
    const running =
      live !== undefined &&
      live.terminalId !== null &&
      this.#terminals.get(live.terminalId)?.info.exit === null;
    if (!live || !running || !tokensEqual(live.statusToken, token)) return "forbidden";
    live.reportedOverHttp = true;
    this.#setStatus(id, statusFromReport(report, Date.now()));
    return "accepted";
  }

  /**
   * A TUI plugin's route report. The token names this launch, so a report from a terminal that was
   * replaced cannot bind the new one; the server never turns a stale heartbeat into "unchanged".
   */
  reportTuiIdentity(id: string, token: string, report: TuiIdentityReport): StatusReportOutcome {
    if (!this.#store.get(id)) return "unknown-session";
    const live = this.#live.get(id);
    const running =
      live !== undefined &&
      live.terminalId !== null &&
      this.#terminals.get(live.terminalId)?.info.exit === null;
    if (!live || !running || !tokensEqual(live.tuiIdentityToken, token)) return "forbidden";
    this.#tuiIdentities.set(id, { token, report, at: Date.now() });
    this.#tuiIdentityChanges.notify();
    // Freshness is time-based; a watcher has to wake when the last heartbeat ages out, not only
    // when another report arrives.
    setTimeout(() => this.#tuiIdentityChanges.notify(), TUI_IDENTITY_FRESH_MS + 50).unref();
    return "accepted";
  }

  /**
   * What the terminal-backed chat may read now. Identity is only `available` while the same live
   * terminal's plugin heartbeat is fresh and names a native session; everything else is a reason
   * for the view to refuse a guessed transcript or send target.
   */
  terminalChatTarget(id: string): TerminalChatTarget | undefined {
    const stored = this.#store.get(id);
    if (stored === undefined) return undefined;
    if (stored.kind !== "opencode")
      return { kind: "unavailable", message: "Only an OpenCode terminal can be shown as chat." };
    const live = this.#live.get(id);
    if (live === undefined || live.terminalId === null || !this.#terminalAlive(id))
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
    const identity = this.#tuiIdentities.get(id);
    if (identity === undefined || identity.token !== live.tuiIdentityToken)
      return {
        kind: "unavailable",
        message:
          "The terminal's conversation is not confirmed. Return to the terminal to continue.",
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
        this.#terminalBindingSalt,
        live.terminalId,
        route.sessionID,
        live.openCodeServer.url,
      ),
    };
  }

  /** The terminal chat's target now and after every route, terminal or launch change. */
  watchTerminalChatTargets(
    id: string,
    signal: AbortSignal | undefined,
  ): AsyncGenerator<TerminalChatTarget | undefined> {
    return this.#tuiIdentityChanges.watch(() => this.terminalChatTarget(id), signal);
  }

  /** Closing a session's terminal stops the session; any other terminal is just closed. False when the id is unknown. */
  async closeTerminal(terminalId: string): Promise<boolean> {
    const sessionId = this.#terminals.get(terminalId)?.info.sessionId;
    if (sessionId) {
      try {
        await this.stop(sessionId);
        return true;
      } catch (error) {
        if (!(error instanceof SessionNotFoundError)) throw error;
      }
    }
    return this.#terminals.close(terminalId);
  }

  hasRunningIn(taskIds: ReadonlySet<string>): boolean {
    return this.#store
      .list()
      .some((stored) => taskIds.has(stored.taskId) && stored.state === "running");
  }

  blockedIn(taskIds: ReadonlySet<string>): boolean {
    return this.#store
      .list()
      .some(
        (stored) =>
          taskIds.has(stored.taskId) &&
          stored.state === "running" &&
          this.#statuses.get(stored.id)?.state === "blocked",
      );
  }

  removeAllIn(taskIds: ReadonlySet<string>): Promise<void> {
    return this.#queue.run(async () => {
      const doomed = this.#store.list().filter((stored) => taskIds.has(stored.taskId));
      for (const stored of doomed) {
        // oxlint-disable-next-line no-await-in-loop -- processes are stopped one after the other
        await this.#halt(stored.id);
        this.#store.delete(stored.id);
        this.#statuses.delete(stored.id);
        this.#launchErrors.delete(stored.id);
        this.#chat.forget(stored.id);
      }
      if (doomed.length > 0) this.#changes.notify();
    });
  }

  /**
   * Closes every terminal whose cwd is `workspacePath` or inside it, loose ones included, and
   * resolves once each process is gone. Queued with starts, so a session terminal that was still
   * being opened is already listed; the task's own session terminals are gone by the time the
   * removal asks for this. A close that rejects names its terminal and stops the sweep: removal
   * must not go on while a process holds the directory it is about to delete.
   */
  closeTerminalsIn(workspacePath: string): Promise<void> {
    return this.#queue.run(async () => {
      for (const terminal of this.#terminals.list()) {
        // oxlint-disable-next-line no-await-in-loop -- the compare and the close are per terminal
        if (!(await isInsideResolved(workspacePath, terminal.cwd))) continue;
        try {
          // oxlint-disable-next-line no-await-in-loop -- processes are closed one after the other
          await this.#terminals.close(terminal.id);
        } catch (error) {
          throw new TerminalCloseFailedError(terminal, error);
        }
      }
    });
  }

  /**
   * Starts again every session that was running when the server last went down: a shell fresh,
   * an agent resumed. One that cannot start becomes `stopped`; nothing here may keep the server
   * from starting. A settled task's sessions need no special case: settle is metadata only, so
   * they start again like any other.
   */
  restore(): void {
    for (const stored of this.#store.list()) {
      if (stored.state !== "running") continue;
      // Through the queue, like every other session mutation: a restore that spawned beside a
      // queued stop or restart could leave two frontends, or resurrect a session the user stopped.
      void this.#queue.run(() => this.#relaunch(stored));
    }
  }

  /** Called before the terminals are closed: what the sessions were doing is kept for the next start. */
  async shutDown(): Promise<void> {
    await this.#queue.run(async () => undefined);
    this.#shuttingDown = true;
    this.#tools?.revokeAll();
    for (const live of this.#live.values()) live.openCodeActivity?.close();
    // Closing stdin is pi's orderly shutdown; a child that outlives the server is killed with its
    // group, so no chat frontend keeps writing a session file after this server is gone.
    await this.#chat.closeAll();
    await Promise.all(
      [...this.#live.values()].flatMap((live) => (live.discovery ? [live.discovery.finish()] : [])),
    );
    // Its clients are gone; nothing of this run may keep the server on the data directory.
    await this.#openCodeServers.closeAll();
    await this.#codexServers.closeAll();
  }

  #stored(id: string): StoredSession {
    const stored = this.#store.get(id);
    if (!stored) throw new SessionNotFoundError(id);
    return stored;
  }

  #task(id: string): Task {
    const task = this.#tasks.get(id);
    if (!task) throw new TaskNotFoundError(id);
    return task;
  }

  #withTerminal(stored: StoredSession): Session {
    const live = this.#live.get(stored.id);
    return {
      ...stored,
      terminalId: live?.terminalId ?? null,
      status: this.#statuses.get(stored.id) ?? null,
      ...(stored.view === "terminal" && live?.openCodeActivity?.status === null
        ? { terminalActivityUnconfirmed: true }
        : {}),
      launchError: this.#launchErrors.get(stored.id) ?? null,
    };
  }

  #profile(id: string): LaunchProfile {
    const profile = this.#config.state().profiles.find((candidate) => candidate.id === id);
    if (!profile) throw new LaunchProfileUnknownError(id);
    return profile;
  }

  /** The task's prompt, only for its primary session. */
  #taskPrompt(stored: StoredSession): string | undefined {
    const task = this.#tasks.get(stored.taskId);
    // Only an agent becomes primary, so a prompt never lands on a shell here.
    return task?.primarySessionId === stored.id ? (task.prompt ?? undefined) : undefined;
  }

  /**
   * The prompt a caller asked for, or `null`. A shell runs no agent, so it takes none: dropping
   * one silently would lose the user's words without a trace.
   */
  #promptFor(kind: SessionKind, prompt: string | undefined): string | null {
    if (prompt === undefined || prompt.trim() === "") return null;
    if (kind === "shell") throw new ShellPromptError();
    return prompt;
  }

  /** Whether this build can run the agent as chat at all; task creation asks before applying a view. */
  hasChatDriver(kind: SessionKind): boolean {
    return this.#chat.hasDriver(kind);
  }

  #agentEnabled(kind: AgentKind): boolean {
    return this.#config.state().config.agents[kind].enabled.value;
  }

  /** Whether this agent's chat driver declares both views live at once (C1's OpenCode). */
  #bothLive(kind: SessionKind): boolean {
    if (kind === "shell") return false;
    return this.#chat
      .capabilities()
      .some((each) => each.kind === kind && each.terminalView === "both-live");
  }

  /**
   * One leg's registration as a client of this session's Codex app-server. Both legs name the same
   * session, so the terminal and the chat driver share one process and one writer (`codex-server.ts`).
   */
  #codexServer(
    leg: "chat" | "terminal",
    stored: StoredSession,
    command: string,
    env: Record<string, string>,
  ): Promise<{ socketPath: string }> {
    return this.#codexServers.acquire(codexOwner(leg, stored.id), {
      sessionId: stored.id,
      command,
      cwd: stored.launchCwd,
      env,
      onExit: (reason) => {
        if (this.#shuttingDown) return;
        // Only a crash gets here (an expected stop is silent, `codex-server.ts`). The TUI keeps
        // "Reconnecting to server…" forever (measured), so a session
        // whose app-server is gone has no frontend worth keeping: the terminal leg is closed, and
        // its recorded exit settles the session through the same path a stop uses.
        this.#launchErrors.set(stored.id, reason);
        this.#changes.notify();
        void this.#queue.run(async () => {
          const live = this.#live.get(stored.id);
          if (live === undefined) return;
          if (live.terminalId !== null) {
            await this.#terminals.close(live.terminalId);
            // A closed terminal records no exit (`TerminalSession` skips `#recordExit` once it is
            // closed), so the session is settled here rather than through `whenExitRecorded`.
            live.terminalId = null;
          }
          await this.#codexServers.release(codexOwner("terminal", stored.id), stored.id);
          if (!live.chat) {
            await live.discovery?.finish();
            live.discovery = undefined;
            this.#live.delete(stored.id);
            this.#settle(stored.id);
          }
          this.#changes.notify();
        });
      },
    });
  }

  /** One leg's registration as a client of the shared OpenCode server of this run. */
  #openCodeServer(
    leg: "chat" | "terminal",
    stored: StoredSession,
    command: string,
    env: Record<string, string>,
  ): Promise<{ url: string; password: string }> {
    return this.#openCodeServers.acquire(openCodeOwner(leg, stored.id), {
      command,
      cwd: stored.launchCwd,
      env,
    });
  }

  /** The view a start runs in; a chat view needs an agent with a chat driver in this build. */
  #viewFor(kind: SessionKind, view: SessionView | undefined): SessionView {
    const resolved = view ?? "terminal";
    if (resolved === "chat" && !this.#chat.hasDriver(kind))
      throw new LaunchViewUnsupportedError(kind, resolved);
    return resolved;
  }

  /**
   * The effective environment of one launch: the server's own, the snapshot's resolved references
   * and the captured literal values, then the server-owned `CORRAL_*` variables, which win over
   * all of them. A missing reference fails here, before anything is spawned. Nothing is written to
   * `process.env`; an instance's environment lives only in the copy handed to its child.
   */
  #launchEnv(
    stored: StoredSession,
    spec: PrivateLaunchSpec | null,
  ): { env: Record<string, string>; sensitiveValues: string[] } {
    const env = stringEnv({ ...process.env });
    const referenced = resolveEnvRefs(
      stored.launch?.env ?? [],
      process.env,
      stored.launch?.profile?.id ?? null,
    );
    const literal: Record<string, string> = {};
    for (const entry of spec?.literalEnv ?? []) {
      // A snapshot written by an older or hand-edited build is filtered again, not trusted.
      if (isReservedEnvName(entry.targetName)) throw new ReservedEnvRefError(entry.targetName);
      literal[entry.targetName] = expandNativeRoot(entry.targetName, entry.value);
    }
    for (const [name, value] of Object.entries(referenced)) {
      referenced[name] = expandNativeRoot(name, value);
    }
    Object.assign(env, referenced, literal);
    env["CORRAL_SESSION_ID"] = stored.id;
    env["CORRAL_TASK_ID"] = stored.taskId;
    return { env, sensitiveValues: [...Object.values(referenced), ...Object.values(literal)] };
  }

  /**
   * The private launch data a launch runs with. A start hands over what it just captured; a
   * restart reads it back, and must not consult the instance's current config — that is what lets
   * a disabled or deleted instance keep its session restartable. A row from before this table
   * falls back to the effective agent command, without re-enabling a disabled agent.
   */
  #launchSpec(
    stored: StoredSession,
    provided?: PrivateLaunchSpec | null,
  ): PrivateLaunchSpec | null {
    if (stored.kind === "shell") return null;
    const spec =
      provided ?? this.#store.privateLaunch(stored.id) ?? this.#fallbackLaunchSpec(stored.kind);
    const problem = instanceLaunchArgsProblem(stored.kind, spec.args);
    if (problem !== undefined) throw new LaunchArgsUnsupportedError(stored.kind, problem);
    return spec;
  }

  #fallbackLaunchSpec(kind: AgentKind): PrivateLaunchSpec {
    return {
      instanceId: null,
      command: agentCommand(this.#config.state().config, kind),
      args: [],
      literalEnv: [],
    };
  }

  /**
   * Starts the session's frontend in the view it was created with; throws, changing nothing, when
   * it cannot. A terminal gets a PTY; a chat session uses its agent's driver and chat timeline.
   *
   * `prompt` is a candidate initial prompt, used only when the launch starts a conversation: the
   * first start, or a start under the same id that falls back here because the conversation was
   * never written (Claude Code that failed before its transcript, pi with no user message yet). A
   * resume of an existing conversation drops it, or the agent would redo the work. Nothing stores
   * the prompt text, so whether to pass it again after such a fallback is the caller's decision.
   */
  async #launch(
    stored: StoredSession,
    size: TerminalSize,
    how: "start" | "resume",
    prompt: string | null = null,
    privateLaunch?: PrivateLaunchSpec | null,
    existingConversation = false,
  ): Promise<void> {
    const release =
      stored.kind === "opencode" && stored.view === "terminal"
        ? this.#chat.reserveOpenCodeTerminal(stored.id, this.#openCodeServers.address)
        : undefined;
    try {
      if (release !== undefined) await this.#beforeOpenCodeTerminal?.(stored.id);
      await this.#launchReserved(stored, size, how, prompt, privateLaunch, existingConversation);
    } finally {
      release?.();
    }
  }

  async #launchReserved(
    stored: StoredSession,
    size: TerminalSize,
    how: "start" | "resume",
    prompt: string | null,
    privateLaunch: PrivateLaunchSpec | null | undefined,
    existingConversation: boolean,
  ): Promise<void> {
    const adapter = stored.kind === "shell" ? undefined : AGENTS[stored.kind];
    // node-pty does not throw for a missing cwd: the child prints `chdir(2) failed` and exits 1.
    // So the workspace is checked before a terminal, an agent server or a chat child is acquired.
    if (!(await workspaceExists(stored.launchCwd))) {
      throw new WorkspaceMissingError(stored.launchCwd, stored.kind);
    }
    const spec = this.#launchSpec(stored, privateLaunch);
    const statusToken = newStatusToken();
    const tuiIdentityToken = newStatusToken();
    const { env, sensitiveValues } = this.#launchEnv(stored, spec);
    // Registered before the process exists, so its first tool call finds an identity. Only the
    // agents wired to receive a scoped credential get one; a lease left on a kind with no
    // integration would be an unused secret.
    const toolAccess =
      stored.kind === "claude" || stored.kind === "codex"
        ? this.#tools?.begin(stored.id, stored.taskId, stored.launchCwd)
        : undefined;
    if (toolAccess !== undefined) Object.assign(env, toolAccess.env);
    // One resume decision for both legs: how the frontend opens the conversation, decided by the
    // agent adapter (`AgentAdapter.hasConversation`). The chat leg cannot disagree with the
    // terminal leg, and a revert to the raw `how` is caught by the service test.
    const recordedConversationId = stored.agentSessionId;
    const liveBefore = this.#live.get(stored.id);
    // The app-server is the authority while it is live: a chat leg's thread, or a terminal client
    // that has not written its first turn yet, is in that process's memory even when no rollout
    // file exists. Only a session that has to start a new server asks the disk, so a both-live
    // switch never opens a second conversation beside the live one.
    const codexServerLive =
      stored.kind === "codex" &&
      (liveBefore?.chat === true || this.#codexServers.socketOf(stored.id) !== undefined);
    const resumable =
      adapter !== undefined &&
      how === "resume" &&
      recordedConversationId !== null &&
      (codexServerLive || (adapter.hasConversation?.(recordedConversationId, env) ?? true));
    if (stored.view === "chat") {
      // A chat view is only created for an agent with a driver, and a shell never has one.
      if (stored.kind === "shell") throw new LaunchViewUnsupportedError(stored.kind, stored.view);
      await this.#launchChat(
        stored,
        stored.kind,
        spec!,
        env,
        statusToken,
        resumable,
        prompt,
        sensitiveValues,
        existingConversation,
      );
      return;
    }
    const input: CreateTerminalInput = { cwd: stored.launchCwd, size };
    const previous = liveBefore;
    let standalone = previous?.standaloneOpenCode ?? false;
    let openCodeServer: OpenCodeServerAddress | undefined;
    let standaloneCodex = false;
    let codexChatReason: string | undefined;
    // The conversation this terminal leg opens: the recorded one when it can be resumed, else none
    // (a new one, whose id Codex assigns and the launch then looks for).
    let conversationId: string | null = null;
    if (adapter) {
      // A chat frontend of this session may still hold pi's session file (a server that died, a
      // child that outlived its kill): the record is what stops it, and a terminal launch writes
      // the same file. Released or refused here, as a chat launch does — never two writers.
      try {
        await this.#chat.releaseWriterBeforeTerminal(stored.id);
      } catch (error) {
        throw new LaunchSpawnError(
          stored.kind,
          error instanceof ChatLaunchError
            ? error.message
            : redactLaunchError(error, sensitiveValues),
        );
      }
      const command = spec!.command;
      env["CORRAL_STATUS_URL"] = this.#statusUrl(stored.id);
      env["CORRAL_STATUS_TOKEN"] = statusToken;
      if (!isExecutable(command, env["PATH"])) throw new AgentNotFoundError(command);
      input.command = command;
      // Codex assigns a new id to a conversation it starts, and a thread `thread/start` created but
      // no turn wrote is not durable: a recorded id with no rollout is forgotten, and
      // the launch below starts a new conversation and looks for its rollout.
      conversationId = resumable ? stored.agentSessionId : null;
      if (!resumable && stored.kind === "codex" && stored.agentSessionId !== null) {
        this.#store.setAgentSessionId(stored.id, null);
        this.#changes.notify();
      }
      let args = [
        // The instance's own flags first, the same order native model discovery uses; every flag
        // after them belongs to Corral's adapter and cannot be taken over by the instance.
        ...spec!.args,
        ...adapter.launchArgs(stored.launch?.model ?? null, stored.launch?.provider ?? null),
        ...(resumable && recordedConversationId !== null
          ? adapter.resumeArgs(recordedConversationId)
          : adapter.startArgs(recordedConversationId)),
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
          openCodeServer = await this.#openCodeServer("terminal", stored, command, env);
        } catch (error) {
          if (error instanceof ChatLaunchError)
            throw new LaunchSpawnError(stored.kind, error.message);
        }
        if (openCodeServer === undefined) {
          standalone = true;
          const plugin = this.#openCode.launch(env);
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
        env["CORRAL_TUI_IDENTITY_URL"] = this.#tuiIdentityUrl(stored.id);
        env["CORRAL_TUI_IDENTITY_TOKEN"] = tuiIdentityToken;
        env["CORRAL_TUI_IDENTITY_INSTANCE"] = stored.id;
        const identity = this.#openCodeTuiIdentity.launch(env, stored.launchCwd);
        if (identity) Object.assign(env, identity.env);
      }
      if (stored.kind === "codex") {
        // Measured: a plain `codex` starts its own managed daemon, and
        // a thread another app-server holds is read-only there. The terminal is therefore a client
        // of this session's app-server (`--remote unix://…`), the same one chat attaches to — that
        // is what makes the two views live at once. An untested CLI keeps the plain launch, and
        // chat refuses with its reason. With a chat frontend already live, a plain terminal launch
        // would be a second writer, so the launch fails instead of falling back.
        const chatLive = this.#live.get(stored.id)?.chat === true;
        const support = await codexChatSupport(command, env);
        if (!support.supported) {
          if (chatLive) throw new LaunchSpawnError(stored.kind, support.reason);
          standaloneCodex = true;
          codexChatReason = support.reason;
        } else {
          try {
            const server = await this.#codexServer("terminal", stored, command, env);
            args = [...codexRemoteArgs(server.socketPath), ...args];
          } catch (error) {
            if (error instanceof ChatLaunchError)
              throw new LaunchSpawnError(stored.kind, error.message);
            const reason = redactLaunchError(error, sensitiveValues);
            if (chatLive)
              throw new LaunchSpawnError(
                stored.kind,
                `chat is live on this session but its Codex app-server could not be reached (${reason}); stop the session and start it again`,
              );
            standaloneCodex = true;
            codexChatReason = `this session's Codex app-server could not start (${reason}); stop it and start it again to open chat`;
          }
        }
      }
      input.args = args;
    }
    input.env = env;
    const spawnedAt = Date.now();
    let info: TerminalInfo;
    try {
      info = this.#terminals.create(
        input,
        { taskId: stored.taskId, sessionId: stored.id },
        // The token names this launch: a terminal being replaced must not write over the new one's status.
        // OSC 7501 fills in only until the launch's first accepted HTTP report (Orca's rule: the plugin wins).
        (status) => {
          const current = this.#live.get(stored.id);
          if (
            current?.terminalId === info.id &&
            current.statusToken === statusToken &&
            !current.reportedOverHttp
          )
            this.#setStatus(stored.id, status);
        },
      );
    } catch (error) {
      // The pool client was acquired before the PTY existed; a spawn that failed leaves it behind.
      await this.#openCodeServers.release(openCodeOwner("terminal", stored.id));
      await this.#codexServers.release(codexOwner("terminal", stored.id), stored.id);
      throw new LaunchSpawnError(stored.kind, redactLaunchError(error, sensitiveValues));
    }
    if (previous === undefined) this.#statuses.delete(stored.id);
    const discovery =
      stored.kind === "codex" && conversationId === null
        ? watchForCodexSession({
            home: codexHome(env),
            cwd: stored.launchCwd,
            since: spawnedAt,
            claimedIds: () => this.#store.agentSessionIds("codex"),
            onFound: (agentSessionId) => {
              // A chat frontend that started its own thread (and stored its id) wins: the rollout
              // this search finds is the terminal's, not the conversation the session now runs.
              // Checked here, not only before the search starts, because the final look can run
              // after chat reported its id.
              if (adoptDiscoveredAgentSessionId(this.#store, stored.id, agentSessionId))
                this.#changes.notify();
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
      standaloneCodex,
      codexChatReason,
    };
    live.terminalId = info.id;
    live.discovery = discovery;
    live.statusToken = statusToken;
    live.reportedOverHttp = false;
    live.standaloneOpenCode = standalone;
    live.openCodeServer = openCodeServer;
    live.tuiIdentityToken = tuiIdentityToken;
    live.standaloneCodex = standaloneCodex;
    live.codexChatReason = codexChatReason;
    this.#live.set(stored.id, live);
    this.#tuiIdentityChanges.notify();
    live.openCodeActivity?.close();
    live.openCodeActivity = undefined;
    if (openCodeServer !== undefined && recordedConversationId !== null) {
      live.openCodeActivity = new OpenCodeTerminalActivity(
        openCodeServer,
        recordedConversationId,
        (status) => {
          if (this.#live.get(stored.id) === live && this.#store.get(stored.id)?.view === "terminal")
            this.#setOpenCodeTerminalStatus(stored.id, status);
        },
      );
    }
    this.#launchErrors.delete(stored.id);
    void this.#terminals
      .get(info.id)
      ?.whenExitRecorded()
      .then(() => this.#exitedByItself(stored.id, live, { terminalId: info.id }));
  }

  /**
   * Starts one chat session's frontend through its agent's driver. The executable, launch
   * environment and `CORRAL_*` variables are the same a terminal launch gets; the chat argv
   * (`--mode rpc`, the model flags, the session id) belongs to the driver, so this service knows no
   * agent's flags and a new driver adds no branch here. The prompt travels with the launch, not as
   * an argument: a driver hands it over only when the conversation turns out to be empty.
   */
  async #launchChat(
    stored: StoredSession,
    kind: AgentKind,
    spec: PrivateLaunchSpec,
    env: Record<string, string>,
    statusToken: string,
    resume: boolean,
    prompt: string | null,
    sensitiveValues: readonly string[],
    existingConversation: boolean,
  ): Promise<void> {
    const command = spec.command;
    env["CORRAL_STATUS_URL"] = this.#statusUrl(stored.id);
    env["CORRAL_STATUS_TOKEN"] = statusToken;
    if (!isExecutable(command, env["PATH"])) throw new AgentNotFoundError(command);
    const previous = this.#live.get(stored.id);
    if (kind === "opencode" && previous?.standaloneOpenCode) {
      // That terminal writes the same conversation through a server of its own; a second server
      // here would be a second writer. Stopping the session drops the flag, and the next start
      // tries the shared server again.
      throw new ChatLaunchError(
        "this session runs on OpenCode's own private server; stop it and start it again to open chat",
      );
    }
    if (kind === "codex" && previous?.standaloneCodex) {
      // The live terminal writes the thread through an app-server of its own (or a plain managed
      // daemon); a second one here would be a second writer. Stopping the session drops the flag.
      throw new ChatLaunchError(
        previous.codexChatReason ??
          "this session runs on Codex's own server; stop it and start it again to open chat",
      );
    }
    // A terminal leg may still be looking for its rollout. A chat frontend that opens first starts
    // its own thread and stores that id, and the late discovery must not overwrite it; finishing the
    // search before chat starts is what makes that deterministic (its `onFound` is guarded too).
    // If the search did find the terminal's conversation, chat adopts it instead of starting one.
    if (kind === "codex" && previous?.discovery !== undefined) {
      const discovery = previous.discovery;
      previous.discovery = undefined;
      await discovery.finish();
    }
    const owner = openCodeOwner("chat", stored.id);
    const codexOwnerId = codexOwner("chat", stored.id);
    let server: { url: string; password: string } | undefined;
    let socket: string | undefined;
    try {
      if (kind === "opencode") server = await this.#openCodeServer("chat", stored, command, env);
      if (kind === "codex") {
        const support = await codexChatSupport(command, env);
        if (!support.supported) throw new ChatLaunchError(support.reason);
        socket = (await this.#codexServer("chat", stored, command, env)).socketPath;
      }
    } catch (error) {
      throw new LaunchSpawnError(
        stored.kind,
        error instanceof ChatLaunchError
          ? error.message
          : redactLaunchError(error, sensitiveValues),
      );
    }
    const live: Live = previous ?? {
      terminalId: null,
      chat: false,
      discovery: undefined,
      statusToken,
      chatStatusToken: statusToken,
      reportedOverHttp: false,
      standaloneOpenCode: false,
      openCodeServer: undefined,
      tuiIdentityToken: statusToken,
      standaloneCodex: false,
      codexChatReason: undefined,
    };
    live.chat = true;
    live.chatStatusToken = statusToken;
    live.reportedOverHttp = false;
    live.standaloneOpenCode = false;
    try {
      await this.#chat.launch({
        sessionId: stored.id,
        kind,
        command,
        cwd: stored.launchCwd,
        env,
        ...(spec.args.length === 0 ? {} : { instanceArgs: spec.args }),
        model: stored.launch?.model ?? null,
        provider: stored.launch?.provider ?? null,
        ...(stored.launch?.expectedModel === undefined
          ? {}
          : { expectedModel: stored.launch.expectedModel }),
        profileId: stored.launch?.profile?.id ?? null,
        agentSessionId: stored.agentSessionId,
        // The decision `#launch` already made for this launch, shared with the terminal leg.
        how: resume ? "resume" : "start",
        // A handoff attaches to the conversation the other view already opened; the driver refuses
        // rather than starting a new one, which would discard that conversation.
        ...(existingConversation ? { existingConversation: true } : {}),
        prompt,
        ...(server === undefined ? {} : { server }),
        ...(socket === undefined ? {} : { socket }),
        // A live terminal leg can answer a request the chat driver does not render (a permissions
        // profile, an elicitation); a chat-only session has nobody else, so the driver refuses it
        // visibly instead of leaving the turn waiting. Asked per request: the terminal may `/quit`
        // after this launch, and a dead one must not swallow the refusal.
        terminalLive: () => this.#terminalAlive(stored.id),
        // Codex assigns the thread id; the session row learns it from the frontend.
        onAgentSessionId: (agentSessionId) => {
          this.#store.setAgentSessionId(stored.id, agentSessionId);
          this.#changes.notify();
        },
        onStatus: (status) => {
          const current = this.#live.get(stored.id);
          if (
            current?.chat &&
            current.chatStatusToken === statusToken &&
            (current.openCodeActivity === undefined || this.#store.get(stored.id)?.view === "chat")
          )
            this.#setStatus(stored.id, status);
        },
        onExit: (reason) => {
          void this.#openCodeServers.release(owner);
          void this.#codexServers.release(codexOwnerId, stored.id);
          if (reason !== null) this.#launchErrors.set(stored.id, reason);
          void this.#exitedByItself(stored.id, live, { chatStatusToken: statusToken });
        },
      });
    } catch (error) {
      await this.#openCodeServers.release(owner);
      await this.#codexServers.release(codexOwnerId, stored.id);
      throw new LaunchSpawnError(
        stored.kind,
        error instanceof ChatLaunchError
          ? error.message
          : redactLaunchError(error, sensitiveValues),
      );
    }
    if (previous === undefined) this.#statuses.delete(stored.id);
    this.#live.set(stored.id, live);
    this.#launchErrors.delete(stored.id);
  }

  /**
   * The session's process ended on its own: no status change from the server, only what the agent
   * reported. A chat session's frontend is gone with it; a terminal stays listed until it is closed.
   */
  #exitedByItself(
    sessionId: string,
    live: Live,
    leg: { chatStatusToken: string } | { terminalId: string },
  ): Promise<void> {
    return this.#queue.run(async () => {
      if (this.#shuttingDown || this.#live.get(sessionId) !== live) return;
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
        await this.#openCodeServers.release(openCodeOwner("terminal", sessionId));
        await this.#codexServers.release(codexOwner("terminal", sessionId), sessionId);
        if (live.chat && !this.#terminalAlive(sessionId)) this.#chat.terminalExited(sessionId);
      } else {
        live.chat = false;
        await this.#openCodeServers.release(openCodeOwner("chat", sessionId));
        await this.#codexServers.release(codexOwner("chat", sessionId), sessionId);
      }
      // A both-live session keeps its other frontend; only the last leg ending settles it.
      if (!live.chat && !this.#terminalAlive(sessionId)) {
        if (live.terminalId === null) this.#live.delete(sessionId);
        this.#settle(sessionId);
      }
      this.#tuiIdentityChanges.notify();
      this.#changes.notify();
    });
  }

  /** Whether this session's terminal leg is still running (an exited one is listed but dead). */
  #terminalAlive(sessionId: string): boolean {
    const live = this.#live.get(sessionId);
    if (live?.terminalId === null || live?.terminalId === undefined) return false;
    return this.#terminals.get(live.terminalId)?.info.exit === null;
  }

  /** Starts a stopped session again, an agent resumed; one that cannot start becomes `stopped`. */
  async #relaunch(stored: StoredSession): Promise<void> {
    try {
      // Starting it again would open a new conversation, which the user did not ask for.
      if (stored.kind === "codex" && stored.agentSessionId === null) {
        this.#tools?.revoke(stored.id);
        this.#store.setState(stored.id, "unresumable");
        return;
      }
      // A restored primary session whose agent never wrote a conversation starts one, and only
      // that launch takes the prompt; a real resume drops it inside `#launch`.
      await this.#launch(stored, UNATTACHED_SIZE, "resume", this.#taskPrompt(stored) ?? null);
      this.#store.setState(stored.id, "running");
    } catch (error) {
      const reason = launchFailureReason(error);
      this.#tools?.revoke(stored.id);
      this.#launchErrors.set(stored.id, reason);
      console.error(
        `corral-server: could not restore session ${stored.id} (${stored.kind}): ${reason}`,
        launchDiagnostic(error),
      );
      this.#store.setState(stored.id, "stopped");
    }
  }

  /**
   * Releases only the chat frontend this request attached. The terminal it was meant to replace
   * stays as it was, with its PTY, activity observer and owners intact.
   */
  async #rollbackChatAttach(id: string): Promise<void> {
    await this.#chat.stop(id);
    await this.#openCodeServers.release(openCodeOwner("chat", id));
    await this.#codexServers.release(codexOwner("chat", id), id);
    const live = this.#live.get(id);
    if (live !== undefined) live.chat = false;
  }

  /**
   * Retires the terminal leg after chat has joined the same conversation: the PTY, the observer
   * that reports its activity and that leg's server ownership. The session row and the native
   * conversation stay. `terminalId` is cleared before the close, so a delayed exit report from
   * this PTY can never match — and act on — a terminal opened later.
   */
  async #retireTerminal(id: string): Promise<void> {
    const live = this.#live.get(id);
    const terminalId = live?.terminalId;
    if (live === undefined || terminalId === null || terminalId === undefined) return;
    live.terminalId = null;
    live.openCodeActivity?.close();
    live.openCodeActivity = undefined;
    live.openCodeServer = undefined;
    await this.#terminals.close(terminalId);
    await this.#openCodeServers.release(openCodeOwner("terminal", id));
    await this.#codexServers.release(codexOwner("terminal", id), id);
    this.#tuiIdentityChanges.notify();
  }

  /** Kills the session's frontend, closes its terminal and ends the search for its id. */
  async #halt(id: string): Promise<void> {
    // The process is about to be gone; its credential must not outlive it, even when no live
    // record is left (a failed launch can have registered one).
    this.#tools?.revoke(id);
    const live = this.#live.get(id);
    if (!live) return;
    if (live.chat) {
      await this.#chat.stop(id);
      // The database release happens even when the driver already did it from `onExit`: it then
      // waits for the stop in flight, so an immediate restart cannot join a dying server.
      await this.#openCodeServers.release(openCodeOwner("chat", id));
      await this.#codexServers.release(codexOwner("chat", id), id);
    }
    if (live.terminalId !== null) {
      live.openCodeActivity?.close();
      live.openCodeServer = undefined;
      await this.#terminals.close(live.terminalId);
      await this.#openCodeServers.release(openCodeOwner("terminal", id));
      await this.#codexServers.release(codexOwner("terminal", id), id);
    }
    await live.discovery?.finish();
    this.#live.delete(id);
    this.#tuiIdentities.delete(id);
    this.#tuiIdentityChanges.notify();
  }

  #setStatus(id: string, status: AgentStatus | null): void {
    if (sameStatus(this.#statuses.get(id) ?? null, status)) return;
    if (status) this.#statuses.set(id, status);
    else this.#statuses.delete(id);
    this.#changes.notify();
  }

  #setOpenCodeTerminalStatus(id: string, status: StatusReport | null): void {
    const current = this.#statuses.get(id) ?? null;
    const next = status === null ? null : statusFromReport(status, Date.now());
    if (sameStatus(current, next)) this.#changes.notify();
    else this.#setStatus(id, next);
  }

  /** A session whose process is gone: `stopped`, unless it is a Codex session whose id was never learned. */
  #settle(id: string): void {
    this.#tools?.revoke(id);
    this.#setStatus(id, statusAfterExit(this.#statuses.get(id) ?? null));
    const stored = this.#store.get(id);
    if (!stored) return;
    const lost = stored.kind === "codex" && stored.agentSessionId === null;
    this.#store.setState(id, lost ? "unresumable" : "stopped");
  }
}

/**
 * Stores a conversation id a rollout search found, unless the row already has one. A chat frontend
 * that opened its own thread stores its id first; the terminal's late discovery must not take the
 * session over. Returns whether anything was stored.
 */
export function adoptDiscoveredAgentSessionId(
  store: {
    get(sessionId: string): { agentSessionId: string | null } | undefined;
    setAgentSessionId(sessionId: string, agentSessionId: string | null): void;
  },
  sessionId: string,
  agentSessionId: string,
): boolean {
  if (store.get(sessionId)?.agentSessionId != null) return false;
  store.setAgentSessionId(sessionId, agentSessionId);
  return true;
}

/** Names one leg of a session's launch as a client of the shared server (acquire/release idempotent). */
function openCodeOwner(leg: "chat" | "terminal", sessionId: string): string {
  return `${leg}:${sessionId}`;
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

/** The same, for the per-session Codex app-server the two legs of one session share. */
function codexOwner(leg: "chat" | "terminal", sessionId: string): string {
  return `${leg}:${sessionId}`;
}

function stringEnv(env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

/** The three native roots whose leading `~` names the server home, expanded exactly as resolution does. */
const NATIVE_ROOTS: ReadonlySet<string> = new Set([
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "PI_CODING_AGENT_DIR",
]);

function expandNativeRoot(name: string, value: string): string {
  if (!NATIVE_ROOTS.has(name.toUpperCase())) return value;
  return value === "~" || value.startsWith("~/") ? homedir() + value.slice(1) : value;
}
