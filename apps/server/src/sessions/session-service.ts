import type { ChatModelRef, ChatQueuedMessage, ChatSwitchTarget } from "@corral/protocol/chat";
import type { LaunchSnapshot } from "@corral/protocol/rpc";
import type { PrivateLaunchSpec } from "./private-launch.ts";
import { applyLaunchEnv, resolveLaunchEnv } from "../agents/launch-env.ts";
import { normalizeLabel } from "@corral/protocol/label";
import type {
  ChatForkInput,
  ChatForkOutput,
  ChatReloadOutput,
  ChatRewindInput,
  ChatRewindOutput,
  Session,
  SessionKind,
  TaskAgent,
  TerminalSize,
} from "@corral/protocol/rpc";
import type { StatusReport } from "@corral/protocol/status-report";
import { ChatUnavailableError, type ChatSubject } from "../chat/chat-errors.ts";
import type { ProviderSwitchResult } from "../chat/turn-queue.ts";
import type { TerminalChatTarget } from "../chat/terminal-chat.ts";
import { forkChat, rewindChat } from "./chat-branch-coordinator.ts";
import { chatSubject, launchChat, promptSubject } from "./chat-launch.ts";
import { retryFirstTurnChat } from "./chat-first-turn-coordinator.ts";
import {
  executeQueuedProviderSwitch,
  retryChatProviderSwitch,
  switchChatProvider,
} from "./chat-switch-coordinator.ts";
import { newStatusToken } from "../status/status-token.ts";
import type { SnoozeBlocker } from "../tasks/errors.ts";
import { AgentDisabledError, SessionNotFoundError } from "./errors.ts";
import {
  relaunchSession,
  reloadChat,
  restartSession,
  resumeChatForSend,
  startPrimarySession,
  startSession,
} from "./session-launch.ts";
import {
  openCodeOwner,
  SessionRuntime,
  type SessionRuntimeOptions,
  type SessionStartChoice,
  type StatusReportOutcome,
  type TuiIdentityReport,
} from "./session-runtime.ts";
import {
  closeTerminalsIn,
  reportStatus,
  reportTuiIdentity,
  terminalChatTarget,
  watchTerminalChatTargets,
} from "./terminal-session.ts";

/**
 * The session layer's public façade: it serialises every mutation through the runtime's queue and
 * hands the work to the module that owns that lifecycle.
 */
export class SessionService {
  readonly #runtime: SessionRuntime;

  constructor(options: SessionRuntimeOptions) {
    this.#runtime = new SessionRuntime(options);
  }

  list(): Session[] {
    return this.#runtime.store.list().map((stored) => this.#runtime.withTerminal(stored));
  }

  watch(signal: AbortSignal | undefined): AsyncGenerator<Session[]> {
    return this.#runtime.changes.watch(() => this.list(), signal);
  }

  start(
    taskId: string,
    kind: SessionKind,
    size: TerminalSize,
    choice: SessionStartChoice = {},
  ): Promise<Session> {
    return this.#runtime.queue.run(() =>
      startSession(this.#runtime, taskId, kind, size, choice, false),
    );
  }

  /**
   * Starts the agent session a task was created with, before any client is attached. Unlike
   * `start`, a launch that fails keeps the session: it stays `stopped` with its launch error, so the
   * task keeps what the user made and can start it again. Nothing here throws for the launch
   * itself; the caller keeps the task either way.
   */
  startPrimary(
    taskId: string,
    agent: TaskAgent,
    prompt: string | null,
    attachments?: { ownerId: string; ids: readonly string[] },
  ): Promise<Session> {
    return this.#runtime.queue.run(() =>
      startPrimarySession(this.#runtime, taskId, agent, prompt, attachments),
    );
  }

  /** Starts a stopped session again, an agent resumed. */
  restart(
    id: string,
    size: TerminalSize,
    choice: { prompt?: string | undefined } = {},
  ): Promise<Session> {
    return this.#runtime.queue.run(() => restartSession(this.#runtime, id, size, choice));
  }

  stop(id: string): Promise<Session> {
    return this.#runtime.queue.run(async () => {
      const stored = this.#runtime.stored(id);
      // A turn that is still running is aborted before the frontend goes, so the agent records
      // the aborted turn it already wrote instead of losing it to an exit. Bounded, so a child
      // that ignores the abort cannot park the queue; the stop itself removes the frontend.
      await this.#runtime.chat.abortWorking(id);
      await this.#runtime.halt(id);
      if (stored.state === "running") this.#runtime.settle(id);
      this.#runtime.changes.notify();
      return this.#runtime.withTerminal(this.#runtime.stored(id));
    });
  }

  remove(id: string): Promise<void> {
    return this.#runtime.queue.run(async () => {
      const stored = this.#runtime.stored(id);
      // Read before the delete: the foreign key takes the reference away with the row.
      const wasPrimary = this.#runtime.tasks.get(stored.taskId)?.primarySessionId === id;
      await this.#runtime.halt(id);
      // Clean up isolated subagent worktrees (preserving Git branches) and attachments before CASCADE.
      await this.#runtime.delegation?.cleanupWorktreesForSession(id);
      // Forget before deleting the session row so `chat_attachments` paths are read before CASCADE.
      this.#runtime.chat.forget(id);
      this.#runtime.store.delete(id);
      this.#runtime.statuses.delete(id);
      this.#runtime.launchErrors.delete(id);
      this.#runtime.changes.notify();
      if (wasPrimary) this.#runtime.taskEvents.primarySessionRemoved();
    });
  }

  /**
   * Replays an imported chat conversation through its normal driver projection under strict
   * resume, waits for preparation/history, then stops the temporary frontend. The caller has
   * already inserted the private run and session rows and marked the scope unpublished.
   */
  importChat(id: string): Promise<void> {
    return this.#runtime.queue.run(async () => {
      const stored = this.#runtime.stored(id);
      if (stored.view !== "chat" || stored.kind === "shell")
        throw new ChatUnavailableError("this session does not run as chat", "no-driver");
      const spec = this.#runtime.launchSpec(stored);
      if (spec === null)
        throw new ChatUnavailableError("this session has no chat launch", "no-driver");
      const { env, sensitiveValues } = this.#runtime.launchEnv(stored);
      const run = this.#runtime.chat.runs.active(id);
      try {
        await launchChat(this.#runtime, {
          stored,
          kind: stored.kind,
          spec,
          env,
          statusToken: newStatusToken(),
          resume: true,
          prompt: null,
          sensitiveValues,
          explicitRunId: run?.id ?? null,
        });
        await this.#runtime.chat.waitReady(id);
        if (!this.#runtime.chat.hasLiveFrontend(id))
          throw new ChatUnavailableError(
            this.#runtime.launchErrors.get(id) ?? "the agent exited before its history was read",
            "exited",
          );
        const scope = this.#runtime.chat.rootScope(id);
        if (
          scope === undefined ||
          !this.#runtime.chat.hasPersistedTimeline(id) ||
          !this.#runtime.chat.history(this.#runtimeSubject(stored), { limit: 1 }).items.length
        ) {
          throw new ChatUnavailableError(
            "the original conversation has no readable history",
            "exited",
          );
        }
      } finally {
        await this.#runtime.chat.stop(id);
        await this.#runtime.openCodeServers.release(openCodeOwner("chat", id));
        this.#runtime.tools?.revoke(id);
        this.#runtime.live.delete(id);
        this.#runtime.store.setState(id, "stopped");
        this.#runtime.changes.notify();
      }
    });
  }

  /**
   * Resolves the enabled launch definition and effective environment a source uses for discovery,
   * validation and resume. It never injects a profile's default model over the conversation.
   */
  resolveImportLaunch(input: {
    kind: Exclude<SessionKind, "shell">;
    profileId?: string | undefined;
    acpAgentId?: string | undefined;
    model?: { id: string; provider: string | null } | null | undefined;
  }): {
    launch: LaunchSnapshot;
    spec: PrivateLaunchSpec;
    env: Record<string, string>;
    sensitiveValues: string[];
    profileId: string | null;
    acpAgentId: string | null;
  } {
    if (input.kind === "acp" && input.profileId !== undefined)
      throw new Error("an ACP import names its entry, not a profile");
    if (input.kind !== "acp" && input.acpAgentId !== undefined)
      throw new Error("only an ACP import names an acpAgentId");
    if (input.kind !== "acp" && !this.#runtime.agentEnabled(input.kind))
      throw new AgentDisabledError(input.kind);
    const profile =
      input.profileId === undefined ? undefined : this.#runtime.profile(input.profileId);
    if (profile !== undefined && profile.agent !== input.kind)
      throw new Error(`profile ${profile.id} is not a ${input.kind} profile`);
    const spec = this.#runtime.newLaunchSpec(input.kind, profile, input.acpAgentId);
    const choice: { acpAgentId?: string } = {};
    if (input.acpAgentId !== undefined) choice.acpAgentId = input.acpAgentId;
    const base = this.#runtime.launchSnapshot(input.kind, profile, choice);
    const launch: LaunchSnapshot = {
      kind: input.kind,
      profile: base?.profile ?? null,
      ...(base?.acpAgentId === undefined ? {} : { acpAgentId: base.acpAgentId }),
      // The conversation's own model when the source reported one; otherwise unknown, so the
      // agent resumes on its own settings rather than the profile's current default.
      model: input.model?.id ?? null,
      provider: input.model?.provider ?? null,
      env: base?.env ?? [],
    };
    const resolved = resolveLaunchEnv(
      launch.env,
      process.env,
      this.#runtime.secrets,
      profile?.id ?? null,
      this.#runtime.home,
    );
    const applied = applyLaunchEnv(process.env, resolved);
    return {
      launch,
      spec,
      env: applied.env,
      sensitiveValues: applied.sensitiveValues,
      profileId: profile?.id ?? null,
      acpAgentId: input.kind === "acp" ? (input.acpAgentId ?? null) : null,
    };
  }

  /** Creates the imported session's root scope hidden from global search before replay starts. */
  beginImportScope(id: string): void {
    this.#runtime.chat.beginImportScope(id);
  }

  /** Publishes a fully prepared import session and scope. */
  publishImport(id: string, notify = true): Session {
    this.#runtime.store.publishImport(id);
    this.#runtime.chat.setScopePublished(id, true);
    if (notify) this.#runtime.changes.notify();
    return this.#runtime.withTerminal(this.#runtime.stored(id));
  }

  /** One session as every read model spells it, or undefined. */
  session(id: string): Session | undefined {
    const stored = this.#runtime.store.get(id);
    return stored === undefined ? undefined : this.#runtime.withTerminal(stored);
  }

  /** Republishes sessions after a caller published a private import and its task together. */
  notifyChange(): void {
    this.#runtime.changes.notify();
  }

  /** Removes a private import session whose task never published. */
  async discardImport(id: string): Promise<void> {
    await this.#runtime.queue.run(async () => {
      await this.#runtime.halt(id);
      this.#runtime.chat.forget(id);
      this.#runtime.store.delete(id);
      this.#runtime.statuses.delete(id);
      this.#runtime.launchErrors.delete(id);
      this.#runtime.changes.notify();
    });
  }

  /** Marks which terminal sessions must resume strictly; set by the import service. */
  setImportedSessionSource(source: ((sessionId: string) => boolean) | undefined): void {
    this.#runtime.importedSession = source;
  }

  /** A session's effective native launch facts, for revalidating an imported binding. */
  importSourceFacts(sessionId: string):
    | {
        kind: Exclude<SessionKind, "shell">;
        acpAgentId: string | null;
        command: string;
        args: string[];
        env: Record<string, string>;
        profileId: string | null;
      }
    | undefined {
    const stored = this.#runtime.store.get(sessionId);
    if (stored === undefined || stored.kind === "shell") return undefined;
    const spec = this.#runtime.launchSpec(stored);
    if (spec === null) return undefined;
    const { env } = this.#runtime.launchEnv(stored);
    return {
      kind: stored.kind,
      acpAgentId: stored.acpAgentId ?? null,
      command: spec.command,
      args: spec.args,
      env,
      profileId: stored.launch?.profile?.id ?? null,
    };
  }

  /** Whether the session's active chat run is the imported run. */
  activeRunImported(id: string): boolean {
    return this.#runtime.chat.runs.active(id)?.imported === true;
  }

  /** A source guard throws before a stopped imported session is resumed. */
  setImportedSourceGuard(guard: ((sessionId: string) => Promise<void>) | undefined): void {
    this.#runtime.importedSourceGuard = guard;
  }

  #runtimeSubject(stored: ReturnType<SessionRuntime["stored"]>): ChatSubject {
    return {
      sessionId: stored.id,
      kind: stored.kind,
      view: stored.view,
      state: stored.state,
    };
  }

  /**
   * Names the session for the user; a blank label takes the name away again. Only the stored
   * name changes, so the process, the agent conversation and the terminal stay as they are.
   */
  setLabel(id: string, label: string | null): Session {
    this.#runtime.stored(id);
    this.#runtime.store.setLabel(id, normalizeLabel(label));
    this.#runtime.changes.notify();
    return this.#runtime.withTerminal(this.#runtime.stored(id));
  }

  /** The task a session belongs to, for an RPC whose user action also changes the task. */
  taskId(id: string): string | undefined {
    return this.#runtime.store.get(id)?.taskId;
  }

  /** What the chat procedures need to know about a session, or undefined for an unknown id. */
  chatSubject(id: string): ChatSubject | undefined {
    return chatSubject(this.#runtime, id);
  }

  /** The subject of a chat prompt; a prompt in a settled task makes it active first. */
  promptSubject(id: string): ChatSubject | undefined {
    return promptSubject(this.#runtime, id);
  }

  /**
   * Ensures a chat session has a live frontend ready to accept `chat.send`: if the session is
   * `stopped` or `unresumable` (exited), transparently resumes it and waits for preparation before
   * returning the running subject.
   */
  resumeChatForSend(id: string): Promise<ChatSubject | undefined> {
    return this.#runtime.queue.run(() => resumeChatForSend(this.#runtime, id));
  }

  /**
   * `chat.reload`: stops and reopens a structured chat session's live frontend, which refreshes
   * skills, MCPs, login and the model catalog, then lets the new driver reconcile trailing native
   * turns.
   */
  reloadChat(id: string): Promise<ChatReloadOutput> {
    return this.#runtime.queue.run(() => reloadChat(this.#runtime, id));
  }

  /** Updates the persisted session snapshot when `chat.setModel` changes the model in place. */
  recordChatModelChange(sessionId: string, model: ChatModelRef): void {
    const stored = this.#runtime.store.get(sessionId);
    if (stored === undefined || stored.kind === "shell") return;
    this.#runtime.store.updateLaunchModel(sessionId, model.id, model.provider);
    this.#runtime.changes.notify();
  }

  /**
   * Switches a structured chat session to another provider/profile on the next message.
   * Preflights the target before touching the active driver; queues behind a working turn.
   */
  switchChatProvider(
    sessionId: string,
    target: ChatSwitchTarget,
    text: string,
    attachmentIds?: readonly string[],
  ): Promise<string> {
    return this.#runtime.queue.run(() =>
      switchChatProvider(this.#runtime, sessionId, target, text, attachmentIds),
    );
  }

  /** Executes a queued provider-switch boundary once the previous turn has settled. */
  executeQueuedProviderSwitch(
    sessionId: string,
    entry: ChatQueuedMessage,
  ): Promise<ProviderSwitchResult> {
    return this.#runtime.queue.run(() =>
      executeQueuedProviderSwitch(this.#runtime, sessionId, entry),
    );
  }

  /** Retries the most recent failed provider-switch cutover without duplicating the handoff block. */
  retryChatProviderSwitch(sessionId: string): Promise<string> {
    return this.#runtime.queue.run(() => retryChatProviderSwitch(this.#runtime, sessionId));
  }

  /** Sends a persisted first turn once, optionally on an edited or switched target. */
  retryFirstTurn(sessionId: string, target?: ChatSwitchTarget): Promise<void> {
    return this.#runtime.queue.run(() => retryFirstTurnChat(this.#runtime, sessionId, target));
  }

  /** Copies a conversation into a new task on the same workspace; the source is untouched. */
  forkChat(input: ChatForkInput): Promise<ChatForkOutput> {
    return this.#runtime.queue.run(() => forkChat(this.#runtime, input));
  }

  /** Ends the conversation after `keepUpToSeq` without touching Git or workspace files. */
  rewindChat(input: ChatRewindInput): Promise<ChatRewindOutput> {
    return this.#runtime.queue.run(() => rewindChat(this.#runtime, input));
  }

  /** An agent's HTTP status report. Only the launch that got the token can report. */
  reportStatus(id: string, token: string, report: StatusReport): StatusReportOutcome {
    return reportStatus(this.#runtime, id, token, report);
  }

  /**
   * A TUI plugin's route report. The token names this launch, so a report from a terminal that was
   * replaced cannot bind the new one.
   */
  reportTuiIdentity(id: string, token: string, report: TuiIdentityReport): StatusReportOutcome {
    return reportTuiIdentity(this.#runtime, id, token, report);
  }

  /** What the terminal-backed chat may read now. */
  terminalChatTarget(id: string): TerminalChatTarget | undefined {
    return terminalChatTarget(this.#runtime, id);
  }

  /** The terminal chat's target now and after every route, terminal or launch change. */
  watchTerminalChatTargets(
    id: string,
    signal: AbortSignal | undefined,
  ): AsyncGenerator<TerminalChatTarget | undefined> {
    return watchTerminalChatTargets(this.#runtime, id, signal);
  }

  /** Closing a session's terminal stops the session; any other terminal is just closed. */
  async closeTerminal(terminalId: string): Promise<boolean> {
    const sessionId = this.#runtime.terminals.get(terminalId)?.info.sessionId;
    if (sessionId) {
      try {
        await this.stop(sessionId);
        return true;
      } catch (error) {
        if (!(error instanceof SessionNotFoundError)) throw error;
      }
    }
    return this.#runtime.terminals.close(terminalId);
  }

  hasRunningIn(taskIds: ReadonlySet<string>): boolean {
    return this.#runtime.store
      .list()
      .some((stored) => taskIds.has(stored.taskId) && stored.state === "running");
  }

  /** Republishes session statuses when a Corral-managed subagent starts, finishes, or blocks. */
  notifySessionActivity(): void {
    this.#runtime.changes.notify();
  }

  snoozeBlockerIn(taskIds: ReadonlySet<string>): SnoozeBlocker | null {
    for (const stored of this.#runtime.store.list()) {
      if (!taskIds.has(stored.taskId) || stored.state !== "running") continue;
      const status = this.#runtime.effectiveStatus(stored.id);
      if (status?.state !== "blocked" || status.kind === "question") continue;
      return status.kind === "auth" ? "auth" : "permission";
    }
    return null;
  }

  removeAllIn(taskIds: ReadonlySet<string>): Promise<void> {
    return this.#runtime.queue.run(async () => {
      const doomed = this.#runtime.store.list().filter((stored) => taskIds.has(stored.taskId));
      for (const stored of doomed) {
        // oxlint-disable-next-line no-await-in-loop -- processes are stopped one after the other
        await this.#runtime.halt(stored.id);
        // oxlint-disable-next-line no-await-in-loop -- worktree removal serializes per repo
        await this.#runtime.delegation?.cleanupWorktreesForSession(stored.id);
        // Forget before deleting the session row so `chat_attachments` paths are read before CASCADE.
        this.#runtime.chat.forget(stored.id);
        this.#runtime.store.delete(stored.id);
        this.#runtime.statuses.delete(stored.id);
        this.#runtime.launchErrors.delete(stored.id);
      }
      if (doomed.length > 0) this.#runtime.changes.notify();
    });
  }

  /**
   * Closes every terminal whose cwd is `workspacePath` or inside it, loose ones included, and
   * resolves once each process is gone.
   */
  closeTerminalsIn(workspacePath: string): Promise<void> {
    return closeTerminalsIn(this.#runtime, workspacePath);
  }

  /**
   * Starts again every session that was running when the server last went down: a shell fresh,
   * an agent resumed. One that cannot start becomes `stopped`; nothing here may keep the server
   * from starting.
   */
  restore(): void {
    for (const stored of this.#runtime.store.list()) {
      if (stored.state !== "running") continue;
      // Through the queue, like every other session mutation: a restore that spawned beside a
      // queued stop or restart could leave two frontends, or resurrect a session the user stopped.
      void this.#runtime.queue.run(() => relaunchSession(this.#runtime, stored));
    }
  }

  /** Called before the terminals are closed: what the sessions were doing is kept for the next start. */
  async shutDown(): Promise<void> {
    await this.#runtime.queue.run(async () => undefined);
    this.#runtime.shuttingDown = true;
    this.#runtime.tools?.revokeAll();
    await this.#runtime.delegation?.closeAll();
    for (const live of this.#runtime.live.values()) live.openCodeActivity?.close();
    // Closing stdin is pi's orderly shutdown; a child that outlives the server is killed with its
    // group, so no chat frontend keeps writing a session file after this server is gone.
    await this.#runtime.chat.closeAll();
    await Promise.all(
      [...this.#runtime.live.values()].flatMap((live) =>
        live.discovery ? [live.discovery.finish()] : [],
      ),
    );
    // Its clients are gone; nothing of this run may keep the server on the data directory.
    await this.#runtime.openCodeServers.closeAll();
  }

  /** Whether this build can run the agent as chat at all; task creation asks before applying a view. */
  hasChatDriver(kind: SessionKind): boolean {
    return this.#runtime.hasChatDriver(kind);
  }
}
