import type {
  ChatModelRef,
  ChatModelSelection,
  ChatRememberedChoice,
  ChatSelectionIssue,
  ChatSessionState,
  ChatVariantChoice,
} from "@corral/protocol/chat";
import { modelKey, type ModelSelectionTarget } from "@corral/protocol/models";
import {
  choiceScopeKey,
  sameModelRef,
  selectionKey,
  variantKey,
  type ChatChoiceScope,
  type ChatChoiceStore,
} from "./chat-choices.ts";
import type { ChatDriver, ChatDriverRegistration, ChatLaunchRequest } from "./chat-driver.ts";
import {
  ChatChoiceChangedError,
  ChatModelLevelError,
  ChatModelUnsupportedError,
  ChatReasoningUnsupportedError,
  ChatUnavailableError,
  ChatVariantUnsupportedError,
  type ChatSubject,
} from "./chat-errors.ts";

/** What a live report says about one level: offered, freshly gone, or not yet confirmed. */
export type LevelOffer = "offered" | "removed" | "unconfirmed";

/**
 * The per-frontend selection state `ChatSelectionManager` reads and mutates. Backed directly by
 * the live turn control so selection and queue changes publish together in one state update.
 */
export interface SelectionSessionContext {
  readonly driver: ChatDriver;
  readonly sessionId: string;
  readonly scope: ChatChoiceScope;
  /** The profile revision the session launched with, when it named one. */
  readonly profileRevision?: string | null;
  selection: ChatModelSelection | null;
  selectionIssue: ChatSelectionIssue | null;
  failedSelection: string | null;
  readonly resumed: boolean;
  readonly initialModel: string | null;
  readonly initialProvider: string | null;
  readonly server: ChatLaunchRequest["server"];
  publish: () => void;
  isBlocked: () => boolean;
}

/**
 * Owns next-turn model, thinking-level, and variant selection state, remembered-choice provenance,
 * pending selection issues, and OpenCode's ambiguous model-write tracking.
 */
export class ChatSelectionManager {
  readonly #choices: ChatChoiceStore;
  readonly #memoryEpochs = new Map<string, number>();
  /**
   * An explicit level whose native confirmation has not arrived yet, by session. It is written to
   * the shared memory only when the live driver confirms the same choice; a refusal, a catalog
   * check, a remembered level or a newer memory write never produces one.
   */
  readonly #pendingMemory = new Map<
    string,
    { scope: ChatChoiceScope; selection: ChatModelSelection; epoch: number }
  >();
  readonly #unknownModelWrites = new Map<string, NonNullable<ChatLaunchRequest["server"]>>();
  readonly #onMemoryChange: (() => void) | undefined;

  constructor(choices: ChatChoiceStore, onMemoryChange?: () => void) {
    this.#choices = choices;
    this.#onMemoryChange = onMemoryChange;
  }

  /** A new session's explicit choice is stored before its frontend can dispatch the first prompt. */
  initializeSelection(
    sessionId: string,
    scope: ChatChoiceScope,
    selection: ChatModelSelection,
    remember: boolean,
  ): void {
    this.#choices.setSelection(sessionId, selection);
    if (!remember) return;
    // pi, Claude and OpenCode remember only after the live driver confirms the value.
    if ((scope.kind === "pi" || scope.kind === "claude") && selection.level !== null) {
      this.#armPendingMemory(scope, sessionId, selection);
      return;
    }
    if (scope.kind === "opencode" && selection.variant !== undefined)
      this.#armPendingMemory(scope, sessionId, selection);
  }

  cancelInitialSelection(sessionId: string): void {
    this.#pendingMemory.delete(sessionId);
  }

  rememberedLevel(scope: ChatChoiceScope, model: ChatModelRef): string | null {
    return this.#choices.rememberedLevel(scope, model);
  }

  rememberLevel(scope: ChatChoiceScope, model: ChatModelRef, level: string): void {
    this.#choices.rememberLevel(scope, model, level);
    this.#bumpMemoryEpoch(scope, model);
    this.#onMemoryChange?.();
  }

  rememberedChoice(scope: ChatChoiceScope, model: ChatModelRef): ChatRememberedChoice {
    return this.#choices.rememberedChoice(scope, model);
  }

  rememberVariant(scope: ChatChoiceScope, model: ChatModelRef, variant: ChatVariantChoice): void {
    this.#choices.rememberVariant(scope, model, variant);
    this.#bumpMemoryEpoch(scope, model);
    this.#onMemoryChange?.();
  }

  /**
   * Records an explicit thinking preference. An explicit `Default` replaces any remembered level
   * or named variant; a model's siblings keep their own preferences.
   */
  rememberChoice(scope: ChatChoiceScope, model: ChatModelRef, choice: ChatRememberedChoice): void {
    if (choice.variant !== null) {
      this.rememberVariant(scope, model, choice.variant);
      return;
    }
    if (choice.level !== null && choice.level !== "") {
      this.rememberLevel(scope, model, choice.level);
      return;
    }
    this.#choices.clearRememberedChoice(scope, model);
    this.#bumpMemoryEpoch(scope, model);
    this.#onMemoryChange?.();
  }

  reserveModelSelectionSequence(): number {
    return this.#choices.reserveModelSelectionSequence();
  }

  rememberModelSelection(target: ModelSelectionTarget, sequence?: number): boolean {
    const changed = this.#choices.rememberModelSelection(target, sequence);
    if (changed) this.#onMemoryChange?.();
    return changed;
  }

  clearRememberedChoice(scope: ChatChoiceScope, model: ChatModelRef): void {
    this.#choices.clearRememberedChoice(scope, model);
    this.#bumpMemoryEpoch(scope, model);
    this.#onMemoryChange?.();
  }

  markModelWriteUnknown(sessionId: string, server: NonNullable<ChatLaunchRequest["server"]>): void {
    this.#unknownModelWrites.set(sessionId, server);
  }

  hasUnknownModelWrite(
    sessionId: string,
    scope: ChatChoiceScope,
    server: ChatLaunchRequest["server"],
  ): boolean {
    return (
      scope.kind === "opencode" &&
      server !== undefined &&
      this.#unknownModelWrites.get(sessionId) === server
    );
  }

  confirmMemory(sessionId: string, selection: ChatModelSelection): void {
    const pending = this.#pendingMemory.get(sessionId);
    if (
      pending === undefined ||
      selectionKey(pending.selection) !== selectionKey(selection) ||
      (pending.selection.level === null && pending.selection.variant === undefined)
    )
      return;
    this.#pendingMemory.delete(sessionId);
    // Another client's confirmed choice landed while this one waited for the native answer; the
    // stale confirmation must not replace it.
    if (this.#memoryEpoch(pending.scope, selection.model) !== pending.epoch) return;
    if (pending.selection.variant !== undefined)
      this.rememberVariant(pending.scope, selection.model, pending.selection.variant);
    else if (pending.selection.level !== null)
      this.rememberLevel(pending.scope, selection.model, pending.selection.level);
  }

  /**
   * Chooses the model of the session's later turns. While a turn runs, nothing is sent to the
   * driver: the running turn keeps its model and this one is applied when the turn ends. With no
   * explicit level, the level last chosen for this agent, profile and model is used when the
   * driver currently offers it; the memory survives even when it does not.
   */
  async setModel(
    context: SelectionSessionContext,
    registration: ChatDriverRegistration | undefined,
    subjectKind: ChatSubject["kind"],
    model: ChatModelRef,
    level?: string,
    variant?: ChatVariantChoice,
    expectedMemory?: ChatRememberedChoice,
  ): Promise<void> {
    const { driver } = context;
    if (registration === undefined || !registration.capabilities.modelSwitch)
      throw new ChatModelUnsupportedError(
        model,
        `the ${subjectKind} agent does not switch models in this build`,
      );
    if (
      driver.prepareSelection === undefined &&
      driver.state.models.length > 0 &&
      !driver.state.models.some((candidate) => sameModelRef(candidate, model))
    )
      throw new ChatModelUnsupportedError(model, `the ${subjectKind} agent does not offer it`);
    const memory = this.#choices.rememberedChoice(context.scope, model);
    if (expectedMemory !== undefined && !sameRemembered(expectedMemory, memory))
      throw new ChatChoiceChangedError();
    const explicit = level !== undefined || variant !== undefined;
    const selection: ChatModelSelection = {
      model,
      level: level ?? (variant === undefined ? memory.level : null),
      ...(variant !== undefined
        ? { variant }
        : memory.variant !== null
          ? { variant: memory.variant }
          : {}),
    };
    const previousModel = context.selection?.model ?? driver.state.model;
    const changedModel = !sameModelRef(previousModel, model);
    // Changing only the thinking of the same model updates its preference, never the remembered
    // model.
    const remembersModel = changedModel || !explicit;
    const target: ModelSelectionTarget = {
      kind: context.scope.kind,
      profileId: context.scope.profileId,
      profileRevision: context.profileRevision ?? null,
      ...(context.scope.acpAgentId == null ? {} : { acpAgentId: context.scope.acpAgentId }),
      model: { provider: model.provider, id: model.id },
    };
    // Reserve before any async driver work: a later explicit selection gets a higher sequence,
    // so this slow completion cannot overwrite it.
    const sequence = remembersModel ? this.#choices.reserveModelSelectionSequence() : undefined;
    let modelAccepted = false;
    try {
      // pi, Claude and OpenCode arm a write that only a native confirmation accepts.
      this.cancelInitialSelection(context.sessionId);
      this.#pendingMemoryFor(context, driver, selection, explicit);
      if (explicit && driver.prepareSelection !== undefined)
        await driver.prepareSelection(selection, { forDispatch: false });
      if (context.selection === null || selectionKey(context.selection) !== selectionKey(selection))
        context.selectionIssue = null;
      context.selection = selection;
      context.failedSelection = null;
      this.#choices.setSelection(context.sessionId, selection);
      context.publish();
      if (driver.state.turn === "working" || context.isBlocked()) {
        modelAccepted = true;
        // Nothing reaches the driver under a running turn; a level already known to be gone is
        // still refused now, rather than discovered only when the queue or a prompt is blocked.
        if (explicit && driver.prepareSelection === undefined) {
          if (level !== undefined) this.#refuseLevelOffline(context, model, level);
          if (variant !== undefined) this.#refuseVariantOffline(context, model, variant);
        }
        return;
      }
      let issue: ChatSelectionIssue | null;
      try {
        issue = await this.applySelection(context, selection, { strict: explicit });
      } catch (error) {
        // The model switch was accepted before its level was refused; the remembered model is
        // still the one the user chose.
        if (error instanceof ChatModelLevelError) modelAccepted = true;
        throw error;
      }
      modelAccepted = true;
      if (explicit && issue !== null) throw issueError(issue);
    } finally {
      if (modelAccepted && remembersModel && sequence !== undefined) {
        this.rememberModelSelection(target, sequence);
      }
    }
  }

  /** Chooses the reasoning level of the selected model for the session's later turns. */
  async setReasoning(
    context: SelectionSessionContext,
    registration: ChatDriverRegistration | undefined,
    subjectKind: ChatSubject["kind"],
    level: string,
  ): Promise<void> {
    const { driver } = context;
    if (registration === undefined || !registration.capabilities.reasoningLevels)
      throw new ChatReasoningUnsupportedError(
        level,
        `the ${subjectKind} agent has no reasoning levels in this build`,
      );
    const model = context.selection?.model ?? driver.state.model;
    if (model === null)
      throw new ChatReasoningUnsupportedError(level, "the session has no model to set a level on");
    const selection: ChatModelSelection = {
      model: { provider: model.provider, id: model.id },
      level,
    };
    this.cancelInitialSelection(context.sessionId);
    this.#pendingMemoryFor(context, driver, selection, true);
    if (driver.prepareSelection !== undefined)
      await driver.prepareSelection(selection, { forDispatch: false });
    if (context.selection === null || selectionKey(context.selection) !== selectionKey(selection))
      context.selectionIssue = null;
    context.selection = selection;
    context.failedSelection = null;
    this.#choices.setSelection(context.sessionId, selection);
    context.publish();
    if (driver.state.turn === "working" || context.isBlocked()) {
      if (driver.prepareSelection === undefined)
        this.#refuseLevelOffline(context, selection.model, level);
      return;
    }
    const issue = await this.applySelection(context, selection, { strict: true });
    if (issue !== null) throw issueError(issue);
  }

  /**
   * Restores a remembered thinking level on a fresh launch when the live driver reports that it is
   * unambiguously offered for the launch model.
   */
  restoreInitialLevel(context: SelectionSessionContext): void {
    if (
      context.resumed ||
      (context.scope.kind !== "pi" && context.scope.kind !== "claude") ||
      context.selection !== null
    )
      return;
    const state = context.driver.state;
    const candidates =
      context.initialModel === null
        ? state.model === null
          ? []
          : [state.model]
        : state.models.filter(
            (model) =>
              (context.initialProvider === null || model.provider === context.initialProvider) &&
              (model.id === context.initialModel ||
                `${model.provider}/${model.id}` === context.initialModel),
          );
    if (candidates.length !== 1) return;
    const model = candidates[0]!;
    const level = this.#choices.rememberedLevel(context.scope, model);
    if (level === null || this.levelOffer(context.driver, model, level) !== "offered") return;
    const selection = { model: { provider: model.provider, id: model.id }, level };
    context.selection = selection;
    this.#choices.setSelection(context.sessionId, selection);
    context.publish();
  }

  /**
   * Applies a model and level to the live driver and reports the level it could not confirm.
   * `strict` is the caller's own explicit choice: its level is attempted and a refusal is reported
   * even though the model may already have changed. A deferred or remembered level is only applied
   * when a fresh report offers it; a skipped level stays in the selection and in the memory, is
   * never substituted, and is returned as the issue the caller must decide about.
   */
  async applySelection(
    context: SelectionSessionContext,
    selection: ChatModelSelection | null,
    options: { strict: boolean; forDispatch?: boolean },
  ): Promise<ChatSelectionIssue | null> {
    if (selection === null) {
      if (context.selection === null) this.setSelectionIssue(context, null);
      return null;
    }
    const driver = context.driver;
    if (driver.closed) throw new ChatUnavailableError("the chat frontend was stopped", "exited");
    // A queued entry may capture another model and level than the composer's selection; its
    // failure must not be published as the composer's issue.
    const records =
      context.selection !== null && selectionKey(context.selection) === selectionKey(selection);
    const record = (issue: ChatSelectionIssue | null) => {
      if (records) this.setSelectionIssue(context, issue);
    };
    if (driver.prepareSelection !== undefined) {
      try {
        await driver.prepareSelection(selection, { forDispatch: options.forDispatch === true });
        record(null);
        return null;
      } catch (error) {
        if (error instanceof ChatReasoningUnsupportedError && selection.level !== null) {
          const issue: ChatSelectionIssue = { level: selection.level, reason: "unavailable" };
          record(issue);
          if (!options.strict) return issue;
        }
        if (
          error instanceof ChatVariantUnsupportedError &&
          selection.variant !== undefined &&
          selection.variant.kind === "named"
        ) {
          const issue: ChatSelectionIssue = {
            variant: selection.variant.name,
            reason: "unavailable",
          };
          record(issue);
          if (!options.strict) return issue;
        }
        if (error instanceof ChatUnavailableError) {
          if (selection.level !== null) record({ level: selection.level, reason: "unconfirmed" });
          else if (selection.variant?.kind === "named")
            record({ variant: selection.variant.name, reason: "unconfirmed" });
        }
        throw error;
      }
    }
    if (selection.variant !== undefined) {
      const name = selection.variant.kind === "default" ? "Default" : selection.variant.name;
      record({ variant: name, reason: "unavailable" });
      throw new ChatVariantUnsupportedError(
        name,
        `the ${context.scope.kind} agent does not change variants in this build`,
      );
    }
    const switched = !sameModelRef(driver.state.model, selection.model);
    const { level } = selection;
    if (level !== null) driver.timeline.setState({ modelSelectionPending: true });
    try {
      if (switched) await driver.setModel(selection.model);
      if (driver.closed) throw new ChatUnavailableError("the chat frontend was stopped", "exited");
      if (!sameModelRef(driver.state.model, selection.model))
        throw new ChatModelUnsupportedError(
          selection.model,
          "the selected model was not confirmed",
        );
      if (level === null) {
        // An absent choice is not a request to reset the agent's current setting.
        record(null);
        return null;
      }
      const offer = this.levelOffer(driver, selection.model, level);
      if (!options.strict && offer !== "offered") {
        const issue: ChatSelectionIssue = {
          level,
          reason: offer === "removed" ? "unavailable" : "unconfirmed",
        };
        record(issue);
        return issue;
      }
      try {
        if (driver.closed)
          throw new ChatUnavailableError("the chat frontend was stopped", "exited");
        if (driver.state.reasoning !== level) await driver.setReasoning(level);
      } catch (error) {
        // The model switch was accepted; only its level was refused. A failed switch stays a
        // failure of the model, not a partial result.
        record({ level, reason: "unavailable" });
        if (switched) throw new ChatModelLevelError(selection.model, level);
        throw error;
      }
      if (driver.closed) throw new ChatUnavailableError("the chat frontend was stopped", "exited");
      // A driver that answers without moving the level did not apply it; claiming otherwise would
      // be the silent deliver-on-another-level case this state exists to prevent.
      if (driver.state.reasoning !== level) {
        const issue: ChatSelectionIssue = { level, reason: "unavailable" };
        record(issue);
        throw new ChatReasoningUnsupportedError(level, mentionOf(issue));
      }
      this.confirmMemory(context.sessionId, selection);
      record(null);
      return null;
    } finally {
      if (level !== null && !driver.closed)
        driver.timeline.setState({ modelSelectionPending: false });
    }
  }

  /**
   * Whether the live report offers the level. Freshness is checked before the level's presence: a
   * list that is still loading or whose refresh failed is not a fresh report, so a cached level
   * still in it is no evidence the model takes it — and a failure is not evidence of removal
   * either. Only a fresh list decides `offered`/`removed`. A driver with no separate level query
   * leaves the status unset; its model report is the one it has.
   *
   * Another model's list is the catalog's report, not the live query the running model has, and a
   * switch re-reads it before the level is applied, so it decides only whether to try.
   */
  levelOffer(driver: ChatDriver, model: ChatModelRef, level: string): LevelOffer {
    const status = driver.state.reasoningStatus;
    if (status === "loading" || status === "error") return "unconfirmed";
    if (sameModelRef(driver.state.model, model)) {
      return driver.state.reasoningLevels.includes(level) ? "offered" : "removed";
    }
    const levels = driver.state.models.find((candidate) =>
      sameModelRef(candidate, model),
    )?.reasoningLevels;
    if (levels === undefined) return "unconfirmed";
    return levels.includes(level) ? "offered" : "removed";
  }

  /** Records the unconfirmed part of the selection; publishing only when it changed. */
  setSelectionIssue(context: SelectionSessionContext, issue: ChatSelectionIssue | null): void {
    const current = context.selectionIssue;
    if (
      current?.level === issue?.level &&
      current?.variant === issue?.variant &&
      current?.reason === issue?.reason
    )
      return;
    context.selectionIssue = issue;
    context.publish();
  }

  #bumpMemoryEpoch(scope: ChatChoiceScope, model: ChatModelRef): void {
    const key = `${choiceScopeKey(scope)}\n${modelKey(model)}`;
    this.#memoryEpochs.set(key, (this.#memoryEpochs.get(key) ?? 0) + 1);
  }

  #armPendingMemory(
    scope: ChatChoiceScope,
    sessionId: string,
    selection: ChatModelSelection,
  ): void {
    this.#pendingMemory.set(sessionId, {
      scope,
      selection,
      epoch: this.#memoryEpoch(scope, selection.model),
    });
  }

  #memoryEpoch(scope: ChatChoiceScope, model: ChatModelRef): number {
    return this.#memoryEpochs.get(`${choiceScopeKey(scope)}\n${modelKey(model)}`) ?? 0;
  }

  /**
   * Arms a memory write for an explicit choice that the driver will actually apply and read back.
   * A driver that only validates against a catalog (`prepareSelection`) has no native confirmation,
   * so its explicit level is not armed and never replaces the scoped memory.
   */
  #pendingMemoryFor(
    context: SelectionSessionContext,
    driver: ChatDriver,
    selection: ChatModelSelection,
    explicit: boolean,
  ): void {
    if (!explicit) return;
    if (selection.level === null && selection.variant === undefined) return;
    // A driver that only validates against a catalog has no native confirmation to wait for.
    if (driver.prepareSelection !== undefined && context.scope.kind !== "opencode") return;
    this.#armPendingMemory(context.scope, context.sessionId, selection);
  }

  /**
   * Refuses an explicit level while a turn runs: nothing can be attempted under it, and a level the
   * current report does not offer would otherwise wait silently for a boundary that cannot apply
   * it.
   */
  #refuseLevelOffline(context: SelectionSessionContext, model: ChatModelRef, level: string): void {
    const offer = this.levelOffer(context.driver, model, level);
    if (offer === "offered") return;
    const issue: ChatSelectionIssue = {
      level,
      reason: offer === "removed" ? "unavailable" : "unconfirmed",
    };
    this.setSelectionIssue(context, issue);
    throw new ChatReasoningUnsupportedError(level, mentionOf(issue));
  }

  #refuseVariantOffline(
    context: SelectionSessionContext,
    model: ChatModelRef,
    variant: ChatVariantChoice,
  ): void {
    const name = variant.kind === "default" ? "Default" : variant.name;
    const entry = context.driver.state.models.find((candidate) => sameModelRef(candidate, model));
    const offered = variant.kind === "default" || entry?.variants?.includes(variant.name) === true;
    if (offered) return;
    const issue: ChatSelectionIssue = {
      variant: name,
      reason: entry?.variants === undefined ? "unconfirmed" : "unavailable",
    };
    this.setSelectionIssue(context, issue);
    throw new ChatVariantUnsupportedError(name, mentionOf(issue));
  }
}

/** The user-facing explanation of a selection part the live driver has not confirmed. */
export function mentionOf(issue: ChatSelectionIssue): string {
  if (issue.variant !== undefined)
    return issue.reason === "unavailable"
      ? `the model no longer offers the variant "${issue.variant}"`
      : `the variant "${issue.variant}" has not been confirmed by the running model`;
  return issue.reason === "unavailable"
    ? `the model no longer offers the thinking level "${issue.level}"`
    : `the thinking level "${issue.level}" has not been confirmed by the running model`;
}

export function issueError(issue: ChatSelectionIssue): Error {
  if (issue.variant !== undefined)
    return new ChatVariantUnsupportedError(issue.variant, mentionOf(issue));
  return new ChatReasoningUnsupportedError(issue.level ?? "", mentionOf(issue));
}

export function sameRemembered(left: ChatRememberedChoice, right: ChatRememberedChoice): boolean {
  return left.level === right.level && variantKey(left.variant) === variantKey(right.variant);
}

/** The model and level reports whose change may make a skipped selection applicable again. */
export function offerSignatureOf(state: ChatSessionState): string {
  const models = state.models
    .map(
      (model) =>
        `${model.provider ?? ""}/${model.id}:${(model.reasoningLevels ?? []).join(",")}:${(model.variants ?? []).join(",")}`,
    )
    .join("|");
  return [
    state.model === null ? "" : `${state.model.provider ?? ""}/${state.model.id}`,
    state.reasoningStatus ?? "",
    state.reasoningLevels.join(","),
    models,
  ].join("#");
}

/**
 * The choice a queued message captures when the session has not made one: what the running
 * frontend has confirmed. `null` when the agent has reported no model, which is not a claim that
 * it runs one of Corral's.
 */
export function appliedSelection(driver: ChatDriver): ChatModelSelection | null {
  const model = driver.state.model;
  if (model === null) return null;
  return {
    model: { provider: model.provider, id: model.id },
    level: driver.state.reasoning,
  };
}
