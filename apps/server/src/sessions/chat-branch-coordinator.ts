import type { ChatModelSelection, ChatSwitchTarget } from "@corral/protocol/chat";
import type {
  ChatForkInput,
  ChatForkOutput,
  ChatRewindInput,
  ChatRewindOutput,
  Task,
} from "@corral/protocol/rpc";
import type { AgentKind } from "@corral/protocol/config";
import { AGENTS } from "../agents/agents.ts";
import { buildChatHandoff } from "../chat/chat-handoff.ts";
import {
  ChatStaleEpochError,
  ChatTurnActiveError,
  ChatUnavailableError,
} from "../chat/chat-errors.ts";
import { newId } from "../storage/ids.ts";
import { SessionNotFoundError } from "./errors.ts";
import { preflightSwitchTarget, type PreflightSwitchResult } from "./chat-switch-coordinator.ts";
import { openCodeOwner, type SessionRuntime } from "./session-runtime.ts";
import type { StoredSession } from "./session-store.ts";

/**
 * The provider a fork runs. Without an explicit target it is the source's own launch choice,
 * including a configured ACP entry and the source's next-turn model/level/variant, so a fork is a
 * copy rather than a silent reset.
 */
function forkTarget(
  runtime: SessionRuntime,
  source: StoredSession,
  requested: ChatSwitchTarget | undefined,
): { target: ChatSwitchTarget; selection: ChatModelSelection | null } {
  if (source.kind === "shell") {
    throw new ChatUnavailableError("this session does not run as chat", "no-driver");
  }
  if (requested !== undefined) {
    return {
      target: requested,
      selection:
        requested.kind === "acp" || requested.model === undefined || requested.model === null
          ? null
          : {
              model: requested.model,
              level: requested.level ?? null,
              ...(requested.variant == null ? {} : { variant: requested.variant }),
            },
    };
  }
  const stored = runtime.chat.selection(source.id);
  const model =
    stored?.model ??
    (source.launch?.model == null
      ? undefined
      : { provider: source.launch.provider, id: source.launch.model });
  return {
    target: {
      kind: source.kind,
      profileId: source.launch?.profile?.id ?? null,
      profileRevision: source.launch?.profile?.revision ?? null,
      acpAgentId: source.acpAgentId ?? null,
      model: source.kind === "acp" ? null : (model ?? null),
      level: stored?.level ?? null,
      ...(stored?.variant == null ? {} : { variant: stored.variant }),
    },
    selection:
      source.kind === "acp" || model === undefined ? null : (stored ?? { model, level: null }),
  };
}

function requireAgentKind(kind: StoredSession["kind"]): AgentKind {
  if (kind === "shell") throw new ChatUnavailableError("a shell has no chat driver", "no-driver");
  return kind;
}

/**
 * Copies the active root-scope conversation at or before `upToSeq` into a new task bound to the
 * same workspace path as an external reference (`ownsWorktree = false`). The source task, session
 * and timeline are read only; deleting the fork can therefore never remove the source worktree.
 * The staged run's first prompt carries a budgeted handoff of exactly the copied items.
 */
export async function forkChat(
  runtime: SessionRuntime,
  input: ChatForkInput,
): Promise<ChatForkOutput> {
  const source = runtime.store.get(input.sessionId);
  if (source === undefined) throw new SessionNotFoundError(input.sessionId);
  if (source.view !== "chat" || source.kind === "shell") {
    throw new ChatUnavailableError("this session does not run as chat", "no-driver");
  }
  const scope = runtime.chat.rootScope(source.id);
  if (scope === undefined || scope.epoch !== input.epoch) throw new ChatStaleEpochError();
  const items = runtime.chat.activeItemsUpTo(source.id, input.upToSeq);
  if (items.at(-1)?.seq !== input.upToSeq) {
    throw new ChatStaleEpochError("This message is no longer in the conversation.");
  }
  const sourceTask = runtime.task(source.taskId);
  const { target, selection: requestedSelection } = forkTarget(runtime, source, input.target);
  const preflight: PreflightSwitchResult | undefined =
    input.target === undefined ? undefined : await preflightSwitchTarget(runtime, source, target);
  const launch = preflight?.launch ?? source.launch;
  const privateLaunch = preflight?.privateLaunch ?? runtime.launchSpec(source);
  if (privateLaunch === null) {
    throw new ChatUnavailableError("this session does not run as chat", "no-driver");
  }
  const kind = requireAgentKind(target.kind);
  const acpAgentId = kind === "acp" ? (target.acpAgentId ?? source.acpAgentId ?? null) : null;
  const toModel =
    preflight?.toModel ??
    (launch?.model == null ? null : { provider: launch.provider, id: launch.model });
  const selection: ChatModelSelection | null =
    kind === "acp"
      ? null
      : (requestedSelection ?? (toModel === null ? null : { model: toModel, level: null }));
  const handoff = buildChatHandoff({
    items: items.map((entry) => entry.item),
    fromKind: source.kind,
    toKind: kind,
    taskPrompt: sourceTask.prompt,
    workspacePath: source.launchCwd,
  });

  const task: Task = {
    id: newId(),
    projectId: sourceTask.projectId,
    title: input.title ?? sourceTask.title,
    titleSource: input.title === undefined ? sourceTask.titleSource : "user",
    prompt: sourceTask.prompt,
    primarySessionId: null,
    branch: sourceTask.branch,
    workspacePath: sourceTask.workspacePath,
    workspaceRevision: sourceTask.workspaceRevision,
    ownsWorktree: false,
    state: "active",
    seenAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    createdAt: Date.now(),
    ...(sourceTask.source === undefined ? {} : { source: sourceTask.source }),
  };
  runtime.taskEvents.taskForked(task);

  const sessionId = newId();
  const agentSessionId = AGENTS[kind].newSessionId();
  const stored: StoredSession = {
    id: sessionId,
    taskId: task.id,
    launchCwd: task.workspacePath,
    kind,
    view: "chat",
    agentSessionId,
    state: "stopped",
    label: null,
    createdAt: Date.now(),
    launch,
    acpAgentId,
  };
  let forkedItems = items;
  try {
    runtime.store.insert(
      stored,
      privateLaunch,
      selection === null
        ? undefined
        : () =>
            runtime.chat.initializeSelection(
              sessionId,
              { kind, profileId: launch?.profile?.id ?? null },
              selection,
              false,
            ),
    );
    // A copied user message keeps viewable images: clone the metadata rows onto the same blobs
    // and remap the item's refs, so deleting the source later cannot take the fork's images away.
    forkedItems = items.map((entry) => {
      const item = entry.item;
      if (item.kind !== "user-message" || item.attachments === undefined) return entry;
      if (item.attachments.length === 0) return entry;
      const attachments = runtime.chat.cloneAttachments(
        source.id,
        sessionId,
        item.attachments.map((attachment) => attachment.id),
      );
      return { ...entry, item: { ...item, attachments } };
    });
    for (const entry of forkedItems) runtime.chat.putRootItem(sessionId, entry.item);
  } catch (error) {
    // Nothing has been published yet, so the unpublished task and session rows are ours to take
    // back; a partial clone cascades with the session row.
    if (runtime.store.get(sessionId) !== undefined) runtime.store.delete(sessionId);
    runtime.tasks.delete(task.id);
    throw error;
  }
  runtime.tasks.setPrimarySession(task.id, sessionId);
  runtime.chat.runs.create({
    sessionId,
    kind,
    profileId: launch?.profile?.id ?? null,
    acpAgentId,
    model: toModel?.id ?? null,
    provider: toModel?.provider ?? null,
    agentSessionId,
    launchSpec: privateLaunch,
    status: "active",
    handoffMeta: {
      ...handoff.stats,
      forkFromSeq: input.upToSeq,
      ...(handoff.text === null ? {} : { pendingHandoff: handoff.text }),
    },
  });
  runtime.taskEvents.taskActivated(task.id);
  runtime.changes.notify();
  return {
    task: runtime.task(task.id),
    session: runtime.withTerminal(runtime.stored(sessionId)),
  };
}

/**
 * Removes the conversation after `keepUpToSeq` without touching Git or workspace files. A working
 * turn is refused rather than aborted; the live frontend resyncs before it is stopped, so watchers
 * see the kept tail under the new epoch, and the next prompt starts a fresh run whose handoff is
 * built from the kept rows only.
 */
export async function rewindChat(
  runtime: SessionRuntime,
  input: ChatRewindInput,
): Promise<ChatRewindOutput> {
  const stored = runtime.store.get(input.sessionId);
  if (stored === undefined) throw new SessionNotFoundError(input.sessionId);
  if (stored.view !== "chat" || stored.kind === "shell") {
    throw new ChatUnavailableError("this session does not run as chat", "no-driver");
  }
  if (
    runtime.chat.liveTurn(stored.id) === "working" ||
    runtime.delegation?.hasRunningForSession(stored.id) === true
  ) {
    throw new ChatTurnActiveError("The agent is still working; rewind it after the turn ends.");
  }
  const scope = runtime.chat.rootScope(stored.id);
  if (scope === undefined || scope.epoch !== input.epoch) throw new ChatStaleEpochError();

  const { epoch, retiredCount } = runtime.chat.rewindTimeline(stored.id, input.keepUpToSeq);
  runtime.chat.clearQueue(stored.id);
  await runtime.chat.stop(stored.id);
  // The stopped frontend's credential dies with it; the next run gets its own lease at launch.
  runtime.tools?.revoke(stored.id);
  await runtime.openCodeServers.release(openCodeOwner("chat", stored.id));

  const priorRun = runtime.chat.runs.active(stored.id);
  if (priorRun !== undefined) runtime.chat.runs.markEnded(priorRun.id);
  const items = runtime.chat.activeItemsUpTo(stored.id, input.keepUpToSeq);
  const task = runtime.tasks.get(stored.taskId);
  const kind = requireAgentKind(stored.kind);
  const handoff = buildChatHandoff({
    items: items.map((entry) => entry.item),
    fromKind: kind,
    toKind: kind,
    taskPrompt: task?.prompt ?? null,
    workspacePath: stored.launchCwd,
  });
  const privateLaunch = runtime.launchSpec(stored);
  if (privateLaunch === null) {
    throw new ChatUnavailableError("this session does not run as chat", "no-driver");
  }
  const agentSessionId = AGENTS[kind].newSessionId();
  runtime.chat.runs.create({
    sessionId: stored.id,
    kind,
    profileId: stored.launch?.profile?.id ?? null,
    acpAgentId: stored.acpAgentId ?? null,
    model: stored.launch?.model ?? null,
    provider: stored.launch?.provider ?? null,
    agentSessionId,
    launchSpec: privateLaunch,
    status: "active",
    handoffMeta: {
      ...handoff.stats,
      ...(handoff.text === null ? {} : { pendingHandoff: handoff.text }),
    },
  });
  runtime.store.setAgentSessionId(stored.id, agentSessionId);
  runtime.store.setState(stored.id, "stopped");
  runtime.changes.notify();
  return { epoch, keepUpToSeq: input.keepUpToSeq, retiredCount };
}
