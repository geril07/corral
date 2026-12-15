import type { ChatSwitchTarget, ChatTurnChoice } from "@corral/protocol/chat";
import { supportsModel } from "../agents/launch-capabilities.ts";
import { AGENTS } from "../agents/agents.ts";
import { ChatUnavailableError } from "../chat/chat-errors.ts";
import { SessionNotFoundError } from "./errors.ts";
import { launchFailureReason } from "./launch-diagnostics.ts";
import { preflightSwitchTarget } from "./chat-switch-coordinator.ts";
import { launchFrontend } from "./session-launch.ts";
import { openCodeOwner, UNATTACHED_SIZE, type SessionRuntime } from "./session-runtime.ts";

/**
 * Sends the first turn a definite pre-dispatch launch failure kept. The pending row is removed
 * before the new frontend starts, so a second click cannot dispatch it again; if this launch also
 * fails before dispatch, the same row is put back for another explicit attempt.
 */
export async function retryFirstTurnChat(
  runtime: SessionRuntime,
  sessionId: string,
  override?: ChatSwitchTarget,
): Promise<void> {
  const stored = runtime.store.get(sessionId);
  if (stored === undefined) throw new SessionNotFoundError(sessionId);
  if (stored.kind === "shell") {
    throw new ChatUnavailableError("this session does not run as chat", "no-driver");
  }
  const pending = runtime.pendingFirstTurns.get(sessionId);
  if (pending === null) {
    throw new ChatUnavailableError(
      "this session has no failed first message to retry",
      "not-started",
    );
  }
  const target: ChatTurnChoice = override ?? pending.target;
  // Editing the failed turn's target is an explicit model selection in this conversation.
  if (override !== undefined && target.model !== null) {
    const scope = {
      kind: target.kind,
      profileId: target.profileId,
      ...(target.acpAgentId == null ? {} : { acpAgentId: target.acpAgentId }),
    };
    runtime.chat.rememberModelSelection({
      kind: target.kind,
      profileId: target.profileId,
      profileRevision: target.profileRevision,
      ...(target.acpAgentId == null ? {} : { acpAgentId: target.acpAgentId }),
      model: target.model,
    });
    if (target.variant !== undefined) {
      runtime.chat.rememberChoice(scope, target.model, { level: null, variant: target.variant });
    } else if (target.level !== null) {
      runtime.chat.rememberChoice(scope, target.model, { level: target.level, variant: null });
    }
  }
  // Preflight proves the target before anything is stopped or consumed.
  const preflight = await preflightSwitchTarget(runtime, stored, target);
  if (pending.attachmentIds.length > 0) {
    runtime.chat.resolveAttachments(sessionId, pending.attachmentIds);
  }
  runtime.activate(stored.taskId);

  const previous = runtime.live.get(sessionId);
  if (previous?.chat === true || runtime.chat.hasLiveFrontend(sessionId)) {
    await runtime.chat.stop(sessionId);
    await runtime.openCodeServers.release(openCodeOwner(sessionId));
  }

  // Removed before the launch can observe the row: a repeated click finds nothing to send.
  runtime.pendingFirstTurns.delete(sessionId);
  let runId: string | undefined;
  try {
    const previousActive = runtime.chat.runs.active(sessionId);
    if (previousActive !== undefined) runtime.chat.runs.markEnded(previousActive.id);
    const agentSessionId = AGENTS[target.kind].newSessionId();
    const run = runtime.chat.runs.create({
      sessionId,
      kind: target.kind,
      profileId: preflight.profile?.id ?? null,
      acpAgentId: target.acpAgentId ?? null,
      model: preflight.toModel?.id ?? null,
      provider: preflight.toModel?.provider ?? null,
      agentSessionId,
      launchSpec: preflight.privateLaunch,
      status: "active",
    });
    runId = run.id;
    runtime.store.updateProviderSwitch(sessionId, {
      kind: target.kind,
      acpAgentId: target.acpAgentId ?? null,
      agentSessionId,
      launch: preflight.launch,
      privateLaunch: preflight.privateLaunch,
    });
    runtime.chat.clearStagedSwitch(sessionId);
    runtime.chat.clearSelection(sessionId);
    if (target.model !== null) {
      const explicit = override !== undefined || pending.remembered !== true;
      if (explicit || !supportsModel(target.kind)) {
        runtime.chat.initializeSelection(
          sessionId,
          {
            kind: target.kind,
            profileId: preflight.profile?.id ?? null,
            ...(target.acpAgentId == null ? {} : { acpAgentId: target.acpAgentId }),
          },
          {
            model: target.model,
            level: target.level ?? null,
            ...(target.variant === undefined ? {} : { variant: target.variant }),
          },
          explicit,
        );
      }
    }
    const updated: typeof stored = {
      ...stored,
      kind: target.kind,
      acpAgentId: target.kind === "acp" ? (target.acpAgentId ?? null) : null,
      agentSessionId,
      launch: preflight.launch,
    };
    await launchFrontend(
      runtime,
      updated,
      UNATTACHED_SIZE,
      "start",
      pending.text,
      preflight.privateLaunch,
      runId,
      pending.attachmentIds,
    );
  } catch (error) {
    const reason = launchFailureReason(error);
    runtime.tools?.revoke(sessionId);
    if (runId !== undefined) runtime.chat.runs.markFailed(runId, null);
    runtime.pendingFirstTurns.set(sessionId, {
      ...pending,
      target,
      error: reason,
      ...(override === undefined ? {} : { remembered: false }),
    });
    runtime.launchErrors.set(sessionId, reason);
    runtime.store.setState(sessionId, "stopped");
    runtime.changes.notify();
    throw new ChatUnavailableError(reason, "exited");
  }
  runtime.store.setState(sessionId, "running");
  runtime.changes.notify();
}
