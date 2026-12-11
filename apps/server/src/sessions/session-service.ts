import type {
  ChatModelRef,
  ChatProviderSwitch,
  ChatQueuedMessage,
  ChatSwitchTarget,
} from "@corral/protocol/chat";
import { agentCommand, type AgentKind, type LaunchProfile } from "@corral/protocol/config";
import type {
  AgentStatus,
  ChatLaunchThinking,
  ChatReloadOutput,
  CreateTerminalInput,
  LaunchSnapshot,
  Session,
  SessionKind,
  SessionView,
  Task,
  TaskAgent,
  TerminalInfo,
  TerminalSize,
} from "@corral/protocol/rpc";
import { normalizeLabel } from "@corral/protocol/label";
import type { StatusReport } from "@corral/protocol/status-report";
import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { AGENTS } from "../agents/agents.ts";
import { supportsModel } from "../agents/launch-capabilities.ts";
import { codexMcpArgs } from "../agents/codex.ts";
import { openCodeServerArgs } from "../agents/opencode.ts";
import { buildChatHandoff, composeHandoffPrompt } from "../chat/chat-handoff.ts";
import type { ChatRunHandoffMeta } from "../chat/chat-runs.ts";
import type { ChatService } from "../chat/chat-service.ts";
import {
  ChatLaunchError,
  ChatTurnActiveError,
  ChatUnavailableError,
  type ChatSubject,
} from "../chat/chat-errors.ts";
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
import { applyLaunchEnv, resolveLaunchEnv } from "../agents/launch-env.ts";
import { ChangeFeed } from "../changes/change-feed.ts";
import type { ConfigWatcher } from "../config/config-watcher.ts";
import type { ModelCatalogService } from "../models/model-catalog.ts";
import { isInsideResolved, workspaceExists } from "../files/file-access.ts";
import { WorkspaceMissingError } from "../files/errors.ts";
import { newId } from "../storage/ids.ts";
import type { SecretReader } from "../secrets/secret-store.ts";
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
  ShellPromptError,
  TaskAgentExistsError,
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

interface PreflightSwitchResult {
  readonly target: ChatSwitchTarget;
  readonly profile: LaunchProfile | undefined;
  readonly launch: LaunchSnapshot | null;
  readonly privateLaunch: PrivateLaunchSpec;
  readonly toModel: ChatModelRef | null;
}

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
  readonly #live = new Map<string, Live>();
  readonly #statusUrl: (sessionId: string) => string;
  readonly #tuiIdentityUrl: (sessionId: string) => string;
  readonly #openCode: OpenCodeIntegration;
  readonly #openCodeTuiIdentity: OpenCodeTuiIdentity;
  /** The one `opencode serve` of this Corral run; both legs of an OpenCode session are its clients. */
  readonly #openCodeServers: OpenCodeServers;
  /** The current config, for the instance a new session names; never read to resume one. */
  readonly #config: Pick<ConfigWatcher, "state" | "resolveInstance">;
  /** Where a saved snapshot's `secretRef` entries resolve on every launch and restart. */
  readonly #secrets: SecretReader;
  /** The home a native root's leading `~` names; production uses the user's home. */
  readonly #home: string;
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
  }) {
    this.#store = options.store;
    this.#tasks = options.tasks;
    this.#taskEvents = options.taskEvents;
    this.#terminals = options.terminals;
    this.#chat = options.chat;
    this.#statusUrl = options.statusUrl;
    this.#tuiIdentityUrl = options.tuiIdentityUrl;
    this.#openCode = options.openCode;
    this.#openCodeTuiIdentity = options.openCodeTuiIdentity;
    this.#openCodeServers = options.openCodeServers;
    this.#config = options.config;
    this.#secrets = options.secrets;
    this.#home = options.home ?? homedir();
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
    if (kind !== "shell") {
      const existingAgent = this.#store.agentSessionForTask(taskId);
      if (existingAgent !== undefined) {
        throw new TaskAgentExistsError(taskId, existingAgent.id);
      }
    }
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
      // conversation and applied before the first prompt. pi and Claude name the model on their
      // launch flag, so the flag and the catalog choice must agree.
      const expected =
        choice.expectedModel ??
        (kind === "opencode" && thinking !== undefined ? thinking.model : undefined);
      if (expected !== undefined) {
        const model = stored.launch?.model;
        const launchMatches =
          (kind === "pi" || kind === "claude") &&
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
        } else if (kind === "pi" || kind === "claude") {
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
      if (kind === "claude" && thinking?.level !== undefined && thinking.remembered !== true) {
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
            throw new LaunchSpawnError(kind, "The selected thinking level was not confirmed.");
        }
      }
      // A launch that names a model but no level is the picker's remembered row: what it showed
      // selected is what the first prompt must run. OpenCode's variant is the remembered value;
      // whether the live agent still offers it is decided by its fresh report before dispatch,
      // not assumed from the memory.
      const remembered =
        thinking === undefined && expected !== undefined && kind === "opencode"
          ? this.#chat.rememberedChoice({ kind, profileId: profile?.id ?? null }, expected)
          : undefined;
      const selectionThinking =
        thinking === undefined
          ? remembered === undefined || (remembered.level === null && remembered.variant === null)
            ? undefined
            : {
                model: expected!,
                level: null,
                ...(remembered.variant !== null ? { variant: remembered.variant } : {}),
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
          (selectionThinking !== undefined || (kind === "opencode" && expected !== undefined))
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
   * The private launch data of a NEW session: the instance's executable and argv, captured now so
   * an edit, disable or deletion cannot move a later restart. Environment entries stay in the
   * public snapshot as names and resolve fresh on every launch; nothing here is sent to a client.
   */
  #newLaunchSpec(kind: AgentKind, profile: LaunchProfile | undefined): PrivateLaunchSpec {
    let command: string;
    let args: string[] = [];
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
    } else {
      command = agentCommand(this.#config.state().config, kind);
    }
    const problem = instanceLaunchArgsProblem(kind, args);
    if (problem !== undefined) throw new LaunchArgsUnsupportedError(kind, problem);
    return { instanceId: profile?.id ?? null, command, args };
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

  stop(id: string): Promise<Session> {
    return this.#queue.run(async () => {
      const stored = this.#stored(id);
      // A turn that is still running is aborted before the frontend goes, so the agent records
      // the aborted turn it already wrote instead of losing it to an exit. Bounded, so a child
      // that ignores the abort cannot park the queue; the stop itself removes the frontend.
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
      // Forget before deleting the session row so `chat_attachments` paths are read before CASCADE.
      this.#chat.forget(id);
      this.#store.delete(id);
      this.#statuses.delete(id);
      this.#launchErrors.delete(id);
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

  /**
   * Ensures a chat session has a live frontend ready to accept `chat.send`: if the session is
   * `stopped` or `unresumable` (exited), transparently resumes it and waits for preparation before
   * returning the running subject.
   */
  resumeChatForSend(id: string): Promise<ChatSubject | undefined> {
    return this.#queue.run(async () => {
      const stored = this.#store.get(id);
      if (stored === undefined) return undefined;
      this.#activate(stored.taskId);
      if (stored.view !== "chat" || stored.kind === "shell") {
        return {
          sessionId: stored.id,
          kind: stored.kind,
          view: stored.view,
          state: stored.state,
        };
      }
      if (stored.state !== "running" || !this.#chat.hasLiveFrontend(id)) {
        const previous = this.#live.get(id);
        const exitedTerminal = previous?.terminalId ?? null;
        if (previous?.chat) {
          await this.#chat.stop(id);
          await this.#openCodeServers.release(openCodeOwner("chat", id));
        }
        try {
          await this.#launch(stored, { cols: 80, rows: 24 }, "resume", null);
        } catch (error) {
          const reason = launchFailureReason(error);
          this.#tools?.revoke(stored.id);
          this.#launchErrors.set(id, reason);
          this.#changes.notify();
          throw new ChatUnavailableError(reason, "exited");
        }
        if (exitedTerminal !== null) await this.#terminals.close(exitedTerminal);
        this.#store.setState(id, "running");
        this.#changes.notify();
        try {
          await this.#chat.waitReady(id);
        } catch (error) {
          throw new ChatUnavailableError(
            error instanceof Error ? error.message : String(error),
            "exited",
          );
        }
        return {
          sessionId: stored.id,
          kind: stored.kind,
          view: stored.view,
          state: "running",
        };
      }
      return {
        sessionId: stored.id,
        kind: stored.kind,
        view: stored.view,
        state: stored.state,
      };
    });
  }

  /**
   * `chat.reload`: stops and reopens a structured chat session's live frontend, which refreshes
   * skills, MCPs, login and the model catalog, then lets the new driver reconcile trailing native
   * turns. A working turn is refused before anything is stopped, so reload never aborts it.
   */
  reloadChat(id: string): Promise<ChatReloadOutput> {
    return this.#queue.run(async () => {
      const stored = this.#store.get(id);
      if (stored === undefined) throw new SessionNotFoundError(id);
      if (stored.view !== "chat" || stored.kind === "shell")
        throw new ChatUnavailableError("this session does not run as chat", "no-driver");
      if (!this.#chat.hasDriver(stored.kind))
        throw new ChatUnavailableError(`the ${stored.kind} agent has no chat driver`, "no-driver");
      if (this.#chat.liveTurn(id) === "working") throw new ChatTurnActiveError();
      // A stopped or exited session has no frontend; both still reopen through a resume launch.
      await this.#chat.stop(id);
      await this.#openCodeServers.release(openCodeOwner("chat", id));
      try {
        await this.#launch(stored, { cols: 80, rows: 24 }, "resume", null);
      } catch (error) {
        const reason = launchFailureReason(error);
        this.#tools?.revoke(stored.id);
        this.#launchErrors.set(id, reason);
        this.#changes.notify();
        throw new ChatUnavailableError(reason, "exited");
      }
      this.#store.setState(id, "running");
      this.#changes.notify();
      try {
        await this.#chat.waitReady(id);
      } catch (error) {
        throw new ChatUnavailableError(
          error instanceof Error ? error.message : String(error),
          "exited",
        );
      }
      return this.#chat.reload(this.chatSubject(id)!);
    });
  }

  /** Updates the persisted session snapshot when `chat.setModel` changes the model in place. */
  recordChatModelChange(sessionId: string, model: ChatModelRef): void {
    const stored = this.#store.get(sessionId);
    if (stored === undefined || stored.kind === "shell") return;
    this.#store.updateLaunchModel(sessionId, model.id, model.provider);
    this.#changes.notify();
  }

  /**
   * Switches a structured chat session to another provider/profile on the next message.
   * Preflights the target before touching the active driver; queues behind a working turn.
   */
  switchChatProvider(sessionId: string, target: ChatSwitchTarget, text: string): Promise<string> {
    return this.#queue.run(async () => {
      const stored = this.#store.get(sessionId);
      if (stored === undefined) throw new SessionNotFoundError(sessionId);
      if (stored.view !== "chat" || stored.kind === "shell") {
        throw new ChatUnavailableError("this session does not run as chat", "no-driver");
      }
      this.#activate(stored.taskId);
      const preflight = await this.#preflightSwitchTarget(stored, target);
      if (this.#chat.liveTurn(sessionId) === "working") {
        return this.#chat.enqueueSwitch(this.chatSubject(sessionId)!, text, target);
      }
      return this.#performProviderCutover(stored, preflight, text);
    });
  }

  /** Executes a queued provider-switch boundary once the previous turn has settled. */
  executeQueuedProviderSwitch(sessionId: string, entry: ChatQueuedMessage): Promise<void> {
    return this.#queue.run(async () => {
      const stored = this.#store.get(sessionId);
      if (stored === undefined || stored.view !== "chat" || stored.kind === "shell") return;
      if (entry.switchTarget === undefined) return;
      let preflight: PreflightSwitchResult;
      try {
        preflight = await this.#preflightSwitchTarget(stored, entry.switchTarget);
      } catch (error) {
        const reason = launchFailureReason(error);
        this.#chat.putTimelineItem(sessionId, {
          kind: "error",
          id: `switch-preflight:${newId()}`,
          text: `Could not switch to ${entry.switchTarget.kind}: ${reason}`,
        });
        return;
      }
      try {
        await this.#performProviderCutover(stored, preflight, entry.text);
      } catch {
        // Post-cutover failure is already recorded on the `provider-switch` item and failed run.
      }
    });
  }

  /** Retries the most recent failed provider-switch cutover without duplicating the handoff block. */
  retryChatProviderSwitch(sessionId: string): Promise<string> {
    return this.#queue.run(async () => {
      const stored = this.#store.get(sessionId);
      if (stored === undefined) throw new SessionNotFoundError(sessionId);
      if (stored.view !== "chat" || stored.kind === "shell") {
        throw new ChatUnavailableError("this session does not run as chat", "no-driver");
      }
      const latestRun = this.#chat.runs.latest(sessionId);
      const pendingText = latestRun?.handoffMeta?.pendingText;
      const switchItemId = latestRun?.handoffMeta?.switchItemId;
      if (
        latestRun === undefined ||
        latestRun.status !== "failed" ||
        pendingText === undefined ||
        switchItemId === undefined
      ) {
        throw new ChatUnavailableError(
          "there is no failed provider switch to retry",
          "not-started",
        );
      }
      this.#activate(stored.taskId);
      const existingItems = this.#chat.allActiveItems(sessionId);
      const existingSwitch = existingItems.find(
        (entry): entry is { seq: number; item: ChatProviderSwitch } =>
          entry.item.id === switchItemId && entry.item.kind === "provider-switch",
      )?.item;
      const priorItems = existingItems
        .filter((entry) => entry.item.id !== switchItemId)
        .map((entry) => entry.item);
      const task = this.#tasks.get(stored.taskId);
      const fromKind = existingSwitch?.fromKind ?? latestRun.kind;
      const handoff = buildChatHandoff({
        items: priorItems,
        fromKind,
        toKind: latestRun.kind,
        taskPrompt: task?.prompt ?? null,
        workspacePath: stored.launchCwd,
        budgetChars: latestRun.handoffMeta?.budgetChars,
      });

      const nextAgentSessionId = AGENTS[latestRun.kind].newSessionId();
      this.#chat.runs.updateAgentSessionId(latestRun.id, nextAgentSessionId);
      this.#store.setAgentSessionId(sessionId, nextAgentSessionId);
      const clearedMeta: ChatRunHandoffMeta = {
        ...handoff.stats,
        switchItemId,
      };
      this.#chat.runs.markActive(latestRun.id, clearedMeta);
      const updatedStored: StoredSession = { ...stored, agentSessionId: nextAgentSessionId };
      if (existingSwitch !== undefined) {
        this.#chat.putTimelineItem(
          sessionId,
          {
            ...existingSwitch,
            handoff: {
              includedItems: handoff.stats.includedItems,
              omittedItems: handoff.stats.omittedItems,
              truncated: handoff.stats.truncated,
              charCount: handoff.stats.charCount,
            },
            status: "switched",
            error: undefined,
          },
          { runId: latestRun.id },
        );
      }
      return this.#startRunAndDispatchHandoff({
        stored: updatedStored,
        runId: latestRun.id,
        privateLaunch: latestRun.launchSpec,
        handoffText: handoff.text,
        handoffStats: handoff.stats,
        switchItem: existingSwitch ?? {
          kind: "provider-switch",
          id: switchItemId,
          fromKind,
          fromModel: null,
          toKind: latestRun.kind,
          toModel:
            latestRun.model === null ? null : { provider: latestRun.provider, id: latestRun.model },
          handoff: {
            includedItems: handoff.stats.includedItems,
            omittedItems: handoff.stats.omittedItems,
            truncated: handoff.stats.truncated,
            charCount: handoff.stats.charCount,
          },
          status: "switched",
        },
        userText: pendingText,
      });
    });
  }

  async #preflightSwitchTarget(
    stored: StoredSession,
    target: ChatSwitchTarget,
  ): Promise<PreflightSwitchResult> {
    if (!this.#chat.hasDriver(target.kind)) {
      throw new LaunchViewUnsupportedError(target.kind, "chat");
    }
    if (!this.#agentEnabled(target.kind)) {
      throw new AgentDisabledError(target.kind);
    }
    const profile =
      target.profileId === undefined || target.profileId === null
        ? undefined
        : this.#profile(target.profileId);
    const privateLaunch = this.#newLaunchSpec(target.kind, profile);
    const hasLaunchModelFlag = supportsModel(target.kind);
    const modelOverride = target.model != null && hasLaunchModelFlag ? target.model.id : undefined;
    let launch = launchSnapshotFor({
      kind: target.kind,
      profile,
      modelOverride,
    });
    if (target.model != null) {
      const base: LaunchSnapshot = launch ?? {
        kind: target.kind,
        profile: null,
        model: null,
        provider: null,
        env: [],
      };
      launch = {
        ...base,
        model: hasLaunchModelFlag ? target.model.id : base.model,
        provider: target.model.provider ?? base.provider,
        expectedModel: target.model,
      };
    }
    if (!(await workspaceExists(stored.launchCwd))) {
      throw new WorkspaceMissingError(stored.launchCwd, target.kind);
    }
    const candidateStored: StoredSession = { ...stored, kind: target.kind, launch };
    const { env } = this.#launchEnv(candidateStored);
    if (!isExecutable(privateLaunch.command, env["PATH"])) {
      throw new AgentNotFoundError(privateLaunch.command);
    }
    const toModel: ChatModelRef | null =
      target.model ??
      (launch?.model != null ? { provider: launch.provider, id: launch.model } : null);
    return { target, profile, launch, privateLaunch, toModel };
  }

  async #performProviderCutover(
    stored: StoredSession,
    preflight: {
      target: ChatSwitchTarget;
      profile: LaunchProfile | undefined;
      launch: LaunchSnapshot | null;
      privateLaunch: PrivateLaunchSpec;
      toModel: ChatModelRef | null;
    },
    userText: string,
  ): Promise<string> {
    const sessionId = stored.id;
    if (stored.kind === "shell") {
      throw new ChatUnavailableError("a shell session cannot switch providers", "no-driver");
    }
    const fromKind = stored.kind;
    const oldSpec = this.#launchSpec(stored) ?? this.#fallbackLaunchSpec(fromKind);
    const oldRun = this.#chat.runs.ensureInitialRun({
      sessionId,
      kind: fromKind,
      profileId: stored.launch?.profile?.id ?? null,
      model: stored.launch?.model ?? null,
      provider: stored.launch?.provider ?? null,
      agentSessionId: stored.agentSessionId,
      launchSpec: oldSpec,
    });
    const fromModel: ChatModelRef | null =
      this.#chat.liveModel(sessionId) ??
      (oldRun.model !== null ? { provider: oldRun.provider, id: oldRun.model } : null) ??
      (stored.launch?.model != null
        ? { provider: stored.launch.provider, id: stored.launch.model }
        : null);

    const priorItems = this.#chat.allActiveItems(sessionId).map((entry) => entry.item);
    const task = this.#tasks.get(stored.taskId);
    const handoff = buildChatHandoff({
      items: priorItems,
      fromKind,
      toKind: preflight.target.kind,
      taskPrompt: task?.prompt ?? null,
      workspacePath: stored.launchCwd,
    });

    // Stop old live driver while preserving any queued messages that came AFTER this switch boundary.
    await this.#chat.stop(sessionId, { preserveQueue: true });
    await this.#openCodeServers.release(openCodeOwner("chat", sessionId));
    this.#chat.runs.markEnded(oldRun.id);

    const newAgentSessionId = AGENTS[preflight.target.kind].newSessionId();
    const switchItemId = `switch:${newId()}`;
    const newRun = this.#chat.runs.create({
      sessionId,
      kind: preflight.target.kind,
      profileId: preflight.profile?.id ?? null,
      model: preflight.toModel?.id ?? null,
      provider: preflight.toModel?.provider ?? null,
      agentSessionId: newAgentSessionId,
      launchSpec: preflight.privateLaunch,
      status: "active",
      handoffMeta: {
        ...handoff.stats,
        switchItemId,
      },
    });

    this.#store.updateProviderSwitch(sessionId, {
      kind: preflight.target.kind,
      agentSessionId: newAgentSessionId,
      launch: preflight.launch,
      privateLaunch: preflight.privateLaunch,
    });

    // Clear stale selection from the previous provider and initialize target selection if requested.
    this.#chat.clearSelection(sessionId);
    if (preflight.target.model != null) {
      const hasExplicitThinking =
        preflight.target.level != null || preflight.target.variant != null;
      if (hasExplicitThinking || !supportsModel(preflight.target.kind)) {
        this.#chat.initializeSelection(
          sessionId,
          { kind: preflight.target.kind, profileId: preflight.profile?.id ?? null },
          {
            model: preflight.target.model,
            level: preflight.target.level ?? null,
            ...(preflight.target.variant == null ? {} : { variant: preflight.target.variant }),
          },
          hasExplicitThinking,
        );
      }
    }

    const switchItem: ChatProviderSwitch = {
      kind: "provider-switch",
      id: switchItemId,
      fromKind,
      fromModel,
      toKind: preflight.target.kind,
      toModel: preflight.toModel,
      handoff: {
        includedItems: handoff.stats.includedItems,
        omittedItems: handoff.stats.omittedItems,
        truncated: handoff.stats.truncated,
        charCount: handoff.stats.charCount,
      },
      status: "switched",
    };
    this.#chat.putTimelineItem(sessionId, switchItem, { runId: newRun.id });

    const updatedStored: StoredSession = {
      ...stored,
      kind: preflight.target.kind,
      agentSessionId: newAgentSessionId,
      launch: preflight.launch,
    };

    return this.#startRunAndDispatchHandoff({
      stored: updatedStored,
      runId: newRun.id,
      privateLaunch: preflight.privateLaunch,
      handoffText: handoff.text,
      handoffStats: handoff.stats,
      switchItem,
      userText,
    });
  }

  async #startRunAndDispatchHandoff(input: {
    stored: StoredSession;
    runId: string;
    privateLaunch: PrivateLaunchSpec;
    handoffText: string | null;
    handoffStats: {
      includedItems: number;
      omittedItems: number;
      truncated: boolean;
      charCount: number;
      budgetChars: number;
    };
    switchItem: ChatProviderSwitch;
    userText: string;
  }): Promise<string> {
    const { stored, runId, privateLaunch, handoffText, handoffStats, switchItem, userText } = input;
    try {
      await this.#launch(stored, UNATTACHED_SIZE, "start", null, privateLaunch, runId);
      this.#store.setState(stored.id, "running");
      this.#changes.notify();
      await this.#chat.waitReady(stored.id);
      const composed = composeHandoffPrompt(handoffText, userText);
      const subject = this.chatSubject(stored.id)!;
      const itemId = await this.#chat.send(subject, composed, "prompt");
      this.#chat.runs.markActive(runId, {
        ...handoffStats,
        switchItemId: switchItem.id,
      });
      return itemId;
    } catch (error) {
      const reason = launchFailureReason(error);
      this.#tools?.revoke(stored.id);
      await this.#chat.stop(stored.id).catch(() => undefined);
      await this.#openCodeServers.release(openCodeOwner("chat", stored.id));
      this.#chat.runs.markFailed(runId, {
        ...handoffStats,
        switchItemId: switchItem.id,
        pendingText: userText,
        error: reason,
      });
      this.#chat.putTimelineItem(
        stored.id,
        {
          ...switchItem,
          status: "failed",
          error: reason,
        },
        { runId },
      );
      this.#store.setState(stored.id, "stopped");
      this.#launchErrors.set(stored.id, reason);
      this.#changes.notify();
      throw new ChatUnavailableError(reason, "exited");
    }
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
        // Forget before deleting the session row so `chat_attachments` paths are read before CASCADE.
        this.#chat.forget(stored.id);
        this.#store.delete(stored.id);
        this.#statuses.delete(stored.id);
        this.#launchErrors.delete(stored.id);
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

  /**
   * One leg's registration as a client of the shared OpenCode server of this run.
   */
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
   * The effective environment of one launch: the server's own with the snapshot's entries resolved
   * fresh against the server environment and the secret store. `CORRAL_*` variables win over all of
   * them. A missing reference fails here, before anything is spawned, even after the originating
   * profile was edited, disabled or deleted. Nothing is written to `process.env`; an instance's
   * environment lives only in the copy handed to its child.
   */
  #launchEnv(stored: StoredSession): { env: Record<string, string>; sensitiveValues: string[] } {
    const resolved = resolveLaunchEnv(
      stored.launch?.env ?? [],
      process.env,
      this.#secrets,
      stored.launch?.profile?.id ?? null,
      this.#home,
    );
    const { env, sensitiveValues } = applyLaunchEnv(process.env, resolved);
    env["CORRAL_SESSION_ID"] = stored.id;
    env["CORRAL_TASK_ID"] = stored.taskId;
    return { env, sensitiveValues };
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
    runId?: string | null,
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
    const { env, sensitiveValues } = this.#launchEnv(stored);
    // Registered before the process exists, so its first tool call finds an identity. Only the
    // agents wired to receive a scoped credential get one; a lease left on a kind with no
    // integration would be an unused secret.
    // Antigravity's ACP chat passes Corral's MCP server as an ACP `mcpServers` entry; its plain
    // terminal has no such wiring, so an unused credential is not registered for it.
    const toolAccess =
      stored.kind === "claude" ||
      stored.kind === "codex" ||
      (stored.kind === "antigravity" && stored.view === "chat")
        ? this.#tools?.begin(stored.id, stored.taskId, stored.launchCwd)
        : undefined;
    if (toolAccess !== undefined) Object.assign(env, toolAccess.env);
    // One resume decision for both legs: how the frontend opens the conversation, decided by the
    // agent adapter (`AgentAdapter.hasConversation`). The chat leg cannot disagree with the
    // terminal leg, and a revert to the raw `how` is caught by the service test.
    const recordedConversationId = stored.agentSessionId;
    const liveBefore = this.#live.get(stored.id);
    const resumable =
      adapter !== undefined &&
      how === "resume" &&
      recordedConversationId !== null &&
      (adapter.hasConversation?.(recordedConversationId, env) ?? true);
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
        runId,
      );
      return;
    }
    const input: CreateTerminalInput = { cwd: stored.launchCwd, size };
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
      // Codex assigns a new id to a conversation it starts, and a conversation with no turn writes
      // no rollout: a recorded id with no rollout is forgotten, and the launch below starts a new
      // conversation and looks for its rollout.
      conversationId = resumable ? stored.agentSessionId : null;
      if (!resumable && stored.kind === "codex" && stored.agentSessionId !== null) {
        this.#store.setAgentSessionId(stored.id, null);
        this.#changes.notify();
      }
      let args = [
        // The instance's own flags first, the same order native model discovery uses; every flag
        // after them belongs to Corral's adapter and cannot be taken over by the instance.
        ...spec!.args,
        // Codex reads root -c overrides before its subcommand; the bearer is named by environment
        // variable, so the token itself never becomes an argv word.
        ...(stored.kind === "codex" ? codexMcpArgs(env) : []),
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
    };
    live.terminalId = info.id;
    live.discovery = discovery;
    live.statusToken = statusToken;
    live.reportedOverHttp = false;
    live.standaloneOpenCode = standalone;
    live.openCodeServer = openCodeServer;
    live.tuiIdentityToken = tuiIdentityToken;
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
    explicitRunId?: string | null,
  ): Promise<void> {
    const activeRun =
      explicitRunId != null
        ? this.#chat.runs.get(explicitRunId)
        : this.#chat.runs.ensureInitialRun({
            sessionId: stored.id,
            kind,
            profileId: stored.launch?.profile?.id ?? null,
            model: stored.launch?.model ?? null,
            provider: stored.launch?.provider ?? null,
            agentSessionId: stored.agentSessionId,
            launchSpec: spec,
          });
    const runId = explicitRunId ?? activeRun?.id ?? null;
    const command = spec.command;
    env["CORRAL_STATUS_URL"] = this.#statusUrl(stored.id);
    env["CORRAL_STATUS_TOKEN"] = statusToken;
    if (!isExecutable(command, env["PATH"])) throw new AgentNotFoundError(command);
    const previous = this.#live.get(stored.id);
    const owner = openCodeOwner("chat", stored.id);
    let server: { url: string; password: string } | undefined;
    try {
      if (kind === "opencode") server = await this.#openCodeServer("chat", stored, command, env);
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
        // An ACP frontend assigns its own conversation id; both the session row and the active
        // `chat_runs` row keep it so a restart resumes the exact native ACP conversation.
        onAgentSessionId: (agentSessionId) => {
          if (runId !== null) this.#chat.runs.updateAgentSessionId(runId, agentSessionId);
          if (adoptDiscoveredAgentSessionId(this.#store, stored.id, agentSessionId))
            this.#changes.notify();
        },
        runId,
        // The decision `#launch` already made for this launch, shared with the terminal leg.
        how: resume ? "resume" : "start",
        prompt,
        ...(server === undefined ? {} : { server }),
        onStatus: (status) => {
          const current = this.#live.get(stored.id);
          if (current?.chat && current.chatStatusToken === statusToken)
            this.#setStatus(stored.id, status);
        },
        onExit: (reason) => {
          void this.#openCodeServers.release(owner);
          if (reason !== null) this.#launchErrors.set(stored.id, reason);
          void this.#exitedByItself(stored.id, live, { chatStatusToken: statusToken });
        },
      });
    } catch (error) {
      await this.#openCodeServers.release(owner);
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
      } else {
        live.chat = false;
        await this.#openCodeServers.release(openCodeOwner("chat", sessionId));
      }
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
    }
    if (live.terminalId !== null) {
      live.openCodeActivity?.close();
      live.openCodeServer = undefined;
      await this.#terminals.close(live.terminalId);
      await this.#openCodeServers.release(openCodeOwner("terminal", id));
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
    // Codex learns its id from a rollout; an Antigravity terminal has no id Corral can name, so a
    // restart there is a new TUI conversation and the pane must say so.
    const lost =
      (stored.kind === "codex" && stored.agentSessionId === null) ||
      (stored.kind === "antigravity" && stored.view === "terminal");
    this.#store.setState(id, lost ? "unresumable" : "stopped");
  }
}

/**
 * Stores a conversation id a rollout search found, unless the row already has one. Returns whether
 * anything was stored.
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
