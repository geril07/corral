import type {
  ChatModelRef,
  ChatProviderSwitch,
  ChatQueuedMessage,
  ChatSwitchTarget,
} from "@corral/protocol/chat";
import type { ReviewCommentRecord } from "@corral/protocol/composer-context";
import type { LaunchProfile } from "@corral/protocol/config";
import type { LaunchSnapshot } from "@corral/protocol/rpc";
import { AGENTS } from "../agents/agents.ts";
import { supportsModel } from "../agents/launch-capabilities.ts";
import { buildChatHandoff, composeHandoffPrompt } from "../chat/chat-handoff.ts";
import type { ChatRunHandoffMeta } from "../chat/chat-runs.ts";
import { ChatMessageEmptyError, ChatUnavailableError } from "../chat/chat-errors.ts";
import type { ProviderSwitchResult } from "../chat/turn-queue.ts";
import { isExecutable } from "../agents/executable-lookup.ts";
import { workspaceExists } from "../files/file-access.ts";
import { WorkspaceMissingError } from "../files/errors.ts";
import { newId } from "../storage/ids.ts";
import {
  AcpAgentKindMismatchError,
  AgentDisabledError,
  AgentNotFoundError,
  LaunchModelUnsupportedError,
  LaunchProfileChangedError,
  LaunchSpawnError,
  AgentChatUnsupportedError,
  SessionNotFoundError,
} from "./errors.ts";
import { launchSnapshotFor } from "./launch-snapshot.ts";
import { launchFailureReason } from "./launch-diagnostics.ts";
import type { PrivateLaunchSpec } from "./private-launch.ts";
import { chatSubject } from "./chat-launch.ts";
import { launchFrontend } from "./session-launch.ts";
import { UNATTACHED_SIZE, openCodeOwner, type SessionRuntime } from "./session-runtime.ts";
import type { StoredSession } from "./session-store.ts";

export interface PreflightSwitchResult {
  readonly target: ChatSwitchTarget;
  readonly profile: LaunchProfile | undefined;
  readonly launch: LaunchSnapshot | null;
  readonly privateLaunch: PrivateLaunchSpec;
  readonly toModel: ChatModelRef | null;
}

/**
 * The display name of a switch endpoint: a configured ACP agent's label, else `undefined` so the
 * divider falls back to the kind every built-in agent is called.
 */
function switchLabel(
  runtime: SessionRuntime,
  kind: ChatSwitchTarget["kind"],
  acpAgentId: string | null | undefined,
): string | undefined {
  if (kind !== "acp" || acpAgentId == null) return undefined;
  return runtime.config.state().config.acpAgents[acpAgentId]?.label;
}

/**
 * Switches a structured chat session to another provider/profile on the next message.
 * Preflights the target before touching the active driver; queues behind a working turn.
 */
export async function switchChatProvider(
  runtime: SessionRuntime,
  sessionId: string,
  target: ChatSwitchTarget,
  text: string,
  attachmentIds?: readonly string[],
  reviewComments?: readonly ReviewCommentRecord[],
): Promise<string> {
  const stored = runtime.store.get(sessionId);
  if (stored === undefined) throw new SessionNotFoundError(sessionId);
  if (runtime.pendingFirstTurns.get(sessionId) !== null) {
    throw new ChatUnavailableError(
      "Retry the failed first message before continuing this session.",
      "not-started",
    );
  }
  if (
    text.trim() === "" &&
    (attachmentIds === undefined || attachmentIds.length === 0) &&
    (reviewComments === undefined || reviewComments.length === 0)
  ) {
    throw new ChatMessageEmptyError();
  }
  // Validate before preflight or a cutover: a refused id must not stop the old provider.
  if (attachmentIds !== undefined && attachmentIds.length > 0) {
    runtime.chat.resolveAttachments(sessionId, attachmentIds);
  }
  const acceptedAt = Date.now();
  runtime.activate(stored.taskId);
  const preflight = await preflightSwitchTarget(runtime, stored, target);
  if (runtime.chat.liveTurn(sessionId) === "working") {
    return runtime.chat.enqueueSwitch(
      chatSubject(runtime, sessionId)!,
      text,
      target,
      attachmentIds,
      acceptedAt,
      reviewComments,
    );
  }
  return performProviderCutover(
    runtime,
    stored,
    preflight,
    text,
    attachmentIds,
    acceptedAt,
    reviewComments,
  );
}

/** Executes a queued provider-switch boundary once the previous turn has settled. */
export async function executeQueuedProviderSwitch(
  runtime: SessionRuntime,
  sessionId: string,
  entry: ChatQueuedMessage,
): Promise<ProviderSwitchResult> {
  const stored = runtime.store.get(sessionId);
  if (stored === undefined)
    return { outcome: "refused", reason: "This session no longer runs as chat." };
  if (entry.switchTarget === undefined) return { outcome: "transferred" };
  let preflight: PreflightSwitchResult;
  try {
    preflight = await preflightSwitchTarget(runtime, stored, entry.switchTarget);
  } catch (error) {
    // The old driver was never stopped: the queued row keeps the words, files and target for an
    // explicit retry, and the queue surfaces this one cause beside the composer.
    return {
      outcome: "refused",
      reason: `Could not switch to ${entry.switchTarget.kind}: ${launchFailureReason(error)}`,
    };
  }
  // Preflight passed, so the cutover now owns the row. Remove it before the old frontend stops:
  // the replacement frontend must not read the same switch row and run it a second time.
  runtime.chat.transferQueued(sessionId, entry.id);
  const previousRunId = runtime.chat.runs.latest(sessionId)?.id;
  try {
    await performProviderCutover(
      runtime,
      stored,
      preflight,
      entry.text,
      entry.attachmentIds,
      entry.acceptedAt ?? Date.now(),
      entry.reviewComments,
    );
    return { outcome: "transferred" };
  } catch {
    // Only a *new* failed run can own this attempt. An identical older failure is not evidence,
    // and a throw before the new run exists must restore the row instead of losing it.
    const latest = runtime.chat.runs.latest(sessionId);
    const owned = latest !== undefined && latest.id !== previousRunId && latest.status === "failed";
    if (owned) return { outcome: "transferred" };
    runtime.chat.restoreQueuedSwitch(sessionId, entry);
    return { outcome: "restored" };
  }
}
/** Retries the most recent failed provider-switch cutover without duplicating the handoff block. */
export async function retryChatProviderSwitch(
  runtime: SessionRuntime,
  sessionId: string,
): Promise<string> {
  const stored = runtime.store.get(sessionId);
  if (stored === undefined) throw new SessionNotFoundError(sessionId);
  const latestRun = runtime.chat.runs.latest(sessionId);
  const pendingText = latestRun?.handoffMeta?.pendingText;
  const pendingAttachmentIds = latestRun?.handoffMeta?.pendingAttachmentIds;
  const pendingReviewComments = latestRun?.handoffMeta?.pendingReviewComments;
  const switchItemId = latestRun?.handoffMeta?.switchItemId;
  if (
    latestRun === undefined ||
    latestRun.status !== "failed" ||
    pendingText === undefined ||
    switchItemId === undefined
  ) {
    throw new ChatUnavailableError("there is no failed provider switch to retry", "not-started");
  }
  if (pendingAttachmentIds !== undefined && pendingAttachmentIds.length > 0) {
    runtime.chat.resolveAttachments(sessionId, pendingAttachmentIds);
  }
  runtime.activate(stored.taskId);
  const existingItems = runtime.chat.allActiveItems(sessionId);
  const existingSwitch = existingItems.find(
    (entry): entry is { seq: number; item: ChatProviderSwitch } =>
      entry.item.id === switchItemId && entry.item.kind === "provider-switch",
  )?.item;
  const priorItems = existingItems
    .filter((entry) => entry.item.id !== switchItemId)
    .map((entry) => entry.item);
  const task = runtime.tasks.get(stored.taskId);
  const fromKind = existingSwitch?.fromKind ?? latestRun.kind;
  const toAcpAgentId = latestRun.acpAgentId ?? stored.acpAgentId ?? null;
  const handoff = buildChatHandoff({
    items: priorItems,
    fromKind,
    toKind: latestRun.kind,
    taskPrompt: task?.prompt ?? null,
    workspacePath: stored.launchCwd,
    budgetChars: latestRun.handoffMeta?.budgetChars,
  });

  const nextAgentSessionId = AGENTS[latestRun.kind].newSessionId();
  runtime.chat.runs.updateAgentSessionId(latestRun.id, nextAgentSessionId);
  runtime.store.setAgentSessionId(sessionId, nextAgentSessionId);
  const clearedMeta: ChatRunHandoffMeta = {
    ...handoff.stats,
    switchItemId,
  };
  runtime.chat.runs.markActive(latestRun.id, clearedMeta);
  runtime.chat.clearStagedSwitch(sessionId);
  const updatedStored: StoredSession = { ...stored, agentSessionId: nextAgentSessionId };
  if (existingSwitch !== undefined) {
    runtime.chat.putTimelineItem(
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
  return startRunAndDispatchHandoff(runtime, {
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
      toLabel: switchLabel(runtime, latestRun.kind, toAcpAgentId),
      handoff: {
        includedItems: handoff.stats.includedItems,
        omittedItems: handoff.stats.omittedItems,
        truncated: handoff.stats.truncated,
        charCount: handoff.stats.charCount,
      },
      status: "switched",
    },
    userText: pendingText,
    acceptedAt: latestRun.handoffMeta?.pendingAcceptedAt,
    ...(pendingAttachmentIds === undefined ? {} : { attachmentIds: pendingAttachmentIds }),
    ...(pendingReviewComments === undefined ? {} : { reviewComments: pendingReviewComments }),
  });
}

export async function preflightSwitchTarget(
  runtime: SessionRuntime,
  stored: StoredSession,
  target: ChatSwitchTarget,
): Promise<PreflightSwitchResult> {
  if (!runtime.chat.hasDriver(target.kind)) {
    throw new AgentChatUnsupportedError(target.kind);
  }
  if (target.kind === "acp" && target.acpAgentId == null) {
    throw new LaunchSpawnError("acp", "This switch names no ACP agent.");
  }
  if (target.kind !== "acp" && target.acpAgentId != null) {
    throw new AcpAgentKindMismatchError(target.kind);
  }
  if (target.kind === "acp" && target.model != null) {
    throw new LaunchModelUnsupportedError(target.kind);
  }
  if (target.kind !== "acp" && !runtime.agentEnabled(target.kind)) {
    throw new AgentDisabledError(target.kind);
  }
  const profile =
    target.profileId === undefined || target.profileId === null
      ? undefined
      : runtime.profile(target.profileId);
  if (
    target.profileId != null &&
    target.profileRevision != null &&
    profile?.revision !== target.profileRevision
  ) {
    throw new LaunchProfileChangedError(target.profileId);
  }
  const privateLaunch = runtime.newLaunchSpec(target.kind, profile, target.acpAgentId);
  const hasLaunchModelFlag = supportsModel(target.kind);
  const modelOverride = target.model != null && hasLaunchModelFlag ? target.model.id : undefined;
  const acpAgent =
    target.kind === "acp"
      ? (() => {
          const { id, definition } = runtime.acpAgent(target.acpAgentId);
          return { id, env: definition.env };
        })()
      : undefined;
  let launch = launchSnapshotFor({
    kind: target.kind,
    profile,
    modelOverride,
    ...(acpAgent === undefined ? {} : { acpAgent }),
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
  const candidateStored: StoredSession = {
    ...stored,
    kind: target.kind,
    acpAgentId: target.kind === "acp" ? (target.acpAgentId ?? null) : null,
    launch,
  };
  const { env } = runtime.launchEnv(candidateStored);
  if (!isExecutable(privateLaunch.command, env["PATH"])) {
    throw new AgentNotFoundError(privateLaunch.command);
  }
  const toModel: ChatModelRef | null =
    target.model ??
    (launch?.model != null ? { provider: launch.provider, id: launch.model } : null);
  return { target, profile, launch, privateLaunch, toModel };
}

async function performProviderCutover(
  runtime: SessionRuntime,
  stored: StoredSession,
  preflight: PreflightSwitchResult,
  userText: string,
  attachmentIds?: readonly string[],
  acceptedAt = Date.now(),
  reviewComments?: readonly ReviewCommentRecord[],
): Promise<string> {
  const sessionId = stored.id;
  const fromKind = stored.kind;
  const fromAcpAgentId = stored.acpAgentId ?? null;
  const oldSpec = runtime.launchSpec(stored);
  const oldRun = runtime.chat.runs.ensureInitialRun({
    sessionId,
    kind: fromKind,
    profileId: stored.launch?.profile?.id ?? null,
    acpAgentId: fromAcpAgentId,
    model: stored.launch?.model ?? null,
    provider: stored.launch?.provider ?? null,
    agentSessionId: stored.agentSessionId,
    launchSpec: oldSpec,
  });
  const fromModel: ChatModelRef | null =
    runtime.chat.liveModel(sessionId) ??
    (oldRun.model !== null ? { provider: oldRun.provider, id: oldRun.model } : null) ??
    (stored.launch?.model != null
      ? { provider: stored.launch.provider, id: stored.launch.model }
      : null);

  const priorItems = runtime.chat.allActiveItems(sessionId).map((entry) => entry.item);
  const task = runtime.tasks.get(stored.taskId);
  const handoff = buildChatHandoff({
    items: priorItems,
    fromKind,
    toKind: preflight.target.kind,
    taskPrompt: task?.prompt ?? null,
    workspacePath: stored.launchCwd,
  });

  // Stop old live driver while preserving any queued messages that came AFTER this switch boundary.
  await runtime.chat.stop(sessionId, { preserveQueue: true });
  await runtime.openCodeServers.release(openCodeOwner(sessionId));
  runtime.chat.runs.markEnded(oldRun.id);

  const newAgentSessionId = AGENTS[preflight.target.kind].newSessionId();
  const switchItemId = `switch:${newId()}`;
  const newRun = runtime.chat.runs.create({
    sessionId,
    kind: preflight.target.kind,
    profileId: preflight.profile?.id ?? null,
    acpAgentId: preflight.target.acpAgentId ?? null,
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

  runtime.store.updateProviderSwitch(sessionId, {
    kind: preflight.target.kind,
    acpAgentId: preflight.target.acpAgentId ?? null,
    agentSessionId: newAgentSessionId,
    launch: preflight.launch,
    privateLaunch: preflight.privateLaunch,
  });
  runtime.chat.clearStagedSwitch(sessionId);

  // Clear stale selection from the previous provider and initialize target selection if requested.
  runtime.chat.clearSelection(sessionId);
  if (preflight.target.model != null) {
    const hasExplicitThinking = preflight.target.level != null || preflight.target.variant != null;
    if (hasExplicitThinking || !supportsModel(preflight.target.kind)) {
      runtime.chat.initializeSelection(
        sessionId,
        {
          kind: preflight.target.kind,
          profileId: preflight.profile?.id ?? null,
          ...(preflight.target.acpAgentId == null
            ? {}
            : { acpAgentId: preflight.target.acpAgentId }),
        },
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
    fromLabel: switchLabel(runtime, fromKind, fromAcpAgentId),
    toKind: preflight.target.kind,
    toModel: preflight.toModel,
    toLabel: switchLabel(runtime, preflight.target.kind, preflight.target.acpAgentId),
    handoff: {
      includedItems: handoff.stats.includedItems,
      omittedItems: handoff.stats.omittedItems,
      truncated: handoff.stats.truncated,
      charCount: handoff.stats.charCount,
    },
    status: "switched",
  };
  runtime.chat.putTimelineItem(sessionId, switchItem, { runId: newRun.id });

  const updatedStored: StoredSession = {
    ...stored,
    kind: preflight.target.kind,
    acpAgentId: preflight.target.acpAgentId ?? null,
    agentSessionId: newAgentSessionId,
    launch: preflight.launch,
  };

  return startRunAndDispatchHandoff(runtime, {
    stored: updatedStored,
    runId: newRun.id,
    privateLaunch: preflight.privateLaunch,
    handoffText: handoff.text,
    handoffStats: handoff.stats,
    switchItem,
    userText,
    acceptedAt,
    ...(attachmentIds === undefined ? {} : { attachmentIds }),
    ...(reviewComments === undefined ? {} : { reviewComments }),
  });
}

async function startRunAndDispatchHandoff(
  runtime: SessionRuntime,
  input: {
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
    acceptedAt?: number | undefined;
    attachmentIds?: readonly string[];
    reviewComments?: readonly ReviewCommentRecord[];
  },
): Promise<string> {
  const { stored, runId, privateLaunch, handoffText, handoffStats, switchItem, userText } = input;
  const acceptedAt = input.acceptedAt ?? Date.now();
  try {
    await launchFrontend(runtime, stored, UNATTACHED_SIZE, "start", null, privateLaunch, runId);
    runtime.store.setState(stored.id, "running");
    runtime.changes.notify();
    await runtime.chat.waitReady(stored.id);
    const composed = composeHandoffPrompt(handoffText, userText);
    const subject = chatSubject(runtime, stored.id)!;
    const itemId = await runtime.chat.send(
      subject,
      composed,
      "prompt",
      input.attachmentIds,
      acceptedAt,
      input.reviewComments,
    );
    runtime.chat.runs.markActive(runId, {
      ...handoffStats,
      switchItemId: switchItem.id,
    });
    return itemId;
  } catch (error) {
    const reason = launchFailureReason(error);
    runtime.tools?.revoke(stored.id);
    await runtime.chat.stop(stored.id).catch(() => undefined);
    await runtime.openCodeServers.release(openCodeOwner(stored.id));
    runtime.chat.runs.markFailed(runId, {
      ...handoffStats,
      switchItemId: switchItem.id,
      pendingText: userText,
      pendingAcceptedAt: acceptedAt,
      ...(input.attachmentIds === undefined
        ? {}
        : { pendingAttachmentIds: [...input.attachmentIds] }),
      ...(input.reviewComments === undefined || input.reviewComments.length === 0
        ? {}
        : { pendingReviewComments: [...input.reviewComments] }),
      error: reason,
    });
    runtime.chat.putTimelineItem(
      stored.id,
      {
        ...switchItem,
        status: "failed",
        error: reason,
      },
      { runId },
    );
    runtime.store.setState(stored.id, "stopped");
    runtime.launchErrors.set(stored.id, reason);
    runtime.changes.notify();
    throw new ChatUnavailableError(reason, "exited");
  }
}
