import type { ChatModelRef, ChatQueuedMessage, ChatSwitchTarget } from "@corral/protocol/chat";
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
import type { ChatSubject } from "../chat/chat-errors.ts";
import type { TerminalChatTarget } from "../chat/terminal-chat.ts";
import { forkChat, rewindChat } from "./chat-branch-coordinator.ts";
import { chatSubject, promptSubject } from "./chat-launch.ts";
import {
  executeQueuedProviderSwitch,
  retryChatProviderSwitch,
  switchChatProvider,
} from "./chat-switch-coordinator.ts";
import type { SnoozeBlocker } from "../tasks/errors.ts";
import { SessionNotFoundError } from "./errors.ts";
import {
  relaunchSession,
  reloadChat,
  restartSession,
  resumeChatForSend,
  startPrimarySession,
  startSession,
} from "./session-launch.ts";
import {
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
  startPrimary(taskId: string, agent: TaskAgent, prompt: string | null): Promise<Session> {
    return this.#runtime.queue.run(() => startPrimarySession(this.#runtime, taskId, agent, prompt));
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
  executeQueuedProviderSwitch(sessionId: string, entry: ChatQueuedMessage): Promise<void> {
    return this.#runtime.queue.run(() =>
      executeQueuedProviderSwitch(this.#runtime, sessionId, entry),
    );
  }

  /** Retries the most recent failed provider-switch cutover without duplicating the handoff block. */
  retryChatProviderSwitch(sessionId: string): Promise<string> {
    return this.#runtime.queue.run(() => retryChatProviderSwitch(this.#runtime, sessionId));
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
