import type {
  ChatAnswer,
  ChatAttachmentRef,
  ChatDriverCapabilities,
  ChatItem,
  ChatModelRef,
  ChatModelSelection,
  ChatQueuedMessage,
  ChatRememberedChoice,
  ChatSequencedItem,
  ChatStreamMessage,
  ChatSubagentDescriptor,
  ChatSwitchTarget,
  ChatTurnState,
  ChatUserRequest,
  ChatVariantChoice,
} from "@corral/protocol/chat";
import type { ReviewCommentRecord } from "@corral/protocol/composer-context";
import type { ModelMemory, ModelMemoryWrite, ModelSelectionTarget } from "@corral/protocol/models";
import {
  AgentKind,
  type ChatCancelQueuedOutput,
  type ChatDeclinePermissionsOutput,
  type ChatEditQueuedOutput,
  type ChatHistoryOutput,
  type ChatForkInput,
  type ChatRewindInput,
  type ChatRewindOutput,
  type ChatReloadOutput,
  type ChatRespondOutput,
  type ChatSearchResult,
  type ChatSendMode,
  type ChatSendQueuedNowOutput,
} from "@corral/protocol/rpc";
import { CHAT_DRIVER_REGISTRY } from "./chat-drivers.ts";
import { toAttachmentRef, type ChatAttachmentStore } from "./chat-attachments.ts";
import { MemoryChatChoices, type ChatChoiceScope, type ChatChoiceStore } from "./chat-choices.ts";
import type {
  ChatDispatchAttachment,
  ChatDriver,
  ChatDriverRegistration,
  ChatDriverRegistry,
  ChatLaunchRequest,
  ChatTimeouts,
  ChatWriterClaim,
} from "./chat-driver.ts";
import {
  ChatBranchError,
  ChatAttachmentUnknownError,
  ChatLaunchError,
  ChatMessageEmptyError,
  ChatRequestUnknownError,
  ChatTurnActiveError,
  ChatUnavailableError,
  messageOf,
  type ChatSubject,
} from "./chat-errors.ts";
import { reconcileNativeHistory } from "./chat-reconcile.ts";
import { composeHandoffPrompt } from "./chat-handoff.ts";
import { MemoryChatRunStore, type ChatRunStore } from "./chat-runs.ts";
import { ChatSelectionManager } from "./chat-selection.ts";
import { SqliteChatSubagentHost, type ChatSubagentHost } from "./subagent-host.ts";
import {
  branchTarget,
  MemoryChatTimelineStore,
  type ChatHistoryQuery,
  type ChatHistoryReadQuery,
  type ChatHistoryReadResult,
  type ChatItemWriteMeta,
  type ChatScopeRecord,
  type ChatSearchQuery,
  type ChatTimelineStore,
} from "./chat-timeline-store.ts";
import { ChatTimeline } from "./timeline.ts";
import { TurnQueue, type ProviderSwitchResult } from "./turn-queue.ts";
import { recordWriter, releasePreviousWriter, releaseWriter, writerPath } from "./writer-claim.ts";
import { SerialQueue } from "../tasks/serial-queue.ts";
import { ChangeFeed } from "../changes/change-feed.ts";

/**
 * The server's own deadline for a dialog a driver left open. An extension may set a shorter
 * `timeout` on its request, which the agent resolves locally; this is the backstop for a request
 * without one, so a blocked session is not blocked forever. The contract's `expiresAt` carries it
 * to the client.
 */
const DIALOG_TIMEOUT_MS = 10 * 60 * 1000;
/** Start-up commands (history, state, models) must answer within this or the frontend fails. */
const READY_TIMEOUT_MS = 15_000;
/** After a stop request the agent exits in order; this is how long it gets before its group dies. */
const EXIT_GRACE_MS = 2000;
/**
 * How long a prompt waits for the agent's own whole-turn answer when it arrives right after the
 * turn was reported settled. The answer is a local round trip on an agent that is already done;
 * anything longer means the boundary cannot be confirmed, and the prompt is refused as before.
 */
const BOUNDARY_WAIT_MS = 2000;

export interface ChatServiceOptions {
  /** Where the per-session writer records live; inside the server's data directory. */
  dataDir: string;
  /** Test seam; the defaults are what production runs. */
  timeouts?: Partial<ChatTimeouts> & { writerWaitMs?: number; boundaryWaitMs?: number };
  /** Test seam; production runs the build's registry (`CHAT_DRIVER_REGISTRY`). */
  drivers?: ChatDriverRegistry;
  /**
   * The server-owned session selection, thinking memory and queue. Production passes the SQLite
   * store so they outlive a restart; the in-memory default is what a bare test harness gets.
   */
  choices?: ChatChoiceStore;
  /**
   * Durable storage for projected chat timelines and attachment cleanup. Production passes
   * `SqliteChatTimelineStore`; bare tests default to `MemoryChatTimelineStore`.
   */
  timelines?: ChatTimelineStore;
  /**
   * Disk-backed attachment rows and bytes. Production passes the server's store; a harness
   * without it refuses attachment ids because there is nothing valid to resolve them against.
   */
  attachments?: ChatAttachmentStore;
  /**
   * Durable storage for per-provider runs inside a chat session (`chat_runs`). Production passes
   * `SqliteChatRunStore`; bare tests default to `MemoryChatRunStore`.
   */
  runs?: ChatRunStore;
  /**
   * A chat frontend put an item that may have changed its workspace: a tool call. The changes read
   * model recomputes that session's task from it; the server wires this to `ChangesService`.
   */
  onWorkspaceChange?: (sessionId: string) => void;
  /** Invoked after `chat.setModel` updates the session's model so the session projection stays in sync. */
  onModelChanged?: (sessionId: string, model: ChatModelRef) => void;
  /** Invoked when a queued provider-switch entry reaches the head of `chat_queue`. */
  onProviderSwitch?: (
    sessionId: string,
    entry: ChatQueuedMessage,
  ) => ProviderSwitchResult | Promise<ProviderSwitchResult>;
}

/**
 * The chat frontends of one server run, addressed by session id. There is at most one per session
 * by construction: a launch claims its session id *before* its first await, so two concurrent
 * launches cannot both pass the "is one running?" check, and the session service serialises its
 * own mutations through one queue.
 */
export class ChatService {
  readonly #drivers = new Map<string, ChatDriver>();
  /** The live frontend's child conversations, by session; closed when its driver exits. */
  readonly #subagents = new Map<string, ChatSubagentHost>();
  readonly #mutations = new WeakMap<ChatDriver, SerialQueue>();
  /**
   * The drivers this service can start, by agent kind. Production passes the build's registry;
   * the seam is what lets a test register a driver without a line of service code behind it.
   */
  readonly #registry: ChatDriverRegistry;
  /**
   * Launches between their claim and their spawn, by session id. The claim is taken synchronously,
   * before the previous writer is awaited, so a second `launch` of the same id is refused instead
   * of racing the first to `spawn`.
   */
  readonly #launching = new Map<string, Promise<void>>();
  /**
   * How the last frontend of a session ended during this run: a reason string when it crashed or
   * was failed, null when the server stopped it. It is what `chat.watch` reports, so a client that
   * connects after the stream ended learns how it ended instead of watching nothing.
   */
  readonly #lastExit = new Map<string, string | null>();
  /** Per-session floor ensuring a restarted live stream's sequence never collides with a prior one. */
  readonly #minSequenceStart = new Map<string, number>();
  readonly #chatDir: string;
  readonly #timeouts: ChatTimeouts;
  readonly #writerWaitMs: number;
  readonly #timelines: ChatTimelineStore;
  readonly #attachments: ChatAttachmentStore | undefined;
  readonly #runs: ChatRunStore;
  readonly #choices: ChatChoiceStore;
  readonly #selections: ChatSelectionManager;
  readonly #turns: TurnQueue;
  #onSubagentActivity: (() => void) | undefined;
  readonly #onWorkspaceChange: ((sessionId: string) => void) | undefined;
  #onModelChanged: ((sessionId: string, model: ChatModelRef) => void) | undefined;
  readonly #preserveQueueOnStop = new Set<string>();
  readonly #memoryChanges = new ChangeFeed();
  readonly #readyPromises = new WeakMap<ChatDriver, Promise<void>>();

  constructor(options: ChatServiceOptions) {
    this.#chatDir = `${options.dataDir}/chat`;
    this.#registry = options.drivers ?? CHAT_DRIVER_REGISTRY;
    const choices = options.choices ?? new MemoryChatChoices();
    this.#choices = choices;
    this.#timelines = options.timelines ?? new MemoryChatTimelineStore();
    this.#attachments = options.attachments;
    this.#runs = options.runs ?? new MemoryChatRunStore();
    this.#timeouts = {
      dialogTimeoutMs: options.timeouts?.dialogTimeoutMs ?? DIALOG_TIMEOUT_MS,
      readyTimeoutMs: options.timeouts?.readyTimeoutMs ?? READY_TIMEOUT_MS,
      exitGraceMs: options.timeouts?.exitGraceMs ?? EXIT_GRACE_MS,
    };
    this.#writerWaitMs = options.timeouts?.writerWaitMs ?? 3000;
    this.#onWorkspaceChange = options.onWorkspaceChange;
    this.#onModelChanged = options.onModelChanged;
    this.#selections = new ChatSelectionManager(choices, () => this.#memoryChanges.notify());
    this.#turns = new TurnQueue({
      choices,
      selections: this.#selections,
      boundaryWaitMs: options.timeouts?.boundaryWaitMs ?? BOUNDARY_WAIT_MS,
      serialize: (sessionId, driver, job) => this.#serialize(sessionId, driver, job),
      isCurrentDriver: (sessionId, driver) => this.#drivers.get(sessionId) === driver,
      resolveAttachments: (sessionId, ids) => this.resolveAttachments(sessionId, ids),
      ...(options.onProviderSwitch === undefined
        ? {}
        : { onProviderSwitch: options.onProviderSwitch }),
    });
  }

  get runs(): ChatRunStore {
    return this.#runs;
  }

  get timelines(): ChatTimelineStore {
    return this.#timelines;
  }

  get timeouts(): ChatTimeouts {
    return this.#timeouts;
  }

  get chatDir(): string {
    return this.#chatDir;
  }

  driverRegistration(kind: AgentKind): ChatDriverRegistration | undefined {
    return this.#registry[kind];
  }

  setSubagentActivityHandler(handler: () => void): void {
    this.#onSubagentActivity = handler;
  }

  subagentHost(sessionId: string): ChatSubagentHost | undefined {
    return this.#subagents.get(sessionId);
  }

  /**
   * Enqueues a coalesced subagent completion message into a live parent session's durable queue.
   * Starts a turn immediately when the parent is idle/settled, or delivers at the next turn
   * boundary when working. Returns `null` when the parent has no live frontend.
   */
  enqueueSubagentCompletion(sessionId: string, text: string): Promise<string | null> {
    const driver = this.#drivers.get(sessionId);
    if (driver === undefined || driver.closed) return Promise.resolve(null);
    return this.#serialize(sessionId, driver, async () =>
      this.#turns.enqueue(sessionId, driver, text, undefined, Date.now(), true),
    );
  }

  setModelChangedHandler(handler: (sessionId: string, model: ChatModelRef) => void): void {
    this.#onModelChanged = handler;
  }

  setProviderSwitchHandler(
    handler: (
      sessionId: string,
      entry: ChatQueuedMessage,
    ) => ProviderSwitchResult | Promise<ProviderSwitchResult>,
  ): void {
    this.#turns.setProviderSwitchHandler(handler);
  }

  /** What `chat.capabilities` answers: one declared capability record per driver in this build. */
  capabilities(): ChatDriverCapabilities[] {
    const records: ChatDriverCapabilities[] = [];
    for (const kind of AgentKind.options) {
      const registration = this.#registry[kind];
      if (registration !== undefined) records.push({ kind, ...registration.capabilities });
    }
    return records;
  }

  /** Whether this build can run the agent as chat at all. */
  hasDriver(kind: ChatSubject["kind"]): boolean {
    return this.#registry[kind] !== undefined;
  }

  /** A new session's explicit choice is stored before its frontend can dispatch the first prompt. */
  initializeSelection(
    sessionId: string,
    scope: ChatChoiceScope,
    selection: ChatModelSelection,
    remember: boolean,
  ): void {
    this.#selections.initializeSelection(sessionId, scope, selection, remember);
  }

  cancelInitialSelection(sessionId: string): void {
    this.#selections.cancelInitialSelection(sessionId);
  }

  clearSelection(sessionId: string): void {
    this.#selections.cancelInitialSelection(sessionId);
    this.#choices.clearSelection(sessionId);
  }

  /** Clears a staged provider target once a switch owned it (or the user discarded it). */
  clearStagedSwitch(sessionId: string): void {
    this.#choices.clearStagedSwitch(sessionId);
  }

  /** Removes a queued row already handed to a provider cutover, before its frontend is replaced. */
  transferQueued(sessionId: string, id: string): void {
    this.#turns.transferQueued(sessionId, id);
  }

  /** Restores a switch row a cutover could not start, before anything was sent for it. */
  restoreQueuedSwitch(sessionId: string, entry: ChatQueuedMessage): void {
    this.#turns.restoreQueuedSwitch(sessionId, entry);
  }

  /** Explicitly retries one undelivered provider-switch row; never runs on the old provider. */
  async retryQueuedSwitch(subject: ChatSubject, id: string): Promise<void> {
    await this.#mutate(subject, async (driver) => {
      this.#turns.retryQueuedSwitch(subject.sessionId, driver, id);
    });
  }

  rememberedLevel(scope: ChatChoiceScope, model: ChatModelRef): string | null {
    return this.#selections.rememberedLevel(scope, model);
  }

  rememberLevel(scope: ChatChoiceScope, model: ChatModelRef, level: string): void {
    this.#selections.rememberLevel(scope, model, level);
  }

  rememberedChoice(scope: ChatChoiceScope, model: ChatModelRef): ChatRememberedChoice {
    return this.#selections.rememberedChoice(scope, model);
  }

  rememberVariant(scope: ChatChoiceScope, model: ChatModelRef, variant: ChatVariantChoice): void {
    this.#selections.rememberVariant(scope, model, variant);
  }

  rememberChoice(scope: ChatChoiceScope, model: ChatModelRef, choice: ChatRememberedChoice): void {
    this.#selections.rememberChoice(scope, model, choice);
  }

  rememberModelSelection(target: ModelSelectionTarget, sequence?: number): boolean {
    return this.#selections.rememberModelSelection(target, sequence);
  }

  /** The shared last selected model with the thinking preference remembered for its model. */
  modelMemory(): ModelMemory[] {
    const target = this.#choices.lastModelSelection();
    if (target === null) return [];
    return [
      {
        target,
        thinking: this.#choices.rememberedChoice(memoryScopeOf(target), target.model),
      },
    ];
  }

  /** Records an explicit selection write from a client without a live session. */
  selectModelMemory(input: ModelMemoryWrite): ModelMemory[] {
    if (input.target !== undefined) this.rememberModelSelection(input.target);
    if (input.thinking !== undefined) {
      const { thinking } = input;
      this.rememberChoice(
        {
          kind: thinking.scope.kind,
          profileId: thinking.scope.profileId,
          ...(thinking.acpAgentId === undefined ? {} : { acpAgentId: thinking.acpAgentId }),
        },
        thinking.model,
        thinking.choice,
      );
    }
    return this.modelMemory();
  }

  watchModelMemory(signal: AbortSignal | undefined): AsyncGenerator<ModelMemory[]> {
    // Every preference write wakes watchers: even a thinking change for a non-selected model must
    // let other clients refresh their rememberedThinking catalog rows.
    return this.#memoryChanges.watch(() => this.modelMemory(), signal);
  }

  /**
   * Spawns a session's chat frontend through its agent's registered driver. A writer recorded by a
   * previous server is stopped first: two writers corrupt one agent session, so the launch fails
   * rather than race one.
   */
  async launch(request: ChatLaunchRequest): Promise<void> {
    const { sessionId } = request;
    // An agent this build has no driver for is refused here, before anything is claimed or read.
    const registration = this.#registry[request.kind];
    if (registration === undefined)
      throw new ChatLaunchError(`the ${request.kind} agent has no chat driver in this build`);
    if (this.#drivers.has(sessionId) || this.#launching.has(sessionId))
      throw new ChatLaunchError(`session ${sessionId} already has a chat frontend`);
    // Claimed synchronously: the await below is what two concurrent launches used to race over.
    const launching = this.#spawnFrontend(request, registration);
    this.#launching.set(sessionId, launching);
    try {
      await launching;
    } finally {
      if (this.#launching.get(sessionId) === launching) this.#launching.delete(sessionId);
    }
  }

  /**
   * Stops a previous server's writer, reserves this frontend's sequence block, builds the agent's
   * chat argv through the driver and spawns it.
   *
   * What is the driver's and what is the service's is deliberately asymmetric: the argv is the
   * driver's; the timeline (its start is the reserved floor), the writer record (its path, and the
   * pid identity inside it), the exit bookkeeping and the refusal vocabulary are the service's. A
   * driver receives the timeline and a `record`/`release` pair and cannot pick either.
   */
  async #spawnFrontend(
    request: ChatLaunchRequest,
    registration: ChatDriverRegistration,
  ): Promise<void> {
    const { sessionId } = request;
    const initialAcceptedAt = request.promptAcceptedAt ?? Date.now();
    const claimPath = writerPath(this.#chatDir, sessionId);
    await releasePreviousWriter(claimPath, { waitMs: this.#writerWaitMs });
    const scope = this.#timelines.getOrCreateRootScope(sessionId);
    const hasPersistedHistory = this.#timelines.hasPersistedItems(sessionId);
    const prevMin = this.#minSequenceStart.get(sessionId) ?? 0;
    const startAt = Math.max(prevMin, scope.nextSeq, Date.now());
    this.#minSequenceStart.set(sessionId, startAt + 1);
    const runId = request.runId ?? this.#runs.active(sessionId)?.id ?? null;
    const timeline = new ChatTimeline({
      startAt,
      epoch: scope.epoch,
      scopeId: scope.id,
      runId,
      store: this.#timelines,
    });
    // A cold snapshot and a resumed frontend both start from the child descriptors SQLite holds.
    timeline.seedSubagents(this.#timelines.listSubagents(sessionId));
    const subagents = new SqliteChatSubagentHost({
      sessionId,
      store: this.#timelines,
      root: timeline,
      onActivity: () => this.#onSubagentActivity?.(),
      runId,
    });
    this.#subagents.set(sessionId, subagents);
    // The changes read model listens here rather than on a repository watcher: a tool call is the
    // one signal the server has that an agent touched its workspace (a terminal agent has none).
    timeline.observeItems((item) => {
      if (item.kind === "tool-call") this.#onWorkspaceChange?.(sessionId);
    });
    const writer: ChatWriterClaim = {
      record: (pid) => recordWriter(claimPath, pid),
      release: () => releaseWriter(claimPath),
    };
    /** Every way out of a frontend, including a driver that threw where it promised `onExit`. */
    const exit = (reason: string | null) => {
      if (this.#drivers.get(sessionId) === driver) this.#drivers.delete(sessionId);
      if (this.#subagents.get(sessionId) === subagents) this.#subagents.delete(sessionId);
      this.#selections.cancelInitialSelection(sessionId);
      const preserveQueue = this.#preserveQueueOnStop.delete(sessionId);
      this.#turns.detach(sessionId, driver, { preserveQueue });
      subagents.close();
      timeline.close();
      this.#minSequenceStart.set(
        sessionId,
        Math.max(this.#minSequenceStart.get(sessionId) ?? 0, timeline.sequence + 1),
      );
      this.#lastExit.set(sessionId, reason);
      request.onExit(reason);
    };
    const driver: ChatDriver = registration.create({
      sessionId,
      ...(request.acpAgentId === undefined ? {} : { acpAgentId: request.acpAgentId }),
      timeline,
      command: request.command,
      args: [
        ...(request.instanceArgs ?? []),
        ...registration.args({
          model: request.model,
          provider: request.provider,
          agentSessionId: request.agentSessionId,
          how: request.how,
          strictResume: request.strictResume,
        }),
      ],
      cwd: request.cwd,
      env: request.env,
      how: request.how,
      strictResume: request.strictResume,
      hasPersistedHistory,
      prompt: request.prompt,
      sendInitialPrompt: (text) =>
        this.#turns.handleInitialPrompt(sessionId, text, initialAcceptedAt),
      onSelectionApplied: (selection) => {
        if (this.#turns.hasLiveControl(sessionId, driver))
          this.#selections.confirmMemory(sessionId, selection);
      },
      onRecoveryOpportunity: () => {
        if (this.#drivers.get(sessionId) === driver) this.#turns.scheduleRecovery(sessionId);
      },
      model: request.model,
      ...(request.expectedModel === undefined ? {} : { expectedModel: request.expectedModel }),
      agentSessionId: request.agentSessionId,
      ...(request.onAgentSessionId === undefined
        ? {}
        : { onAgentSessionId: (agentSessionId) => request.onAgentSessionId?.(agentSessionId) }),
      ...(request.server === undefined ? {} : { server: request.server }),
      subagents,
      writer,
      ...this.#timeouts,
      onStatus: (status) => request.onStatus(status),
      onExit: exit,
    });
    // A driver that streams into its own timeline would bypass persistence and epoch tracking.
    if (driver.timeline !== timeline) {
      timeline.close();
      throw new ChatLaunchError(
        `the ${request.kind} chat driver did not use the timeline it was given`,
      );
    }
    this.#drivers.set(sessionId, driver);
    this.#lastExit.delete(sessionId);
    try {
      // The persisted choice and queue are part of the snapshot before the driver's first event,
      // so a client that connects during the rebuild already sees them.
      this.#turns.attach(driver, request, timeline, {
        requiresPreparationSignal: registration.requiresPreparationSignal === true,
      });
      if (driver.whenReady !== undefined) {
        timeline.setState({
          startupPhase: request.how === "resume" ? "resuming" : "starting",
        });
        const ready = driver.whenReady();
        this.#readyPromises.set(driver, ready);
        void ready.then(
          () => {
            if (
              this.#drivers.get(sessionId) === driver &&
              !timeline.closed &&
              timeline.state.startupPhase !== null
            ) {
              timeline.setState({ startupPhase: null });
            }
          },
          () => {
            if (!timeline.closed && timeline.state.startupPhase !== null) {
              timeline.setState({ startupPhase: null });
            }
          },
        );
      }
      driver.start();
    } catch (error) {
      // A driver that throws instead of reporting through `onExit` is treated as one that exited:
      // the id is freed, the floor is raised and the reason is visible, exactly as a crash is.
      exit(messageOf(error));
    }
  }

  /**
   * Stops the session's driver through the interface (stdin closed, exit awaited, group killed for
   * a child); resolves once the frontend is gone. A launch still in flight is awaited first, so a
   * stop cannot return while a child is being spawned.
   */
  async stop(sessionId: string, options?: { preserveQueue?: boolean }): Promise<void> {
    await this.#launching.get(sessionId)?.catch(() => undefined);
    const driver = this.#drivers.get(sessionId);
    if (driver === undefined) return;
    if (options?.preserveQueue === true) this.#preserveQueueOnStop.add(sessionId);
    try {
      await driver.stop();
    } finally {
      this.#preserveQueueOnStop.delete(sessionId);
    }
  }

  /**
   * Forgets a removed session's exit state, sequence floor, and disk-backed attachments. Call
   * before deleting the `sessions` row so `chat_attachments` paths are still readable prior to
   * `ON DELETE CASCADE`.
   */
  forget(sessionId: string): void {
    this.#lastExit.delete(sessionId);
    this.#minSequenceStart.delete(sessionId);
    this.#subagents.delete(sessionId);
    this.#timelines.deleteSessionAttachments(sessionId);
  }

  /** Whether a live chat frontend is currently resident in memory for this session. */
  hasLiveFrontend(sessionId: string): boolean {
    const driver = this.#drivers.get(sessionId);
    return driver !== undefined && !driver.closed;
  }

  /** The live frontend's turn, or `null` when this session has no resident frontend. */
  liveTurn(sessionId: string): ChatTurnState | null {
    const driver = this.#drivers.get(sessionId);
    return driver === undefined || driver.closed ? null : driver.state.turn;
  }

  /** The live frontend's confirmed model, or `null` when unavailable. */
  liveModel(sessionId: string): ChatModelRef | null {
    const driver = this.#drivers.get(sessionId);
    if (driver === undefined || driver.closed || driver.state.model === null) return null;
    return { provider: driver.state.model.provider, id: driver.state.model.id };
  }

  /** All active root-scope items across all runs, flushing any live streaming deltas first. */
  allActiveItems(sessionId: string): ChatSequencedItem[] {
    const live = this.#drivers.get(sessionId);
    if (live !== undefined && !live.closed) live.timeline.flush();
    return this.#timelines.allActiveItems(sessionId);
  }

  /** The root scope generation of a session, or undefined when it has no persisted conversation. */
  rootScope(sessionId: string): ChatScopeRecord | undefined {
    return this.#timelines.getScope(sessionId);
  }

  /** Hides or publishes a privately prepared import's root scope for global search. */
  setScopePublished(sessionId: string, published: boolean): void {
    this.#timelines.setPublished(sessionId, published);
  }

  /** Creates the root scope before an import replays into it, hidden from global search. */
  beginImportScope(sessionId: string): void {
    this.#timelines.getOrCreateRootScope(sessionId);
    this.#timelines.setPublished(sessionId, false);
  }

  forkItems(input: ChatForkInput) {
    const live = this.#drivers.get(input.sessionId);
    if (live !== undefined && !live.closed) live.timeline.flush();
    const { target } = branchTarget(this.#timelines, input);
    return {
      upToSeq: target.seq,
      items: this.#timelines
        .allActiveItems(input.sessionId)
        .filter((entry) => entry.seq <= target.seq),
    };
  }

  /** Writes one item straight into a session's root scope, creating it when absent. */
  putRootItem(sessionId: string, item: ChatItem, meta?: ChatItemWriteMeta): void {
    const scope = this.#timelines.getOrCreateRootScope(sessionId);
    this.#timelines.putItem(scope.id, item, meta);
  }

  /** The full-text index over active items, with the optional project and task filters. */
  search(query: ChatSearchQuery): ChatSearchResult[] {
    return this.#timelines.search(query);
  }

  /** The session's next-turn choice, or null when none is stored. */
  selection(sessionId: string): ChatModelSelection | null {
    return this.#choices.selection(sessionId);
  }

  rewindTimeline(input: ChatRewindInput): ChatRewindOutput {
    const { sessionId } = input;
    const live = this.#drivers.get(sessionId);
    const queue = this.#choices.queue(sessionId);
    if (queue.some((entry) => entry.status === "queued"))
      throw new ChatBranchError(
        "CHAT_REWIND_QUEUE_PENDING",
        "Resolve queued messages before editing this conversation.",
      );
    if (
      (live !== undefined && !live.closed && live.state.sendBlocked != null) ||
      queue.some(
        ({ status }) =>
          status === "sending" ||
          status === "accepted" ||
          status === "uncertain" ||
          status === "boundary-unknown",
      )
    )
      throw new ChatBranchError(
        "CHAT_REWIND_DELIVERY_BLOCKED",
        "Resolve the send block before editing this conversation.",
      );
    if (live !== undefined && !live.closed) live.timeline.flush();
    const result = this.#timelines.rewindBefore(input, (ids) => {
      this.resolveAttachments(sessionId, ids);
    });
    if (live !== undefined && !live.closed) live.timeline.resetForRewind(result.epoch);
    return result;
  }

  /**
   * The handoff a fork or rewind staged on the active run. It is read before dispatch and cleared
   * only after the prompt is accepted, so a refused send keeps the summary for the retry instead
   * of silently starting the next turn without the conversation it was forked from.
   */
  pendingHandoff(sessionId: string): string | null {
    return this.#runs.active(sessionId)?.handoffMeta?.pendingHandoff ?? null;
  }

  /** Drops the staged handoff once its prompt has been accepted. */
  clearPendingHandoff(sessionId: string): void {
    const run = this.#runs.active(sessionId);
    const meta = run?.handoffMeta;
    if (run === undefined || meta === null || meta === undefined) return;
    if (meta.pendingHandoff === undefined) return;
    const rest = { ...meta };
    delete rest.pendingHandoff;
    this.#runs.markActive(run.id, rest);
  }

  /** Whether the session has any persisted active row; this gates the agent's history tool. */
  hasPersistedTimeline(sessionId: string): boolean {
    const live = this.#drivers.get(sessionId);
    if (live !== undefined && !live.closed) live.timeline.flush();
    return this.#timelines.hasPersistedItems(sessionId);
  }

  /** One on-demand read of the session's own active rows for the agent's history tool. */
  readHistoryItems(sessionId: string, query: ChatHistoryReadQuery): ChatHistoryReadResult {
    const live = this.#drivers.get(sessionId);
    if (live !== undefined && !live.closed) live.timeline.flush();
    return this.#timelines.readActiveItems(sessionId, query);
  }

  /** Persists an item (e.g. a `provider-switch` divider) into the live timeline or directly into SQLite. */
  putTimelineItem(sessionId: string, item: ChatItem, meta?: ChatItemWriteMeta): void {
    const live = this.#drivers.get(sessionId);
    if (live !== undefined && !live.closed) {
      live.timeline.put(item, meta);
      return;
    }
    const scope = this.#timelines.getOrCreateRootScope(sessionId);
    this.#timelines.putItem(scope.id, item, meta);
  }

  /** Queues a provider-switch boundary behind an active turn. */
  enqueueSwitch(
    subject: ChatSubject,
    text: string,
    target: ChatSwitchTarget,
    attachmentIds?: readonly string[],
    acceptedAt = Date.now(),
    reviewComments?: readonly ReviewCommentRecord[],
  ): Promise<string> {
    return this.#mutate(subject, async (driver) =>
      this.#turns.enqueueSwitch(
        subject.sessionId,
        driver,
        text,
        target,
        attachmentIds,
        acceptedAt,
        reviewComments,
      ),
    );
  }

  /**
   * `chat.reload`: compares the reopened driver's native history with the active segment and
   * appends only turns after the matched prefix through the live timeline. A divergence or an
   * unreadable transcript writes nothing.
   */
  async reload(subject: ChatSubject): Promise<ChatReloadOutput> {
    const driver = this.#frontend(subject);
    if (driver.state.turn === "working") throw new ChatTurnActiveError();
    if (driver.readHistory === undefined) return { status: "reloaded-no-history" };
    const native = await driver.readHistory();
    if (native === null) return { status: "reloaded-no-history" };
    const runId = this.#runs.active(subject.sessionId)?.id ?? null;
    const stored = this.#timelines.activeSegment(subject.sessionId, runId);
    const result = reconcileNativeHistory(stored, native);
    if (result.status === "diverged") return result;
    if (result.status === "unchanged") return { status: "unchanged", addedCount: 0 };
    const existing = new Set(stored.map((entry) => entry.item.id));
    let addedCount = 0;
    for (const entry of result.items) {
      // An item id already in the segment would replace a saved row instead of extending it.
      if (existing.has(entry.item.id)) continue;
      driver.timeline.put(entry.item, { runId, nativeId: entry.nativeId });
      existing.add(entry.item.id);
      addedCount += 1;
    }
    return addedCount === 0
      ? { status: "unchanged", addedCount: 0 }
      : { status: "appended", addedCount };
  }

  /** Waits for a live chat frontend's initial preparation (state/models/history) to finish. */
  async waitReady(sessionId: string): Promise<void> {
    const driver = this.#drivers.get(sessionId);
    if (driver === undefined || driver.closed) return;
    await (this.#readyPromises.get(driver) ?? driver.whenReady?.());
  }

  /**
   * `chat.history`: returns one chronological page of persisted active items for any chat session
   * (`running`, `stopped`, or `exited`) without starting a provider process.
   */
  history(subject: ChatSubject, query?: ChatHistoryQuery): ChatHistoryOutput {
    if (this.#registry[subject.kind] === undefined) {
      throw new ChatUnavailableError(`the ${subject.kind} agent has no chat driver`, "no-driver");
    }
    // Flush any throttled streaming deltas from a live frontend before reading SQLite.
    const live = this.#drivers.get(subject.sessionId);
    if (live !== undefined && !live.closed) live.timeline.flush();
    const page = this.#timelines.history(subject.sessionId, query);
    if (query?.subagentId !== undefined) return page;
    return { ...page, selection: this.#choices.selection(subject.sessionId) };
  }

  /** Stops every frontend; the server is shutting down and cleans up after itself. */
  async closeAll(): Promise<void> {
    await Promise.all([...this.#launching.values()].map((launch) => launch.catch(() => undefined)));
    await Promise.all([...this.#drivers.values()].map((driver) => driver.stop()));
  }

  /**
   * `chat.watch`: the tail snapshot and live events of a session's frontend. A mismatched `epoch`
   * or an `after` cursor outside the replay window is answered with a fresh tail snapshot.
   */
  watch(
    subject: ChatSubject,
    after: number | undefined,
    signal: AbortSignal | undefined,
    epoch?: string,
    subagentId?: string,
  ): AsyncGenerator<ChatStreamMessage> {
    const driver = this.#frontend(subject);
    if (subagentId === undefined) return driver.timeline.watch(after, signal, epoch);
    const child = this.#subagents.get(subject.sessionId)?.watch(subagentId, after, signal, epoch);
    if (child === undefined) {
      throw new ChatUnavailableError(
        "this child conversation is not live; read it with chat.history",
        "exited",
      );
    }
    return child;
  }

  /** `chat.subagents`: persisted child descriptors, with or without a live frontend. */
  subagents(subject: ChatSubject): { subagents: ChatSubagentDescriptor[] } {
    if (this.#registry[subject.kind] === undefined) {
      throw new ChatUnavailableError(`the ${subject.kind} agent has no chat driver`, "no-driver");
    }
    const live = this.#drivers.get(subject.sessionId);
    if (live !== undefined && !live.closed) live.timeline.flush();
    this.#subagents.get(subject.sessionId)?.flush();
    return {
      subagents:
        this.#subagents.get(subject.sessionId)?.list() ??
        this.#timelines.listSubagents(subject.sessionId),
    };
  }

  /**
   * Ends a working turn before its frontend is taken away, as stop and restart do: the driver is
   * sent the abort (which cancels any dialog waiting for an answer) and the turn is given the same
   * grace a stop gives to report that it ended.
   *
   * Both waits are bounded, the abort itself included: an agent that is alive but never answers would
   * otherwise park the stop inside the session queue and keep `restart`, `remove` and
   * the server's shutdown queued behind it forever. The race and the poll share one deadline, so
   * this call costs at most one grace; the stop that follows then allows its own grace for the exit
   * before it kills the group, so a child that ignores both the abort and stdin EOF costs about two
   * graces in all — bounded, which is what keeps the queue moving, not one grace exactly. A turn the
   * agent closes is written to its own session, so the conversation keeps it; a child killed
   * mid-turn may write nothing. A frontend that is idle, or none at all, is left alone. The stop that follows is
   * what removes the frontend, whatever these waits saw — they never replace it.
   */
  async abortWorking(sessionId: string): Promise<void> {
    const driver = this.#drivers.get(sessionId);
    if (driver === undefined || driver.closed || driver.state.turn !== "working") return;
    const deadline = Date.now() + this.#timeouts.exitGraceMs;
    await Promise.race([driver.abort().catch(() => undefined), delay(deadline - Date.now())]);
    while (!driver.closed && driver.state.turn === "working" && Date.now() < deadline) {
      // oxlint-disable-next-line no-await-in-loop -- waiting for the agent to say the turn ended
      await delay(25);
    }
  }

  /**
   * Before an agent starts in a terminal: a chat frontend of this session may still hold the
   * agent's session file — a server that died, or a child that outlived its kill, leaves the
   * record — and a terminal launch writes the same file. The record is honoured here too, so the one-writer rule
   * covers chat → terminal and not only chat → chat. A shell never had a chat frontend; nothing to
   * check.
   */
  async releaseWriterBeforeTerminal(sessionId: string): Promise<void> {
    await releasePreviousWriter(writerPath(this.#chatDir, sessionId), {
      waitMs: this.#writerWaitMs,
    });
  }

  /**
   * A prompt starts on the session's selection, a steer uses the running turn unchanged, and a
   * follow-up is the server's queue. A prompt whose selection cannot be applied is refused: the
   * message must not leave on some other model or level while the client believes it chose this
   * one.
   */
  send(
    subject: ChatSubject,
    text: string,
    mode: ChatSendMode,
    attachmentIds?: readonly string[],
    acceptedAt = Date.now(),
    reviewComments?: readonly ReviewCommentRecord[],
  ): Promise<string> {
    const hasReviewComments = reviewComments !== undefined && reviewComments.length > 0;
    if (
      text.trim() === "" &&
      (attachmentIds === undefined || attachmentIds.length === 0) &&
      !hasReviewComments
    ) {
      return Promise.reject(new ChatMessageEmptyError());
    }
    const attachments =
      attachmentIds === undefined
        ? undefined
        : this.resolveAttachments(subject.sessionId, attachmentIds);
    if (mode === "follow-up") {
      return this.#mutate(subject, async (driver) =>
        this.#turns.enqueue(
          subject.sessionId,
          driver,
          text,
          attachmentIds,
          acceptedAt,
          false,
          reviewComments,
        ),
      );
    }
    if (mode === "steer") {
      const driver = this.#frontend(subject);
      return Promise.resolve(
        driver.send(text, mode, undefined, attachments, acceptedAt, reviewComments).id,
      );
    }
    return this.#mutate(subject, async (driver) => {
      const pending = this.pendingHandoff(subject.sessionId);
      const id = await this.#turns.sendPrompt(
        subject.sessionId,
        driver,
        pending === null ? text : composeHandoffPrompt(pending, text),
        attachmentIds,
        acceptedAt,
        reviewComments,
      );
      if (pending !== null) this.clearPendingHandoff(subject.sessionId);
      return id;
    });
  }

  /**
   * Validates every attachment id against the session and resolves its local blob. A throw means
   * nothing was recorded and nothing is dispatched.
   */
  resolveAttachments(sessionId: string, ids: readonly string[]): ChatDispatchAttachment[] {
    if (this.#attachments === undefined) {
      throw new ChatAttachmentUnknownError(ids[0] ?? "");
    }
    return this.#attachments.resolve(sessionId, ids);
  }

  /**
   * The staged uploads a task create named, validated against the creating principal before the
   * row is written, so a wrong-owner id refuses before any worktree or task exists.
   */
  stagedAttachments(ownerId: string, ids: readonly string[]): ChatAttachmentRef[] {
    if (this.#attachments === undefined) throw new ChatAttachmentUnknownError(ids[0] ?? "");
    return this.#attachments.staged(ownerId, ids).map((record) => toAttachmentRef(record));
  }

  /** Ownership alone, claimed or not, so a retried create cannot answer for another principal. */
  assertStagedAttachmentsOwner(ownerId: string, ids: readonly string[]): void {
    if (this.#attachments === undefined) throw new ChatAttachmentUnknownError(ids[0] ?? "");
    this.#attachments.assertOwner(ownerId, ids);
  }

  /** Claims staged uploads to the new primary session before its first turn is dispatched. */
  claimStagedAttachments(ownerId: string, ids: readonly string[], sessionId: string): void {
    if (this.#attachments === undefined) throw new ChatAttachmentUnknownError(ids[0] ?? "");
    this.#attachments.claim(ownerId, ids, sessionId);
  }

  /** Copies attachment rows to a forked session and returns the fresh refs for the copied item. */
  cloneAttachments(
    sourceSessionId: string,
    targetSessionId: string,
    ids: readonly string[],
  ): ChatAttachmentRef[] {
    if (this.#attachments === undefined) {
      throw new ChatAttachmentUnknownError(ids[0] ?? "");
    }
    return this.#attachments.clone(sourceSessionId, targetSessionId, ids);
  }

  cancelQueued(subject: ChatSubject, id: string): Promise<ChatCancelQueuedOutput> {
    return this.#mutate(subject, async (driver) =>
      this.#turns.cancelQueued(subject.sessionId, driver, id),
    );
  }

  editQueued(
    subject: ChatSubject,
    id: string,
    text: string,
    attachmentIds?: readonly string[],
    expectedRevision?: number,
    reviewComments?: readonly ReviewCommentRecord[],
  ): Promise<ChatEditQueuedOutput> {
    return this.#mutate(subject, async (driver) =>
      this.#turns.editQueued(
        subject.sessionId,
        driver,
        id,
        text,
        attachmentIds,
        expectedRevision,
        reviewComments,
      ),
    );
  }

  sendQueuedNow(subject: ChatSubject, id: string): Promise<ChatSendQueuedNowOutput> {
    return this.#mutate(subject, async (driver) => {
      const registration = this.#registry[subject.kind];
      const capabilities = registration?.capabilities ?? { steer: false };
      return this.#turns.sendQueuedNow(subject.sessionId, driver, id, capabilities);
    });
  }

  async abort(subject: ChatSubject): Promise<void> {
    const driver = this.#frontend(subject);
    this.#turns.abort(subject.sessionId, driver);
    await driver.abort();
  }

  respond(subject: ChatSubject, requestId: string, value: ChatAnswer): ChatRespondOutput {
    const driver = this.#frontend(subject);
    try {
      driver.respond(requestId, value);
      const status = value === null ? "dismissed" : "answered";
      return { status, currentStatus: status };
    } catch (error) {
      if (!(error instanceof ChatRequestUnknownError)) throw error;
      const item = this.#timelines
        .allActiveItems(subject.sessionId)
        .find((entry) => entry.item.id === requestId)?.item;
      if (item?.kind === "user-request") {
        if (item.status === "expired") {
          return { status: "expired", currentStatus: "expired" };
        }
        if (item.status === "answered" || item.status === "dismissed") {
          return { status: "already-resolved", currentStatus: item.status };
        }
        return { status: "not-found", currentStatus: item.status };
      }
      return { status: "not-found" };
    }
  }

  declinePermissions(
    subject: ChatSubject,
    requestIds: readonly string[],
  ): Promise<ChatDeclinePermissionsOutput> {
    return this.#mutate(subject, async (driver) => {
      const activeItems = this.#timelines.allActiveItems(subject.sessionId);
      const requestedSet = new Set(requestIds);
      const newPendingPermissionIds: string[] = [];

      for (const { item } of activeItems) {
        if (
          item.kind === "user-request" &&
          item.status === "pending" &&
          item.category === "permission" &&
          !requestedSet.has(item.id)
        ) {
          newPendingPermissionIds.push(item.id);
        }
      }

      const declinedIds: string[] = [];
      const alreadyResolvedIds: string[] = [];
      const failedIds: { id: string; message: string }[] = [];

      for (const id of requestIds) {
        const item = activeItems.find((entry) => entry.item.id === id)?.item;
        if (item === undefined) {
          alreadyResolvedIds.push(id);
          continue;
        }
        // A question was never eligible; only a permission still waiting can be declined.
        if (item.kind !== "user-request" || item.category !== "permission") continue;
        if (item.status !== "pending") {
          alreadyResolvedIds.push(id);
          continue;
        }
        const denyValue = denyAnswerFor(item);
        try {
          driver.respond(id, denyValue);
          declinedIds.push(id);
        } catch (error) {
          if (error instanceof ChatRequestUnknownError) {
            alreadyResolvedIds.push(id);
          } else {
            failedIds.push({ id, message: messageOf(error) });
          }
        }
      }

      return { declinedIds, newPendingPermissionIds, alreadyResolvedIds, failedIds };
    });
  }

  async setModel(
    subject: ChatSubject,
    model: ChatModelRef,
    level?: string,
    variant?: ChatVariantChoice,
    expectedMemory?: ChatRememberedChoice,
  ): Promise<void> {
    await this.#mutate(subject, async (driver) => {
      const registration = this.#registry[subject.kind];
      const context = this.#turns.selectionContext(subject.sessionId, driver);
      await this.#selections.setModel(
        context,
        registration,
        subject.kind,
        model,
        level,
        variant,
        expectedMemory,
      );
      const activeRun = this.#runs.active(subject.sessionId);
      if (activeRun !== undefined) {
        this.#runs.updateModel(activeRun.id, model.id, model.provider);
      }
      this.#onModelChanged?.(subject.sessionId, model);
    });
  }

  /** Stages the composer's next-message provider target durably; it never switches by itself. */
  async stageSwitch(subject: ChatSubject, target: ChatSwitchTarget | null): Promise<void> {
    const previous = this.#choices.stagedSwitch(subject.sessionId);
    await this.#mutate(subject, async (driver) => {
      this.#turns.stageSwitch(subject.sessionId, driver, target);
      if (target !== null) this.#rememberStagedChoice(target, previous);
    });
  }

  /**
   * A staged target is an explicit model choice made before its next message: remember it now,
   * without sending. Changing only the staged target's thinking updates its model preference, not
   * the remembered model.
   */
  #rememberStagedChoice(target: ChatSwitchTarget, previous: ChatSwitchTarget | null): void {
    if (target.model === null) return;
    const scope: ChatChoiceScope = {
      kind: target.kind,
      profileId: target.profileId,
      ...(target.acpAgentId == null ? {} : { acpAgentId: target.acpAgentId }),
    };
    const sameModel =
      previous !== null &&
      previous.model !== null &&
      previous.kind === target.kind &&
      previous.profileId === target.profileId &&
      (previous.acpAgentId ?? null) === (target.acpAgentId ?? null) &&
      previous.model.provider === target.model.provider &&
      previous.model.id === target.model.id;
    if (!sameModel) {
      this.rememberModelSelection({
        kind: target.kind,
        profileId: target.profileId,
        profileRevision: target.profileRevision,
        ...(target.acpAgentId == null ? {} : { acpAgentId: target.acpAgentId }),
        model: target.model,
      });
    }
    if (target.variant !== undefined) {
      this.rememberChoice(scope, target.model, { level: null, variant: target.variant });
    } else if (target.level !== null) {
      this.rememberChoice(scope, target.model, { level: target.level, variant: null });
    }
  }

  async setReasoning(subject: ChatSubject, level: string): Promise<void> {
    await this.#mutate(subject, async (driver) => {
      const registration = this.#registry[subject.kind];
      const context = this.#turns.selectionContext(subject.sessionId, driver);
      await this.#selections.setReasoning(context, registration, subject.kind, level);
    });
  }

  #mutate<T>(subject: ChatSubject, action: (driver: ChatDriver) => Promise<T>): Promise<T> {
    const driver = this.#frontend(subject);
    let queue = this.#mutations.get(driver);
    if (!queue) {
      queue = new SerialQueue();
      this.#mutations.set(driver, queue);
    }
    return queue.run(async () => {
      if (this.#frontend(subject) !== driver)
        throw new ChatUnavailableError("the chat frontend was replaced", "exited");
      return action(driver);
    });
  }

  /** The same serial queue as a client mutation, so a boundary cannot race a send or a choice. */
  #serialize<T>(sessionId: string, driver: ChatDriver, job: () => Promise<T>): Promise<T> {
    let queue = this.#mutations.get(driver);
    if (!queue) {
      queue = new SerialQueue();
      this.#mutations.set(driver, queue);
    }
    return queue.run(async () => {
      if (this.#drivers.get(sessionId) !== driver || driver.closed)
        throw new ChatUnavailableError("the chat frontend was replaced", "exited");
      return job();
    });
  }

  /**
   * The live frontend of this subject, or the refusal `CHAT_UNAVAILABLE` carries: a terminal
   * session and an agent without a driver can never be chat (`no-driver`); a frontend that ended
   * in this run says how (`exited`); one that the server stopped, or that never ran since the
   * server started, can be started (`not-started`).
   */
  #frontend(subject: ChatSubject): ChatDriver {
    if (this.#registry[subject.kind] === undefined) {
      throw new ChatUnavailableError(`the ${subject.kind} agent has no chat driver`, "no-driver");
    }
    // A live frontend answers for its session before its stored state is consulted.
    const driver = this.#drivers.get(subject.sessionId);
    if (driver !== undefined && !driver.closed) return driver;
    const lastExit = this.#lastExit.get(subject.sessionId);
    if (lastExit !== undefined) {
      if (lastExit !== null) throw new ChatUnavailableError(lastExit, "exited");
      throw new ChatUnavailableError(
        "the chat frontend is stopped; start the session to open it again",
        "not-started",
      );
    }
    throw new ChatUnavailableError(
      subject.state === "running"
        ? "the chat frontend is not running"
        : "the chat frontend is not started; start the session to open it again",
      subject.state === "running" ? "exited" : "not-started",
    );
  }
}

/** Picks the driver's real deny/reject option for a permission request, falling back to `null`. */
function denyAnswerFor(item: ChatUserRequest): ChatAnswer {
  const destructive = item.options.find((option) => option.role === "destructive");
  if (destructive !== undefined) return destructive.value;
  const named = item.options.find((option) => {
    const normalized = option.value.toLowerCase();
    return normalized === "deny" || normalized === "reject" || normalized.startsWith("reject");
  });
  return named !== undefined ? named.value : null;
}

/** A timer that cannot keep the process alive on its own; the work it bounds can. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(1, ms)).unref());
}

function memoryScopeOf(target: ModelSelectionTarget): ChatChoiceScope {
  return {
    kind: target.kind,
    profileId: target.profileId,
    ...(target.acpAgentId == null ? {} : { acpAgentId: target.acpAgentId }),
  };
}
