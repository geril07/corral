import type {
  ChatAttachmentRef,
  ChatDriverCapabilities,
  ChatItem,
  ChatModelRef,
  ChatQueuedMessage,
  ChatQueueStatus,
  ChatSelectionIssue,
  ChatSendBlock,
  ChatSessionState,
  ChatSwitchTarget,
  ChatTurnChoice,
  ChatTurnState,
} from "@corral/protocol/chat";
import { chatVariantMessageFailure } from "@corral/protocol/chat";
import type {
  ChatCancelQueuedOutput,
  ChatEditQueuedOutput,
  ChatSendQueuedNowOutput,
} from "@corral/protocol/rpc";
import {
  sameModelRef,
  selectionKey,
  selectionOfChoice,
  turnChoice,
  type ChatChoiceStore,
} from "./chat-choices.ts";
import type {
  ChatDispatchAttachment,
  ChatDriver,
  ChatLaunchRequest,
  ChatSendReceipt,
} from "./chat-driver.ts";
import {
  ChatMessageEmptyError,
  ChatRefusalError,
  ChatUnavailableError,
  ChatVariantUnconfirmedError,
  messageOf,
} from "./chat-errors.ts";
import {
  appliedSelection,
  issueError,
  mentionOf,
  offerSignatureOf,
  type ChatSelectionManager,
  type SelectionSessionContext,
} from "./chat-selection.ts";
import type { ChatTimeline } from "./timeline.ts";
import { newId } from "../storage/ids.ts";

/**
 * One queued delivery the queue is waiting on. The receipt answers long after the pass that sent
 * it released the session queue, and a stop, an abort or a newer attempt may have ended this one in
 * between; the token is what keeps a late answer from being read as the current attempt's.
 */
interface DispatchAttempt {
  /** The queue row this attempt is for. */
  id: string;
  token: number;
  delivery: "pending" | "accepted" | "unknown";
  sawWorking: boolean;
  settled: boolean;
  nativeBoundary: "none" | "pending" | "settled" | "aborted";
  /** The driver's own whole-turn answer while `nativeBoundary` waits on it. */
  boundary: Promise<"settled" | "aborted"> | null;
  failed: boolean;
}

/**
 * What the queue holds for one live frontend beside the driver: the session's next-turn choice,
 * its durable queue, and the turn facts the boundary logic needs. Removed with the frontend.
 */
interface TurnControl extends SelectionSessionContext {
  queue: ChatQueuedMessage[];
  /** The profile revision the session launched with, when it named one. */
  profileRevision: string | null;
  /** The composer's durable staged target for the next message, if any. */
  stagedSwitch: ChatTurnChoice | null;
  /** The driver has reported a model or a list; nothing can be applied before that. */
  ready: boolean;
  /** The turn state the boundary observer last saw. */
  lastTurn: ChatTurnState;
  /** The levels and models last seen, so a fresh report re-tries a skipped choice. */
  offerSignature: string;
  /** A fresh report must also retry a choice refused during discovery. */
  offerLoading: boolean;
  /** A boundary pass is queued or running; another request coalesces into one more pass. */
  driveQueued: boolean;
  /** A boundary arrived while a pass was running; one more pass follows it. */
  driveAgain: boolean;
  /**
   * The queued entry handed to the driver whose delivery the agent has not answered yet, or null
   * when no attempt is in flight. The next entry is not handed over before this is: a turn's
   * settled boundary can arrive while the attempt that opened it is still unconfirmed, and starting
   * the next one then could run it ahead of a message that may never have reached the agent.
   */
  attempt: DispatchAttempt | null;
  /** The last token handed to an attempt; a late answer is matched against the current one. */
  attemptToken: number;
  initialPending: boolean;
  /** First-turn attachment ids, consumed by the launch prompt only. */
  initialAttachments: readonly string[];
  expectedModel: ChatModelRef | undefined;
  orderedTurnBoundaries: boolean;
  recoveryQueued: boolean;
  recoveryAgain: boolean;
  unsubscribe: () => void;
}

/**
 * What a queued provider-switch boundary did with its payload. `transferred` means the new run (or
 * its failed-run recovery record) now owns the message; `refused` means the old provider is still
 * live and the same queue row keeps the text, attachments and target for recovery.
 */
export interface ProviderSwitchResult {
  outcome: "transferred" | "refused" | "restored";
  reason?: string;
}

export interface TurnQueueOptions {
  choices: ChatChoiceStore;
  selections: ChatSelectionManager;
  boundaryWaitMs: number;
  /** Runs a boundary or recovery pass on the same serial queue as client mutations. */
  serialize: <T>(sessionId: string, driver: ChatDriver, job: () => Promise<T>) => Promise<T>;
  isCurrentDriver: (sessionId: string, driver: ChatDriver) => boolean;
  /** Resolves validated ids to local blobs at dispatch time; throws for one this session lost. */
  resolveAttachments: (sessionId: string, ids: readonly string[]) => ChatDispatchAttachment[];
  /** Invoked when a queued provider-switch boundary reaches the head of the queue. */
  onProviderSwitch?: (
    sessionId: string,
    entry: ChatQueuedMessage,
  ) => ProviderSwitchResult | void | Promise<ProviderSwitchResult | void>;
}

export interface TurnAttachOptions {
  requiresPreparationSignal: boolean;
  orderedTurnBoundaries: boolean;
}

/**
 * Server-owned durable follow-up queue, delivery receipt tracking, turn-boundary confirmation, and
 * recovery-idle checks enforcing at-most-once dispatch invariants per live frontend.
 */
export class TurnQueue {
  readonly #turns = new Map<string, TurnControl>();
  readonly #choices: ChatChoiceStore;
  readonly #selections: ChatSelectionManager;
  readonly #boundaryWaitMs: number;
  readonly #serialize: TurnQueueOptions["serialize"];
  readonly #isCurrentDriver: TurnQueueOptions["isCurrentDriver"];
  readonly #resolveAttachments: TurnQueueOptions["resolveAttachments"];
  #onProviderSwitch: TurnQueueOptions["onProviderSwitch"];

  constructor(options: TurnQueueOptions) {
    this.#choices = options.choices;
    this.#selections = options.selections;
    this.#boundaryWaitMs = options.boundaryWaitMs;
    this.#serialize = options.serialize;
    this.#isCurrentDriver = options.isCurrentDriver;
    this.#resolveAttachments = options.resolveAttachments;
    this.#onProviderSwitch = options.onProviderSwitch;
  }

  setProviderSwitchHandler(
    handler: (
      sessionId: string,
      entry: ChatQueuedMessage,
    ) => ProviderSwitchResult | Promise<ProviderSwitchResult>,
  ): void {
    this.#onProviderSwitch = handler;
  }

  /**
   * Attaches a live frontend's persisted choice and queue. The queue is published before the
   * driver's first event so a client that attaches during the rebuild sees the same server truth.
   */
  attach(
    driver: ChatDriver,
    request: ChatLaunchRequest,
    timeline: ChatTimeline,
    options: TurnAttachOptions,
  ): void {
    // `attach()` only runs when a brand-new driver process is launched or resumed (never on a
    // client `chat.watch` reconnect, which reads the existing timeline snapshot and preserves
    // `uncertain-idle` / `accepted-idle` with `sendBlocked: null`). For a freshly started driver,
    // idle has not been confirmed yet, so we conservatively revert `uncertain-idle` -> `uncertain`
    // and `accepted-idle` -> `boundary-unknown` until `#recoverIdle()` confirms idle again.
    const queue = this.#choices.queue(request.sessionId).map((entry) => {
      const status =
        entry.status === "uncertain-idle"
          ? "uncertain"
          : entry.status === "accepted-idle"
            ? "boundary-unknown"
            : entry.status;
      if (status !== entry.status)
        this.#choices.setQueueStatus(request.sessionId, entry.id, status);
      return Object.assign({}, entry, { status });
    });
    const control: TurnControl = {
      driver,
      sessionId: request.sessionId,
      scope: {
        kind: request.kind,
        profileId: request.profileId ?? null,
        ...(request.acpAgentId === undefined ? {} : { acpAgentId: request.acpAgentId }),
      },
      profileRevision: request.profileRevision ?? null,
      selection: this.#choices.selection(request.sessionId),
      selectionIssue: null,
      stagedSwitch: this.#choices.stagedSwitch(request.sessionId),
      queue,
      ready: false,
      lastTurn: driver.state.turn,
      offerSignature: offerSignatureOf(driver.state),
      offerLoading: false,
      driveQueued: false,
      driveAgain: false,
      attempt: null,
      attemptToken: 0,
      initialPending:
        request.prompt !== null ||
        (request.attachments?.length ?? 0) > 0 ||
        options.requiresPreparationSignal,
      initialAttachments: request.attachments ?? [],
      resumed: request.how === "resume",
      initialModel: request.model,
      initialProvider: request.provider,
      expectedModel: request.expectedModel,
      server: request.server,
      orderedTurnBoundaries: options.orderedTurnBoundaries,
      recoveryQueued: false,
      recoveryAgain: false,
      failedSelection: null,
      unsubscribe: () => undefined,
      publish: () => this.#publish(control),
      isBlocked: () => this.#blocked(control),
    };
    this.#turns.set(request.sessionId, control);
    // A fresh session has nothing to publish; writing the empty defaults would be an event that
    // says nothing and would move the timeline off its reserved start before the driver starts.
    if (control.selection !== null || control.queue.length > 0 || control.stagedSwitch !== null) {
      this.#publish(control);
      this.#surfaceStopped(control);
    }
    control.unsubscribe = timeline.observeState((state) => this.#observed(control, state));
  }

  /**
   * Detaches a frontend that exited. Nothing was sent after it went away, so the queue must not
   * look runnable on the next launch; persisting is enough because no watcher remains.
   */
  detach(sessionId: string, driver: ChatDriver, options?: { preserveQueue?: boolean }): void {
    const control = this.#turns.get(sessionId);
    if (control === undefined || control.driver !== driver) return;
    control.unsubscribe();
    this.#turns.delete(sessionId);
    if (options?.preserveQueue !== true) this.#haltQueue(control, { surface: false });
  }

  hasLiveControl(sessionId: string, driver: ChatDriver): boolean {
    const control = this.#turns.get(sessionId);
    return control !== undefined && control.driver === driver;
  }

  /**
   * Stores (or, with `null`, clears) the composer's provider target. It is durable and never
   * switches by itself: only the message sent with it does.
   */
  stageSwitch(sessionId: string, driver: ChatDriver, target: ChatSwitchTarget | null): void {
    const control = this.#control(sessionId, driver);
    if (target === null) this.#choices.clearStagedSwitch(sessionId);
    else this.#choices.setStagedSwitch(sessionId, target);
    control.stagedSwitch = target;
    this.#publish(control);
  }

  /**
   * Hands one queued row to a provider cutover that already passed preflight. Called from inside
   * the boundary pass, so it is not a second mutation: the row must leave before the replacement
   * frontend attaches, or that frontend would run the same switch again.
   */
  transferQueued(sessionId: string, id: string): void {
    const control = this.#turns.get(sessionId);
    if (control !== undefined) this.#removeQueued(control, id);
  }

  /**
   * Re-queues one undefined provider-switch row after the user explicitly asks to retry it. The
   * row keeps the text, attachment ids and target it captured; a still-refused target leaves it
   * undelivered again, and nothing is replayed without this call.
   */
  retryQueuedSwitch(sessionId: string, driver: ChatDriver, id: string): void {
    const control = this.#control(sessionId, driver);
    const entry = control.queue.find((candidate) => candidate.id === id);
    if (entry === undefined || entry.switchTarget === undefined || entry.status !== "undelivered")
      throw new ChatUnavailableError(
        "This queued switch is not waiting to be retried.",
        "not-started",
      );
    this.#setQueueStatus(control, entry.id, "queued");
    this.#scheduleDrive(control);
  }

  /** Restores a switch row a cutover could not start, retaining its text, files and target. */
  restoreQueuedSwitch(sessionId: string, entry: ChatQueuedMessage): void {
    const restored: ChatQueuedMessage = { ...entry, status: "undelivered" };
    const control = this.#turns.get(sessionId);
    if (control === undefined) {
      if (!this.#choices.queue(sessionId).some((candidate) => candidate.id === entry.id))
        this.#choices.enqueueFirst(sessionId, restored);
      return;
    }
    if (control.queue.some((candidate) => candidate.id === entry.id)) return;
    // It was the head switch when the cutover took it; putting it back at the head is what lets a
    // barrier hide the rows behind it and makes an explicit retry run the switch first.
    this.#choices.enqueueFirst(sessionId, restored);
    control.queue = [restored, ...control.queue];
    this.#publish(control);
  }

  selectionContext(sessionId: string, driver: ChatDriver): SelectionSessionContext {
    return this.#control(sessionId, driver);
  }

  /**
   * Dispatches an ordinary prompt on the session's selection. Must be called inside the driver's
   * mutation queue.
   */
  async sendPrompt(
    sessionId: string,
    driver: ChatDriver,
    text: string,
    attachmentIds?: readonly string[],
    acceptedAt: number | null = Date.now(),
  ): Promise<string> {
    const control = this.#control(sessionId, driver);
    if (attachmentIds !== undefined && attachmentIds.length > 0) {
      // Resolve before the queue row or a user item exists: an id this session does not own is
      // refused as a typed RPC error, not discovered after the message claims to be sent.
      this.#resolveAttachments(sessionId, attachmentIds);
    }
    if (this.#selections.hasUnknownModelWrite(control.sessionId, control.scope, control.server))
      throw new ChatUnavailableError(
        "The outcome of a model switch is unknown.",
        "turn-unconfirmed",
      );
    // A settled turn may be published before the boundary pass that releases its attempt; the
    // prompt a client sends in that window is the next turn, not a second writer.
    await this.#settleFinishedTurn(control);
    if (!this.#blocked(control) && driver.state.turn !== "working") {
      const head = control.queue.find((entry) => entry.status === "queued");
      if (head !== undefined) await this.#runQueued(control, head);
    }
    if (this.#blocked(control) || driver.state.turn === "working") throw turnUnconfirmed();
    if (control.queue.some((entry) => entry.status === "queued")) throw turnUnconfirmed();
    let issue: ChatSelectionIssue | null;
    try {
      issue = await this.#selections.applySelection(control, control.selection, {
        strict: false,
        forDispatch: true,
      });
    } catch (error) {
      if (error instanceof ChatVariantUnconfirmedError)
        this.#recordVariantRefusal(control, text, error.variant, "unconfirmed", attachmentIds);
      throw error;
    }
    // A skipped level or variant is not a reason to deliver the words on whatever the agent
    // happens to have: the user asked for this one, and the state says it cannot be applied.
    if (issue !== null) {
      if (issue.variant !== undefined)
        this.#recordVariantRefusal(control, text, issue.variant, issue.reason, attachmentIds);
      throw issueError(issue);
    }
    if (this.#blocked(control) || driver.timeline.state.turn === "working") throw turnUnconfirmed();
    // A prompt with no Corral choice runs on the native model; capturing the driver's current
    // state would send it back as Corral's own override.
    const nativeOnly = control.selection === null && control.scope.kind === "opencode";
    const entry = this.#createEntry(control, text, {
      acceptedAt,
      ...(nativeOnly ? { selection: null } : {}),
      ...(attachmentIds === undefined ? {} : { attachmentIds }),
    });
    return this.#dispatch(control, entry);
  }

  /**
   * Adds a follow-up message to the durable queue. Must be called inside the driver's mutation
   * queue.
   */
  enqueue(
    sessionId: string,
    driver: ChatDriver,
    text: string,
    attachmentIds?: readonly string[],
    acceptedAt = Date.now(),
    internal = false,
  ): string {
    const control = this.#control(sessionId, driver);
    if (attachmentIds !== undefined && attachmentIds.length > 0) {
      this.#resolveAttachments(sessionId, attachmentIds);
    }
    const followsSwitch = control.queue.some(
      (entry) => entry.status === "queued" && entry.switchTarget !== undefined,
    );
    // The queue stores the choice the message is meant to run on. A level the live driver has
    // not confirmed is not that choice, so the message is refused instead of being queued with a
    // value that would have to be substituted later. Entries queued behind a pending provider
    // switch run on the target provider rather than the current one's model.
    if (!followsSwitch && control.selectionIssue !== null) throw issueError(control.selectionIssue);
    const message: ChatQueuedMessage = {
      id: internal ? `completion:${newId()}` : `queued:${newId()}`,
      acceptedAt,
      text,
      ...(attachmentIds === undefined ? {} : { attachmentIds: [...attachmentIds] }),
      revision: 1,
      selection: followsSwitch ? null : this.#entrySelection(control),
      status: "queued",
    };
    this.#choices.enqueue(sessionId, message);
    control.queue = [...control.queue, message];
    this.#publish(control);
    // An idle frontend has no turn to wait for: this entry is the next turn and starts now.
    // A working one waits for the settled boundary.
    if (driver.state.turn !== "working") this.#scheduleDrive(control);
    return message.id;
  }

  /**
   * Queues a provider-switch boundary behind an active turn. Entries queued before it run on the
   * current provider; when this entry reaches the head at a settled boundary, the session cuts over
   * to `switchTarget` and dispatches this message with a context handoff.
   */
  enqueueSwitch(
    sessionId: string,
    driver: ChatDriver,
    text: string,
    switchTarget: ChatSwitchTarget,
    attachmentIds?: readonly string[],
    acceptedAt = Date.now(),
  ): string {
    const control = this.#control(sessionId, driver);
    if (attachmentIds !== undefined && attachmentIds.length > 0) {
      this.#resolveAttachments(sessionId, attachmentIds);
    }
    const message: ChatQueuedMessage = {
      id: `queued:${newId()}`,
      acceptedAt,
      text,
      ...(attachmentIds === undefined ? {} : { attachmentIds: [...attachmentIds] }),
      revision: 1,
      selection: null,
      switchTarget,
      status: "queued",
    };
    this.#choices.enqueue(sessionId, message);
    // The queued row now owns the target; the composer's staged copy is spent and must not be
    // applied twice. A later refusal keeps the row (and its target) recoverable.
    this.#choices.clearStagedSwitch(sessionId);
    control.stagedSwitch = null;
    control.queue = [...control.queue, message];
    this.#publish(control);
    if (driver.state.turn !== "working") this.#scheduleDrive(control);
    return message.id;
  }

  /**
   * Takes one message the server has not handed to the driver out of the durable queue. A row
   * whose attempt started may already have reached the agent, so it stays and reports `null`; a
   * steer is the driver's, not this queue, and is never addressable here.
   */
  cancelQueued(sessionId: string, driver: ChatDriver, id: string): ChatCancelQueuedOutput {
    const control = this.#control(sessionId, driver);
    const entry = control.queue.find((candidate) => candidate.id === id);
    if (entry === undefined || isInternal(entry)) return { text: null, status: "not-found" };
    if (
      (entry.status !== "queued" && entry.status !== "undelivered") ||
      control.attempt?.id === id
    ) {
      return { text: null, status: "not-queued", currentStatus: entry.status };
    }
    const attachments = this.#resolveAttachmentRefs(sessionId, entry.attachmentIds);
    this.#removeQueued(control, id);
    control.driver.timeline.remove(`chat:queue:${id}`);
    return {
      text: entry.text,
      ...(attachments === undefined ? {} : { attachments }),
      status: "canceled",
    };
  }

  /**
   * Edits one queued entry in place while preserving its queue position, `acceptedAt`, `selection`,
   * and `switchTarget`. Must be called inside the driver's mutation queue.
   */
  editQueued(
    sessionId: string,
    driver: ChatDriver,
    id: string,
    text: string,
    attachmentIds?: readonly string[],
    expectedRevision?: number,
  ): ChatEditQueuedOutput {
    const control = this.#control(sessionId, driver);
    const entry = control.queue.find((candidate) => candidate.id === id);
    if (entry === undefined || isInternal(entry))
      return { status: "unavailable", reason: "not-found" };
    if (entry.status !== "queued" || control.attempt?.id === id) {
      return { status: "unavailable", reason: "not-queued", currentStatus: entry.status };
    }
    const currentRevision = entry.revision ?? 1;
    if (expectedRevision !== undefined && currentRevision !== expectedRevision) {
      return { status: "unavailable", reason: "stale-revision", currentStatus: entry.status };
    }
    const effectiveAttachmentIds =
      attachmentIds === undefined ? entry.attachmentIds : attachmentIds;
    if (
      text.trim().length === 0 &&
      (effectiveAttachmentIds === undefined || effectiveAttachmentIds.length === 0)
    ) {
      throw new ChatMessageEmptyError();
    }
    if (attachmentIds !== undefined && attachmentIds.length > 0) {
      this.#resolveAttachments(sessionId, attachmentIds);
    }
    const updated = this.#choices.updateQueued(sessionId, id, {
      text,
      ...(attachmentIds === undefined ? {} : { attachmentIds }),
    });
    if (updated === null) return { status: "unavailable", reason: "not-found" };
    control.queue = control.queue.map((candidate) => (candidate.id === id ? updated : candidate));
    this.#publish(control);
    return { status: "updated", entry: this.#publishedEntry(sessionId, updated) };
  }

  /**
   * Dispatches one queued entry immediately: steers the active turn when compatible, or moves the
   * entry to the front and starts its own turn when idle. Must be called inside the driver's
   * mutation queue.
   */
  async sendQueuedNow(
    sessionId: string,
    driver: ChatDriver,
    id: string,
    capabilities: Pick<ChatDriverCapabilities, "steer">,
  ): Promise<ChatSendQueuedNowOutput> {
    const control = this.#control(sessionId, driver);
    const entry = control.queue.find((candidate) => candidate.id === id);
    if (entry === undefined || isInternal(entry))
      return { status: "unavailable", reason: "not-found" };
    if (entry.status !== "queued" || control.attempt?.id === id) {
      return { status: "unavailable", reason: "not-queued", currentStatus: entry.status };
    }
    if (driver.state.turn === "working") {
      if (entry.switchTarget !== undefined) {
        return {
          status: "unavailable",
          reason: "switch-cannot-steer",
          message: "A provider switch cannot be sent as a steer.",
          currentStatus: entry.status,
        };
      }
      if (!capabilities.steer) {
        return {
          status: "unavailable",
          reason: "steer-unsupported",
          message: "This agent does not support steering a running turn.",
          currentStatus: entry.status,
        };
      }
      const entrySelection = selectionOfChoice(entry.selection);
      if (entrySelection !== null) {
        const active = appliedSelection(driver);
        const activeVariant =
          driver.state.variant === undefined
            ? undefined
            : driver.state.variant === null
              ? ({ kind: "default" } as const)
              : ({ kind: "named", name: driver.state.variant } as const);
        const activeWithVariant =
          active === null
            ? null
            : { ...active, ...(activeVariant === undefined ? {} : { variant: activeVariant }) };
        if (
          activeWithVariant === null ||
          selectionKey(entrySelection) !== selectionKey(activeWithVariant)
        ) {
          return {
            status: "unavailable",
            reason: "target-mismatch",
            message:
              "Queued message targets a different model or reasoning level than the active turn.",
            currentStatus: entry.status,
          };
        }
      }
      if (this.#steerBlocked(control)) {
        return {
          status: "unavailable",
          reason: "blocked",
          message: this.#sendBlocked(control)?.message ?? "Sending is currently blocked.",
          currentStatus: entry.status,
        };
      }
      const attachments =
        entry.attachmentIds === undefined || entry.attachmentIds.length === 0
          ? undefined
          : this.#resolveAttachments(sessionId, entry.attachmentIds);
      // Atomically remove from queue before steering so a concurrent boundary cannot dispatch it twice.
      this.#removeQueued(control, id);
      try {
        driver.send(entry.text, "steer", entrySelection, attachments, entry.acceptedAt ?? null);
      } catch (error) {
        // Definite synchronous pre-dispatch failure: restore the entry at the front so nothing is lost.
        this.#choices.enqueueFirst(sessionId, entry);
        control.queue = [entry, ...control.queue];
        this.#publish(control);
        throw error;
      }
      return { status: "steered", entryId: entry.id };
    }

    await this.#settleFinishedTurn(control);
    const current = control.queue.find((candidate) => candidate.id === id);
    if (current === undefined) return { status: "unavailable", reason: "not-found" };
    if (current.status !== "queued" || control.attempt?.id === id) {
      return { status: "unavailable", reason: "not-queued", currentStatus: current.status };
    }
    if (this.#blocked(control) || driver.timeline.state.turn === "working") {
      return {
        status: "unavailable",
        reason: "blocked",
        message: this.#sendBlocked(control)?.message ?? "Sending is currently blocked.",
        currentStatus: current.status,
      };
    }
    this.#choices.moveQueuedFirst(sessionId, id);
    control.queue = [current, ...control.queue.filter((candidate) => candidate.id !== id)];
    this.#publish(control);
    await this.#runQueued(control, current);
    return { status: "sent", entryId: current.id };
  }

  /**
   * Ends the rows queued behind a refused provider switch. They were captured for the new
   * provider; releasing them on the old one would run words on an agent the user did not choose.
   * Nothing is deleted or retried, so text, files and targets stay recoverable.
   */
  #haltRowsAfter(control: TurnControl, id: string, reason?: string): void {
    const index = control.queue.findIndex((entry) => entry.id === id);
    if (index < 0) return;
    let changed = false;
    control.queue = control.queue.map((entry, position) => {
      if (position <= index || entry.status !== "queued") return entry;
      changed = true;
      this.#choices.setQueueStatus(control.sessionId, entry.id, "undelivered");
      return { ...entry, status: "undelivered" };
    });
    if (!changed) return;
    this.#publish(control);
    for (const entry of control.queue.slice(index + 1)) {
      if (entry.status === "undelivered") this.#surfaceEntry(control, entry, reason);
    }
  }

  /** Halts pending queued turns while preserving any in-flight attempt for the abort to resolve. */
  abort(sessionId: string, driver: ChatDriver): void {
    const control = this.#control(sessionId, driver);
    this.#haltQueue(control, { surface: true, preserveAttempt: true });
  }

  handleInitialPrompt(sessionId: string, text: string | null, acceptedAt = Date.now()): void {
    const control = this.#turns.get(sessionId);
    if (control === undefined || !control.initialPending) return;
    void this.#serialize(control.sessionId, control.driver, async () => {
      const attachmentIds = control.initialAttachments;
      if (attachmentIds.length > 0) this.#resolveAttachments(control.sessionId, attachmentIds);
      const withAttachments = {
        acceptedAt,
        ...(attachmentIds.length === 0 ? {} : { attachmentIds }),
      };
      await this.#recoverIdle(control);
      if (
        control.expectedModel !== undefined &&
        control.selection === null &&
        !sameModelRef(control.driver.state.model, control.expectedModel)
      ) {
        // An ACP session applies its model through `session/set_config_option`, so a launch that
        // named one is a real selection to apply before the first prompt rather than a mismatch
        // to refuse. A resume re-applies it too, so a stop before the first prompt cannot fall
        // back to the native default. Other agents name the model on their launch flag.
        if (control.scope.kind === "antigravity" || control.scope.kind === "acp") {
          control.selection = { model: control.expectedModel, level: null };
          this.#choices.setSelection(sessionId, control.selection);
          this.#publish(control);
        } else if (control.resumed) {
          // A resumed native launch keeps its own conversation; only the ACP session-config
          // path has a live model write to apply here.
        } else {
          control.initialPending = false;
          control.selection = { model: control.expectedModel, level: null };
          this.#choices.setSelection(sessionId, control.selection);
          this.#publish(control);
          if (text !== null) {
            const entry = this.#createEntry(control, text, {
              id: initialId(sessionId),
              first: true,
              ...withAttachments,
            });
            this.#setQueueStatus(control, entry.id, "undelivered");
            this.#surfaceQueued(control, entry.id, "the selected model was not confirmed");
          } else {
            this.#surfaceError(
              control,
              "chat:initial-model",
              "The selected model was not confirmed. Choose a model and thinking level before sending.",
            );
          }
          return;
        }
      }
      this.#selections.restoreInitialLevel(control);
      control.initialPending = false;
      this.#publish(control);
      if (text === null) {
        this.#scheduleDrive(control);
        return;
      }
      // Only a prompt this chat frontend already recorded is withheld. A resume alone is not
      // evidence of delivery: no entry here means the prompt never got through.
      if (control.queue.some((entry) => entry.id === initialId(sessionId))) {
        this.#surfaceError(
          control,
          "chat:initial-prompt",
          `The initial prompt was not sent again because its earlier delivery cannot be ruled out: ${text}`,
        );
        this.#scheduleDrive(control);
        return;
      }
      if (control.scope.kind === "opencode") {
        // A newly configured native launch is not a Chat model choice. Capturing the reported
        // native model as one would make dispatch depend on a catalog and could overwrite a later
        // native variant. Stored selections and explicit launch choices still require validation.
        const nativeLaunch =
          !control.resumed && control.expectedModel === undefined && control.selection === null;
        this.#createEntry(control, text, {
          id: initialId(sessionId),
          first: true,
          ...(nativeLaunch ? { selection: null } : {}),
          ...withAttachments,
        });
        this.#publish(control);
        this.#scheduleDrive(control);
        return;
      }
      if (this.#blocked(control) || control.driver.state.turn === "working") {
        this.#surfaceError(
          control,
          "chat:initial-prompt",
          `The initial prompt was not sent because an earlier turn is unconfirmed: ${text}`,
        );
        return;
      }
      const issue = await this.#selections.applySelection(control, control.selection, {
        strict: false,
        forDispatch: true,
      });
      if (issue !== null) throw issueError(issue);
      if (this.#blocked(control) || control.driver.timeline.state.turn === "working")
        throw turnUnconfirmed();
      this.#dispatch(
        control,
        this.#createEntry(control, text, { id: initialId(sessionId), ...withAttachments }),
      );
    }).catch((error: unknown) => {
      this.#surfaceError(
        control,
        "chat:initial-prompt",
        `The initial prompt was not sent: ${text} (${messageOf(error)})`,
      );
    });
  }

  scheduleRecovery(sessionId: string): void {
    const control = this.#turns.get(sessionId);
    if (control === undefined || !control.resumed || control.driver.recoverIdle === undefined)
      return;
    if (control.recoveryQueued) {
      control.recoveryAgain = true;
      return;
    }
    control.recoveryQueued = true;
    void this.#serialize(control.sessionId, control.driver, async () => {
      await this.#recoverIdle(control);
      if (!control.initialPending) this.#scheduleDrive(control);
    })
      .catch(() => undefined)
      .finally(() => {
        control.recoveryQueued = false;
        if (!control.recoveryAgain) return;
        control.recoveryAgain = false;
        this.scheduleRecovery(sessionId);
      });
  }

  #control(sessionId: string, driver: ChatDriver): TurnControl {
    const control = this.#turns.get(sessionId);
    if (control === undefined || control.driver !== driver)
      throw new ChatUnavailableError("the chat frontend was replaced", "exited");
    return control;
  }

  /**
   * Writes the server-owned part of the state. The driver's own `model`/`reasoning` stay its
   * confirmed facts; this is only the later-turn choice and the queue. A closed timeline takes no
   * more events: the frontend is gone and the next launch publishes from the store.
   */
  #publish(control: TurnControl): void {
    if (control.driver.timeline.closed) return;
    control.driver.timeline.setState({
      selection: control.selection,
      selectionIssue: control.selectionIssue,
      stagedSwitch: control.stagedSwitch,
      queue: control.queue
        .filter((entry) => entry.status !== "completed" && !isInternal(entry))
        .map((entry) => this.#publishedEntry(control.sessionId, entry)),
      sendBlocked: this.#sendBlocked(control),
      followUp: control.queue
        .filter((entry) => entry.status === "queued" && !isInternal(entry))
        .map((entry) => entry.text),
    });
  }

  #publishedEntry(sessionId: string, entry: ChatQueuedMessage): ChatQueuedMessage {
    const attachments = this.#resolveAttachmentRefs(sessionId, entry.attachmentIds);
    const surfaced =
      entry.status === "undelivered" ||
      entry.status === "uncertain" ||
      entry.status === "boundary-unknown" ||
      entry.status === "boundary-unverified" ||
      entry.status === "uncertain-idle" ||
      entry.status === "accepted-idle";
    return {
      ...entry,
      revision: entry.revision ?? 1,
      ...(attachments === undefined ? {} : { attachments }),
      ...(surfaced ? { itemId: `chat:queue:${entry.id}` } : {}),
    };
  }

  #resolveAttachmentRefs(
    sessionId: string,
    ids: readonly string[] | undefined,
  ): ChatAttachmentRef[] | undefined {
    if (ids === undefined || ids.length === 0) return undefined;
    try {
      const resolved = this.#resolveAttachments(sessionId, ids);
      if (resolved.length === 0) return undefined;
      return resolved.map((attachment) => ({
        id: attachment.id,
        mimeType: attachment.mimeType,
        ...(attachment.filename === undefined ? {} : { filename: attachment.filename }),
        byteSize: attachment.byteSize,
      }));
    } catch {
      return undefined;
    }
  }

  /**
   * The turn boundary. A settled turn is the only one that runs the queue; a stopped, aborted or
   * failed turn leaves its queued messages unsent, because the turn they were waiting for is not
   * the one that would have run them. The driver's first model report is the other moment: it is
   * when the stored selection can be applied and when messages a previous run left unsent are
   * shown.
   */
  #observed(control: TurnControl, state: ChatSessionState): void {
    const previous = control.lastTurn;
    control.lastTurn = state.turn;
    const attempt = control.attempt;
    if (attempt !== null) {
      if (state.turn === "error") attempt.failed = true;
      if (state.turn === "working") attempt.sawWorking = true;
      if (attempt.sawWorking && previous === "working" && state.turn === "settled") {
        attempt.settled = true;
      }
    }
    if (!control.ready && (state.models.length > 0 || state.model !== null)) {
      control.ready = true;
      if (state.turn !== "working") this.#scheduleDrive(control);
    }
    // Loading is not a new offer: counting it would make selection validation start another
    // refresh indefinitely. A completed refresh still retries a choice refused while it loaded.
    if (state.modelsStatus === "loading" || state.reasoningStatus === "loading") {
      control.offerLoading = true;
    } else {
      const offer = offerSignatureOf(state);
      const retryUnconfirmed =
        control.offerLoading && control.selectionIssue?.reason === "unconfirmed";
      control.offerLoading = false;
      if (offer !== control.offerSignature || retryUnconfirmed) {
        control.offerSignature = offer;
        control.failedSelection = null;
        if (control.ready && state.turn !== "working") this.#scheduleDrive(control);
      }
    }
    if (previous !== "working" || state.turn === "working") return;
    if (state.turn === "settled") this.#scheduleDrive(control);
    else if (attempt?.nativeBoundary !== "pending") this.#haltQueue(control, { surface: true });
  }

  #scheduleDrive(control: TurnControl): void {
    if (control.driveQueued) {
      control.driveAgain = true;
      return;
    }
    control.driveQueued = true;
    void this.#serialize(control.sessionId, control.driver, () => this.#drive(control))
      .catch((error: unknown) => {
        if (control.driver.closed) return;
        this.#surfaceError(
          control,
          "chat:selection",
          `The next turn could not start: ${messageOf(error)}`,
        );
      })
      .finally(() => {
        control.driveQueued = false;
        if (!control.driveAgain) return;
        control.driveAgain = false;
        this.#scheduleDrive(control);
      });
  }

  /** A receipt and a turn boundary are independent: neither alone releases a later turn. */
  async #drive(control: TurnControl): Promise<void> {
    const driver = control.driver;
    this.#releaseBoundaryAttempt(control);
    if (driver.closed || driver.state.turn === "working" || this.#blocked(control)) return;
    const head = control.queue.find((entry) => entry.status === "queued");
    if (head !== undefined) {
      await this.#runQueued(control, head);
      return;
    }
    const selection = control.selection;
    if (selection === null) return;
    const key = selectionKey(selection);
    if (control.failedSelection === key) return;
    try {
      const issue = await this.#selections.applySelection(control, selection, { strict: false });
      if (issue === null) {
        control.failedSelection = null;
        return;
      }
      // Nothing is sent at a boundary with no message; the state carries the reason and a send
      // refuses until the level is chosen again or a fresh report offers it.
      control.failedSelection = key;
    } catch (error) {
      control.failedSelection = key;
      if (driver.closed) return;
      this.#surfaceError(
        control,
        "chat:selection",
        `The selected model or thinking level could not be applied: ${messageOf(error)}`,
      );
    }
  }

  /**
   * The turn a driver has reported settled, released before a prompt is judged. The timeline
   * publishes `settled` when the agent says it is done, which can precede the driver's own
   * whole-turn answer, and the attempt that opened the turn is released only once that answer
   * names the boundary. A prompt sent in between would see the finished turn's attempt and be
   * refused as a second writer. Only an accepted receipt is waited on: an unconfirmed delivery is
   * not something a later prompt may assume away. The wait is bounded, so a boundary that never
   * answers leaves the attempt in place and the caller's refusal stands. An entry queued before
   * this prompt starts first, which then refuses this prompt as the second writer.
   */
  async #settleFinishedTurn(control: TurnControl): Promise<void> {
    const attempt = control.attempt;
    if (attempt === null || attempt.delivery !== "accepted") return;
    if (control.driver.state.turn === "working") return;
    if (attempt.nativeBoundary === "pending" && attempt.boundary !== null)
      await Promise.race([attempt.boundary, delay(this.#boundaryWaitMs)]);
    if (!this.#releaseBoundaryAttempt(control)) return;
    if (this.#blocked(control) || control.driver.timeline.state.turn === "working") return;
    const head = control.queue.find((entry) => entry.status === "queued");
    if (head === undefined) return;
    try {
      await this.#runQueued(control, head);
    } catch {
      // The queued message's own failure is surfaced by `#dispatch`; this prompt is then judged
      // on the queue as it stands.
    }
  }

  /**
   * Ends the attempt a turn boundary proves is finished, and says whether it did. `false` means
   * the evidence is not there yet: the receipt is unconfirmed, or the driver's whole-turn answer
   * has not arrived, and its message may still be the writer of a turn that is not over.
   */
  #releaseBoundaryAttempt(control: TurnControl): boolean {
    const attempt = control.attempt;
    if (
      attempt === null ||
      attempt.delivery !== "accepted" ||
      !(
        (control.orderedTurnBoundaries && attempt.settled) ||
        attempt.nativeBoundary === "settled" ||
        attempt.nativeBoundary === "aborted"
      )
    )
      return false;
    this.#settleAttempt(control, attempt);
    if (attempt.id === initialId(control.sessionId))
      this.#setQueueStatus(control, attempt.id, "completed");
    else this.#removeQueued(control, attempt.id);
    if (attempt.nativeBoundary === "aborted" || attempt.failed)
      this.#haltQueue(control, { surface: true });
    return true;
  }

  async #runQueued(control: TurnControl, entry: ChatQueuedMessage): Promise<void> {
    if (entry.switchTarget !== undefined) {
      let result: ProviderSwitchResult;
      try {
        result = (await this.#onProviderSwitch?.(control.sessionId, entry)) ?? {
          outcome: "transferred",
        };
      } catch (error) {
        result = { outcome: "refused", reason: messageOf(error) };
      }
      if (result.outcome === "refused" || result.outcome === "restored") {
        // The old provider is untouched and the row still owns the text, files and target; only a
        // later explicit send retries it. Every later row was queued for the new provider, so it
        // must not run on the old one while the switch is refused.
        this.#setQueueStatus(control, entry.id, "undelivered");
        this.#haltRowsAfter(control, entry.id, result.reason);
        this.#surfaceQueued(control, entry.id, result.reason);
        return;
      }
      // The new run, or its failed-run recovery record, now owns the payload. Removing the row is
      // the single handoff; the message is never dispatched a second time from here.
      this.#removeQueued(control, entry.id);
      // A queued switch replaced the frontend, so the refusal item lives in the old timeline while
      // clients now watch the replacement. Retire it through whichever control is current.
      const current = this.#turns.get(control.sessionId) ?? control;
      current.driver.timeline.remove(`chat:queue:${entry.id}`);
      return;
    }
    const driver = control.driver;
    const selection = selectionOfChoice(entry.selection);
    let issue: ChatSelectionIssue | null;
    try {
      issue = await this.#selections.applySelection(control, selection, {
        strict: false,
        forDispatch: true,
      });
    } catch (error) {
      this.#setQueueStatus(control, entry.id, "undelivered");
      this.#haltQueue(control, {
        surface: true,
        reason: `the queued turn could not start: ${messageOf(error)}`,
      });
      this.#surfaceQueued(
        control,
        entry.id,
        `the queued turn could not start: ${messageOf(error)}`,
      );
      if (error instanceof ChatVariantUnconfirmedError)
        this.#surfaceVariantFailure(control, entry.id, error.variant, "unconfirmed");
      return;
    }
    if (issue !== null) {
      // The captured level is part of what the user queued; substituting another one would run
      // words they did not choose on it.
      this.#setQueueStatus(control, entry.id, "undelivered");
      this.#haltQueue(control, { surface: true, reason: mentionOf(issue) });
      this.#surfaceQueued(control, entry.id, mentionOf(issue));
      if (issue.variant !== undefined)
        this.#surfaceVariantFailure(control, entry.id, issue.variant, issue.reason);
      return;
    }
    if (this.#blocked(control) || driver.state.turn === "working") return;
    if (driver.closed || !this.#isCurrentDriver(control.sessionId, driver)) {
      // The send was never attempted, so this is not an uncertain delivery.
      this.#setQueueStatus(control, entry.id, "undelivered");
      return;
    }
    this.#dispatch(control, entry);
  }

  #dispatch(control: TurnControl, entry: ChatQueuedMessage): string {
    const driver = control.driver;
    this.#setQueueStatus(control, entry.id, "sending");
    const attempt: DispatchAttempt = {
      id: entry.id,
      token: ++control.attemptToken,
      delivery: "pending",
      sawWorking: false,
      settled: false,
      nativeBoundary: "none",
      boundary: null,
      failed: false,
    };
    control.attempt = attempt;
    this.#publish(control);
    // The guard must exist before `send`: some drivers report working synchronously.
    let receipt: ChatSendReceipt;
    const clearInternal = isInternal(entry)
      ? driver.timeline.expectInternalPrompt(entry.text)
      : undefined;
    try {
      const attachments =
        entry.attachmentIds === undefined || entry.attachmentIds.length === 0
          ? undefined
          : this.#resolveAttachments(control.sessionId, entry.attachmentIds);
      receipt = driver.send(
        entry.text,
        "prompt",
        selectionOfChoice(entry.selection),
        attachments,
        entry.acceptedAt ?? null,
      );
      if (clearInternal) void receipt.outcome.then(clearInternal, clearInternal);
    } catch (error) {
      clearInternal?.();
      this.#settleAttempt(control, attempt);
      this.#setQueueStatus(control, entry.id, "undelivered");
      this.#surfaceQueued(control, entry.id, `the message could not be sent: ${messageOf(error)}`);
      // Certainly unsent, so the entries behind it are still runnable.
      if (!driver.closed) this.#scheduleDrive(control);
      throw error;
    }
    if (receipt.boundary !== undefined) {
      attempt.nativeBoundary = "pending";
      attempt.boundary = receipt.boundary;
      void receipt.boundary.then((boundary) => {
        if (this.#turns.get(control.sessionId) !== control || control.attempt !== attempt) return;
        // A correlated native boundary names this prompt and proves delivery even if its transport
        // receipt was lost. Never infer the same from an uncorrelated session state.
        if (attempt.delivery === "unknown") {
          attempt.delivery = "accepted";
          this.#setQueueStatus(control, attempt.id, "accepted");
          control.driver.timeline.put({
            kind: "notice",
            id: `chat:queue:${attempt.id}`,
            text: "The agent later confirmed this message and its turn boundary.",
          });
        }
        attempt.nativeBoundary = boundary;
        this.#scheduleDrive(control);
      });
    }
    // Waiting here would prevent a steer or a later selection from reaching the service.
    void receipt.outcome.then(
      (failure) => {
        if (
          failure instanceof ChatRefusalError &&
          this.#turns.get(control.sessionId) !== control &&
          this.#choices
            .queue(control.sessionId)
            .some((candidate) => candidate.id === attempt.id && candidate.status === "uncertain")
        ) {
          const current = this.#turns.get(control.sessionId);
          if (current === undefined)
            this.#choices.setQueueStatus(control.sessionId, attempt.id, "undelivered");
          else this.#setQueueStatus(current, attempt.id, "undelivered");
        }
        this.#queuedOutcome(control, attempt, failure);
      },
      (error: unknown) => {
        this.#queuedOutcome(
          control,
          attempt,
          error instanceof Error ? error : new Error("The message outcome is unknown."),
        );
      },
    );
    return receipt.id;
  }

  /**
   * Ends the attempt if it is still the current one, and says whether it was. A receipt carries its
   * own attempt, not only a row id: an answer for an attempt a stop, an abort or a newer dispatch
   * already ended must leave the newer attempt's guard alone.
   */
  #settleAttempt(control: TurnControl, attempt: DispatchAttempt): boolean {
    if (control.attempt?.token !== attempt.token) return false;
    control.attempt = null;
    this.#publish(control);
    return true;
  }

  /**
   * Applies one queued attempt's delivery outcome after the pass that sent it released the queue.
   * An attempt a stop, abort or exit already ended keeps its status: a late answer cannot turn an
   * uncertain attempt into a sent one, nor surface a second failure beside the one already shown.
   */
  #queuedOutcome(control: TurnControl, attempt: DispatchAttempt, failure: Error | null): void {
    if (this.#turns.get(control.sessionId) !== control) return;
    if (control.attempt?.token !== attempt.token) return;
    const entry = control.queue.find((candidate) => candidate.id === attempt.id);
    if (entry === undefined || entry.status !== "sending") return;
    if (failure === null) {
      // The driver reported the agent took the message. That is at-most-once from Corral's side: a
      // crash after this point cannot be told apart from a turn the agent ran, so it is never
      // resent.
      attempt.delivery = "accepted";
      const status =
        control.orderedTurnBoundaries || attempt.nativeBoundary !== "none"
          ? "accepted"
          : "boundary-unverified";
      this.#setQueueStatus(control, attempt.id, status);
      if (status === "boundary-unverified") this.#surfaceQueued(control, attempt.id);
      if (!control.driver.closed) this.#scheduleDrive(control);
      return;
    }
    if (attempt.nativeBoundary === "settled" || attempt.nativeBoundary === "aborted") {
      attempt.delivery = "accepted";
      this.#setQueueStatus(control, attempt.id, "accepted");
      if (!control.driver.closed) this.#scheduleDrive(control);
      return;
    }
    // A typed refusal is the agent saying no; anything else may already have reached it. Neither
    // is resent, and the text stays in the queue.
    const status: ChatQueueStatus =
      failure instanceof ChatRefusalError ? "undelivered" : "uncertain";
    if (status === "undelivered") this.#settleAttempt(control, attempt);
    else attempt.delivery = "unknown";
    this.#setQueueStatus(control, attempt.id, status);
    this.#surfaceQueued(control, attempt.id, `the message was not accepted: ${messageOf(failure)}`);
    if (status === "undelivered" && !control.driver.closed) this.#scheduleDrive(control);
  }

  #blocked(control: TurnControl): boolean {
    return (
      control.initialPending ||
      control.attempt !== null ||
      this.#selections.hasUnknownModelWrite(control.sessionId, control.scope, control.server) ||
      control.queue.some(
        (entry) =>
          entry.status === "uncertain" ||
          entry.status === "boundary-unknown" ||
          entry.status === "boundary-unverified",
      )
    );
  }

  #steerBlocked(control: TurnControl): boolean {
    return (
      control.initialPending ||
      this.#selections.hasUnknownModelWrite(control.sessionId, control.scope, control.server) ||
      control.queue.some(
        (entry) =>
          entry.status === "uncertain" ||
          entry.status === "boundary-unknown" ||
          entry.status === "boundary-unverified",
      )
    );
  }

  /**
   * Computes the explicit send-block state published on `ChatSessionState.sendBlocked`.
   * Strictly mirrors `#blocked(control)` plus `selectionIssue` (`uncertain-idle` and
   * `accepted-idle` are not blocking per scenario 014).
   */
  #sendBlocked(control: TurnControl): ChatSendBlock | null {
    if (control.initialPending) {
      return {
        reason: "initial-pending",
        message: "The session is still preparing its initial turn.",
      };
    }
    if (control.attempt !== null) {
      const entry = control.queue.find((candidate) => candidate.id === control.attempt?.id);
      return {
        reason: "dispatching",
        message: "A message is currently being delivered.",
        queueId: control.attempt.id,
        ...(entry === undefined ? {} : { itemId: `chat:queue:${entry.id}` }),
      };
    }
    if (this.#selections.hasUnknownModelWrite(control.sessionId, control.scope, control.server)) {
      return {
        reason: "model-pending",
        message: "The outcome of a model switch is unknown.",
      };
    }
    const uncertain = control.queue.find((entry) => entry.status === "uncertain");
    if (uncertain !== undefined) {
      return {
        reason: "delivery-uncertain",
        message: "A previous message may have reached the agent and its outcome is unknown.",
        queueId: uncertain.id,
        itemId: `chat:queue:${uncertain.id}`,
      };
    }
    const boundary = control.queue.find(
      (entry) => entry.status === "boundary-unknown" || entry.status === "boundary-unverified",
    );
    if (boundary !== undefined) {
      return {
        reason: "boundary-unknown",
        message: "A previous turn boundary could not be confirmed.",
        queueId: boundary.id,
        itemId: `chat:queue:${boundary.id}`,
      };
    }
    if (control.selectionIssue !== null) {
      return {
        reason: "selection-issue",
        message: mentionOf(control.selectionIssue),
      };
    }
    return null;
  }

  /**
   * What a new prompt or queued row captures: the complete session choice, or the model the live
   * frontend confirmed with the session's agent/profile identity.
   */
  #entrySelection(control: TurnControl): ChatTurnChoice | null {
    if (control.selection !== null)
      return turnChoice(control.scope, control.selection, control.profileRevision);
    const applied = appliedSelection(control.driver);
    return applied === null ? null : turnChoice(control.scope, applied, control.profileRevision);
  }

  // Persist before dispatch, but let the caller publish the first actionable state. Publishing
  // an immediate prompt as queued would briefly insert a follow-up above the composer.
  #createEntry(
    control: TurnControl,
    text: string,
    options: {
      id?: string;
      acceptedAt?: number | null;
      first?: boolean;
      selection?: ChatTurnChoice | null;
      status?: "queued" | "undelivered";
      attachmentIds?: readonly string[];
    } = {},
  ): ChatQueuedMessage {
    const entry: ChatQueuedMessage = {
      id: options.id ?? `queued:${newId()}`,
      ...(options.acceptedAt === null ? {} : { acceptedAt: options.acceptedAt ?? Date.now() }),
      text,
      ...(options.attachmentIds === undefined ? {} : { attachmentIds: [...options.attachmentIds] }),
      revision: 1,
      selection:
        options.selection === undefined ? this.#entrySelection(control) : options.selection,
      status: options.status ?? "queued",
    };
    if (options.first === true) this.#choices.enqueueFirst(control.sessionId, entry);
    else this.#choices.enqueue(control.sessionId, entry);
    control.queue = options.first === true ? [entry, ...control.queue] : [...control.queue, entry];
    return entry;
  }

  async #recoverIdle(control: TurnControl): Promise<void> {
    if (
      !control.resumed ||
      control.attempt !== null ||
      control.driver.recoverIdle === undefined ||
      !control.queue.some(
        (entry) =>
          entry.status === "uncertain" ||
          entry.status === "boundary-unknown" ||
          entry.status === "boundary-unverified",
      ) ||
      !(await control.driver.recoverIdle()) ||
      control.driver.closed
    )
      return;
    for (const entry of control.queue) {
      if (entry.status === "uncertain") this.#setQueueStatus(control, entry.id, "uncertain-idle");
      else if (entry.status === "boundary-unknown" || entry.status === "boundary-unverified")
        this.#setQueueStatus(control, entry.id, "accepted-idle");
      else continue;
      this.#surfaceQueued(control, entry.id);
    }
  }

  #setQueueStatus(control: TurnControl, id: string, status: ChatQueueStatus): void {
    this.#choices.setQueueStatus(control.sessionId, id, status);
    control.queue = control.queue.map((entry) => (entry.id === id ? { ...entry, status } : entry));
    this.#publish(control);
  }

  #removeQueued(control: TurnControl, id: string): void {
    this.#choices.removeQueued(control.sessionId, id);
    control.queue = control.queue.filter((entry) => entry.id !== id);
    this.#publish(control);
  }

  /**
   * Ends every queued turn this frontend will not run: a stop, an abort, a failed turn, or a queue
   * entry whose model or level could not be applied. Nothing is deleted, so the text and its
   * captured selection survive for the user; nothing is retried, so a duplicate send cannot happen.
   * A `sending` entry is one whose attempt already left the server, so it becomes `uncertain`.
   */
  #haltQueue(
    control: TurnControl,
    options: { surface: boolean; reason?: string; preserveAttempt?: boolean },
  ): void {
    // Whatever attempt was in flight is ended by this halt: its answer, arriving later, belongs to
    // an attempt the queue no longer waits on and must not release a newer one.
    const preserved = options.preserveAttempt ? control.attempt?.id : undefined;
    if (!options.preserveAttempt) control.attempt = null;
    const halted = control.queue.filter(
      (entry) =>
        entry.id !== preserved &&
        (entry.status === "queued" || entry.status === "sending" || entry.status === "accepted"),
    );
    if (halted.length === 0) return;
    control.queue = control.queue.map((entry) => {
      if (entry.id === preserved) return entry;
      if (entry.status === "queued") return { ...entry, status: "undelivered" };
      if (entry.status === "sending") return { ...entry, status: "uncertain" };
      if (entry.status === "accepted") return { ...entry, status: "boundary-unknown" };
      return entry;
    });
    for (const entry of control.queue) {
      if (!halted.some((pending) => pending.id === entry.id)) continue;
      this.#choices.setQueueStatus(control.sessionId, entry.id, entry.status);
    }
    this.#publish(control);
    if (!options.surface) return;
    for (const entry of control.queue) {
      if (halted.some((pending) => pending.id === entry.id))
        this.#surfaceEntry(control, entry, options.reason);
    }
  }

  /** A message a previous run left unsent is shown once the rebuilt transcript is there. */
  #surfaceStopped(control: TurnControl): void {
    for (const entry of control.queue) {
      if (
        entry.status === "undelivered" ||
        entry.status === "uncertain" ||
        entry.status === "boundary-unknown" ||
        entry.status === "boundary-unverified" ||
        entry.status === "uncertain-idle" ||
        entry.status === "accepted-idle"
      )
        this.#surfaceEntry(control, entry);
    }
  }

  /** Surfaces one queue entry by id, after a status change that the caller already made. */
  #surfaceQueued(control: TurnControl, id: string, reason?: string): void {
    const entry = control.queue.find((candidate) => candidate.id === id);
    if (entry !== undefined) this.#surfaceEntry(control, entry, reason);
  }

  #surfaceVariantFailure(
    control: TurnControl,
    id: string,
    variant: string,
    reason: "unconfirmed" | "unavailable",
  ): void {
    if (control.driver.timeline.closed) return;
    control.driver.timeline.put({
      kind: "error",
      id: `chat:queue:${id}`,
      text: chatVariantMessageFailure(variant, reason),
    });
  }

  #recordVariantRefusal(
    control: TurnControl,
    text: string,
    variant: string,
    reason: "unconfirmed" | "unavailable",
    attachmentIds?: readonly string[],
  ): void {
    const selection = control.selection;
    if (
      control.scope.kind !== "opencode" ||
      selection?.variant?.kind !== "named" ||
      selection.variant.name !== variant ||
      control.driver.closed ||
      !this.#isCurrentDriver(control.sessionId, control.driver)
    )
      return;
    const entry = this.#createEntry(control, text, {
      selection: this.#entrySelection(control),
      status: "undelivered",
      ...(attachmentIds === undefined ? {} : { attachmentIds }),
    });
    this.#publish(control);
    this.#surfaceVariantFailure(control, entry.id, variant, reason);
  }

  #surfaceEntry(control: TurnControl, entry: ChatQueuedMessage, reason?: string): void {
    if (control.driver.timeline.closed) return;
    if (isInternal(entry)) return;
    const recovery =
      control.scope.kind === "pi"
        ? " Stop and restart this session to check the reopened agent; this interrupts running work."
        : "";
    const text =
      entry.status === "uncertain"
        ? `This message may have reached the agent and was not sent again. Later turns are paused because its outcome is unknown.${recovery} ${entry.text}`
        : entry.status === "uncertain-idle"
          ? `The reopened agent reported idle. This message may have reached it and was not sent again; its outcome is unknown, and work it started may still have effects: ${entry.text}`
          : entry.status === "accepted-idle"
            ? `The reopened agent reported idle. This message was accepted, but how its earlier turn ended is unknown; work it started may still have effects: ${entry.text}`
            : entry.status === "boundary-unknown"
              ? `This message was accepted, but its turn boundary is unknown. Later turns are paused.${recovery} ${entry.text}`
              : entry.status === "boundary-unverified"
                ? `This message was accepted, but this agent's turn boundary cannot currently be confirmed. Later turns are paused.${recovery} ${entry.text}`
                : `This queued message was not sent: ${entry.text}${reason === undefined ? "" : ` (${reason})`}`;
    control.driver.timeline.put({ kind: "error", id: `chat:queue:${entry.id}`, text });
  }

  #surfaceError(control: TurnControl, id: string, text: string): void {
    if (control.driver.timeline.closed) return;
    control.driver.timeline.put({ kind: "error", id, text } satisfies ChatItem);
  }
}

/** A timer that cannot keep the process alive on its own; the work it bounds can. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(1, ms)).unref());
}

function turnUnconfirmed(): ChatUnavailableError {
  return new ChatUnavailableError(
    "A previous turn may still be running or a native terminal is attached. Later turns are paused until the boundary can be confirmed.",
    "turn-unconfirmed",
  );
}

function initialId(sessionId: string): string {
  return `initial:${sessionId}`;
}

// The queue id survives SQLite recovery without relying on user-controlled message content.
function isInternal(entry: ChatQueuedMessage): boolean {
  return entry.id.startsWith("completion:");
}
