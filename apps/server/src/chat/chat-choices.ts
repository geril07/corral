import type {
  ChatModelRef,
  ChatModelSelection,
  ChatQueuedMessage,
  ChatQueueStatus,
  ChatRememberedChoice,
  ChatTurnChoice,
  ChatVariantChoice,
} from "@corral/protocol/chat";
import type { ReviewCommentRecord } from "@corral/protocol/composer-context";
import type { AgentKind } from "@corral/protocol/config";
import { modelKey, modelScopeKey, type ModelSelectionTarget } from "@corral/protocol/models";

/**
 * The agent instance a session runs. A thinking choice is remembered per agent, profile, ACP
 * entry, provider and model, so choosing a model in one profile never reuses another profile's
 * level.
 */
export interface ChatChoiceScope {
  kind: AgentKind;
  profileId: string | null;
  /** Which configured `acpAgents.<id>` entry this scope names; absent for every built-in. */
  acpAgentId?: string | null;
}

/**
 * The durable key of a thinking-memory scope. Built-in and profile scopes keep the protocol's
 * `modelScopeKey` spelling; a configured ACP entry adds its own id so two entries never share a
 * model's preference.
 */
export function choiceScopeKey(scope: ChatChoiceScope): string {
  const base = modelScopeKey({ kind: scope.kind, profileId: scope.profileId });
  return scope.acpAgentId == null || scope.acpAgentId === ""
    ? base
    : `${base}#acp:${scope.acpAgentId}`;
}

/**
 * The chat choices the server owns rather than a driver: the selection each session keeps, the
 * level last explicitly chosen for a model, and the queue of later turns. It is kept apart from
 * the launch snapshot, which stays the immutable record of how the conversation was opened.
 */
export interface ChatChoiceStore {
  /** The session's next-turn selection, or `null` when it has none. */
  selection(sessionId: string): ChatModelSelection | null;
  setSelection(sessionId: string, selection: ChatModelSelection): void;
  clearSelection(sessionId: string): void;
  /** The level last explicitly chosen and confirmed for this scope and model, or `null`. */
  rememberedLevel(scope: ChatChoiceScope, model: ChatModelRef): string | null;
  /** Records an explicit level; confirmed for pi, Claude and OpenCode. */
  rememberLevel(scope: ChatChoiceScope, model: ChatModelRef, level: string): void;
  /** The OpenCode variant last explicitly chosen and confirmed for this scope and model. */
  rememberedVariant(scope: ChatChoiceScope, model: ChatModelRef): ChatVariantChoice | null;
  /** Records an explicit variant the native OpenCode session confirmed. */
  rememberVariant(scope: ChatChoiceScope, model: ChatModelRef, variant: ChatVariantChoice): void;
  /** Both remembered forms for a model; at most one is set for a given agent. */
  rememberedChoice(scope: ChatChoiceScope, model: ChatModelRef): ChatRememberedChoice;
  /** Explicitly selects the native default, replacing any remembered level or variant. */
  clearRememberedChoice(scope: ChatChoiceScope, model: ChatModelRef): void;
  /** The last explicitly selected model, shared by every project and client of this server. */
  lastModelSelection(): ModelSelectionTarget | null;
  /** The committed sequence of the current remembered model, zero before any commit. */
  lastModelSelectionSequence(): number;
  /** Reserves the next durable monotonic sequence for an explicit model selection. */
  reserveModelSelectionSequence(): number;
  /**
   * Commits a model target only while `sequence` is newer than the committed one; returns whether
   * the visible target changed. A missing sequence reserves and commits synchronously.
   */
  rememberModelSelection(target: ModelSelectionTarget, sequence?: number): boolean;
  /** The provider target staged for the next message, or `null`. It never switches by itself. */
  stagedSwitch(sessionId: string): ChatTurnChoice | null;
  setStagedSwitch(sessionId: string, target: ChatTurnChoice): void;
  clearStagedSwitch(sessionId: string): void;
  /** The session's queued turns, oldest first. */
  queue(sessionId: string): ChatQueuedMessage[];
  enqueue(sessionId: string, message: ChatQueuedMessage): void;
  /** Adds a message ahead of every queued turn, for a launch prompt that preceded them. */
  enqueueFirst(sessionId: string, message: ChatQueuedMessage): void;
  setQueueStatus(sessionId: string, id: string, status: ChatQueueStatus): void;
  /** Updates text (and optionally attachmentIds / reviewComments) in place, incrementing `revision`. */
  updateQueued(
    sessionId: string,
    id: string,
    patch: {
      text: string;
      attachmentIds?: readonly string[];
      reviewComments?: readonly ReviewCommentRecord[];
    },
  ): ChatQueuedMessage | null;
  /** Moves an existing row ahead of all other rows for `sessionId`, preserving relative order. */
  moveQueuedFirst(sessionId: string, id: string): boolean;
  removeQueued(sessionId: string, id: string): void;
}

/** Whether two refs name the same model; a `null` provider is a value, not a wildcard. */
export function sameModelRef(left: ChatModelRef | null | undefined, right: ChatModelRef): boolean {
  return (
    left !== null && left !== undefined && left.id === right.id && left.provider === right.provider
  );
}

/** A variant as the comparable string the picker and keys use. */
export function variantKey(variant: ChatVariantChoice | null | undefined): string {
  if (variant === undefined) return "";
  if (variant === null) return "";
  return variant.kind === "default" ? "\u0000default" : variant.name;
}

/** One selection as a comparable value, for deciding whether a choice changed. */
export function selectionKey(selection: ChatModelSelection): string {
  return `${modelKey(selection.model)}/${selection.level ?? ""}/${variantKey(selection.variant)}`;
}

/** The durable target shape stored for a model selection, with stable key order. */
export function storedModelSelectionTarget(target: ModelSelectionTarget): ModelSelectionTarget {
  return {
    kind: target.kind,
    profileId: target.profileId,
    profileRevision: target.profileRevision,
    ...(target.acpAgentId == null ? {} : { acpAgentId: target.acpAgentId }),
    model: { provider: target.model.provider, id: target.model.id },
  };
}

/** Whether two remembered model targets name the same complete selection. */
export function sameModelSelectionTarget(
  left: ModelSelectionTarget | null,
  right: ModelSelectionTarget,
): boolean {
  return (
    left !== null &&
    JSON.stringify(storedModelSelectionTarget(left)) ===
      JSON.stringify(storedModelSelectionTarget(right))
  );
}

/** The model portion the drivers consume; the agent/profile identity stays on the turn choice. */
export function selectionOfChoice(choice: ChatTurnChoice | null): ChatModelSelection | null {
  if (choice === null || choice.model === null) return null;
  return {
    model: choice.model,
    level: choice.level,
    ...(choice.variant === undefined ? {} : { variant: choice.variant }),
  };
}

/** A queued or next-turn model choice with the session's own agent/profile identity. */
export function turnChoice(
  scope: ChatChoiceScope,
  selection: ChatModelSelection,
  profileRevision: string | null = null,
): ChatTurnChoice {
  return {
    kind: scope.kind,
    profileId: scope.profileId,
    profileRevision,
    model: selection.model,
    level: selection.level,
    ...(selection.variant === undefined ? {} : { variant: selection.variant }),
  };
}

/**
 * The in-memory store a test or a transport without a database gets. Production runs
 * `SqliteChatChoices`, so a restart keeps the session's choice and the queue.
 */
export class MemoryChatChoices implements ChatChoiceStore {
  readonly #selections = new Map<string, ChatModelSelection>();
  readonly #memory = new Map<string, string>();
  readonly #variantMemory = new Map<string, ChatVariantChoice>();
  #lastModelSelection: ModelSelectionTarget | null = null;
  #modelSelectionSequence = 0;
  #reservedModelSelectionSequence = 0;
  readonly #queues = new Map<string, ChatQueuedMessage[]>();
  readonly #stagedSwitches = new Map<string, ChatTurnChoice>();

  selection(sessionId: string): ChatModelSelection | null {
    return this.#selections.get(sessionId) ?? null;
  }

  setSelection(sessionId: string, selection: ChatModelSelection): void {
    this.#selections.set(sessionId, selection);
  }

  clearSelection(sessionId: string): void {
    this.#selections.delete(sessionId);
  }

  rememberedLevel(scope: ChatChoiceScope, model: ChatModelRef): string | null {
    return this.#memory.get(memoryKey(scope, model)) ?? null;
  }

  rememberLevel(scope: ChatChoiceScope, model: ChatModelRef, level: string): void {
    this.#memory.set(memoryKey(scope, model), level);
  }

  rememberedVariant(scope: ChatChoiceScope, model: ChatModelRef): ChatVariantChoice | null {
    return this.#variantMemory.get(memoryKey(scope, model)) ?? null;
  }

  rememberVariant(scope: ChatChoiceScope, model: ChatModelRef, variant: ChatVariantChoice): void {
    this.#variantMemory.set(memoryKey(scope, model), variant);
  }

  rememberedChoice(scope: ChatChoiceScope, model: ChatModelRef): ChatRememberedChoice {
    return {
      level: this.rememberedLevel(scope, model),
      variant: this.rememberedVariant(scope, model),
    };
  }

  clearRememberedChoice(scope: ChatChoiceScope, model: ChatModelRef): void {
    const key = memoryKey(scope, model);
    this.#memory.delete(key);
    this.#variantMemory.delete(key);
  }

  lastModelSelection(): ModelSelectionTarget | null {
    return this.#lastModelSelection;
  }

  lastModelSelectionSequence(): number {
    return this.#modelSelectionSequence;
  }

  reserveModelSelectionSequence(): number {
    const next = Math.max(this.#modelSelectionSequence, this.#reservedModelSelectionSequence) + 1;
    this.#reservedModelSelectionSequence = next;
    return next;
  }

  rememberModelSelection(target: ModelSelectionTarget, sequence?: number): boolean {
    const assigned = sequence ?? this.reserveModelSelectionSequence();
    if (assigned <= this.#modelSelectionSequence) return false;
    const stored = storedModelSelectionTarget(target);
    const changed = !sameModelSelectionTarget(this.#lastModelSelection, stored);
    this.#reservedModelSelectionSequence = Math.max(this.#reservedModelSelectionSequence, assigned);
    this.#modelSelectionSequence = assigned;
    this.#lastModelSelection = stored;
    return changed;
  }

  stagedSwitch(sessionId: string): ChatTurnChoice | null {
    return this.#stagedSwitches.get(sessionId) ?? null;
  }

  setStagedSwitch(sessionId: string, target: ChatTurnChoice): void {
    this.#stagedSwitches.set(sessionId, target);
  }

  clearStagedSwitch(sessionId: string): void {
    this.#stagedSwitches.delete(sessionId);
  }

  queue(sessionId: string): ChatQueuedMessage[] {
    return [...(this.#queues.get(sessionId) ?? [])];
  }

  enqueue(sessionId: string, message: ChatQueuedMessage): void {
    const entry: ChatQueuedMessage = { ...message, revision: message.revision ?? 1 };
    this.#queues.set(sessionId, [...this.queue(sessionId), entry]);
  }

  enqueueFirst(sessionId: string, message: ChatQueuedMessage): void {
    const entry: ChatQueuedMessage = { ...message, revision: message.revision ?? 1 };
    this.#queues.set(sessionId, [entry, ...this.queue(sessionId)]);
  }

  setQueueStatus(sessionId: string, id: string, status: ChatQueueStatus): void {
    const queue = this.queue(sessionId);
    const index = queue.findIndex((entry) => entry.id === id);
    if (index >= 0) queue[index] = { ...queue[index]!, status };
    this.#queues.set(sessionId, queue);
  }

  updateQueued(
    sessionId: string,
    id: string,
    patch: {
      text: string;
      attachmentIds?: readonly string[];
      reviewComments?: readonly ReviewCommentRecord[];
    },
  ): ChatQueuedMessage | null {
    const queue = this.queue(sessionId);
    const index = queue.findIndex((entry) => entry.id === id);
    if (index < 0) return null;
    const current = queue[index]!;
    const nextAttachments =
      patch.attachmentIds === undefined
        ? current.attachmentIds
        : patch.attachmentIds.length === 0
          ? undefined
          : [...patch.attachmentIds];
    const nextReviewComments =
      patch.reviewComments === undefined
        ? current.reviewComments
        : patch.reviewComments.length === 0
          ? undefined
          : [...patch.reviewComments];
    const updated: ChatQueuedMessage = {
      ...current,
      text: patch.text,
      revision: (current.revision ?? 1) + 1,
    };
    if (nextAttachments === undefined) delete updated.attachmentIds;
    else updated.attachmentIds = nextAttachments;
    if (nextReviewComments === undefined) delete updated.reviewComments;
    else updated.reviewComments = nextReviewComments;
    queue[index] = updated;
    this.#queues.set(sessionId, queue);
    return updated;
  }

  moveQueuedFirst(sessionId: string, id: string): boolean {
    const queue = this.queue(sessionId);
    const index = queue.findIndex((entry) => entry.id === id);
    if (index < 0) return false;
    if (index === 0) return true;
    const [target] = queue.splice(index, 1);
    queue.unshift(target!);
    this.#queues.set(sessionId, queue);
    return true;
  }

  removeQueued(sessionId: string, id: string): void {
    this.#queues.set(
      sessionId,
      this.queue(sessionId).filter((entry) => entry.id !== id),
    );
  }
}

function memoryKey(scope: ChatChoiceScope, model: ChatModelRef): string {
  return `${choiceScopeKey(scope)}\n${modelKey(model)}`;
}
