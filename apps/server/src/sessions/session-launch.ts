import type { ChatPendingFirstTurn, ChatTurnChoice } from "@corral/protocol/chat";
import type {
  ChatReloadOutput,
  Session,
  SessionKind,
  TaskAgent,
  TerminalSize,
} from "@corral/protocol/rpc";
import { AGENTS } from "../agents/agents.ts";
import {
  ChatTurnActiveError,
  ChatUnavailableError,
  type ChatSubject,
} from "../chat/chat-errors.ts";
import { TaskAttachmentsUnsupportedError } from "../tasks/errors.ts";
import { workspaceExists } from "../files/file-access.ts";
import { ImportSourceReadError } from "../imports/errors.ts";
import { WorkspaceMissingError } from "../files/errors.ts";
import { newId } from "../storage/ids.ts";
import { newStatusToken } from "../status/status-token.ts";
import {
  AcpAgentKindMismatchError,
  AgentDisabledError,
  AlreadyRunningError,
  LaunchSpawnError,
  LaunchViewUnsupportedError,
  NativeSessionNotFoundError,
  SessionNotFoundError,
  TaskAgentExistsError,
} from "./errors.ts";
import { launchDiagnostic, launchFailureReason } from "./launch-diagnostics.ts";
import { chatSubject, launchChat } from "./chat-launch.ts";
import type { PrivateLaunchSpec } from "./private-launch.ts";
import {
  UNATTACHED_SIZE,
  openCodeOwner,
  type SessionRuntime,
  type SessionStartChoice,
} from "./session-runtime.ts";
import { launchTerminal } from "./terminal-session.ts";
import type { StoredSession } from "./session-store.ts";

export function startSession(
  runtime: SessionRuntime,
  taskId: string,
  kind: SessionKind,
  size: TerminalSize,
  choice: SessionStartChoice,
  keepFailedLaunch: boolean,
): Promise<Session> {
  return start(runtime, taskId, kind, size, choice, keepFailedLaunch);
}

/**
 * Starts the agent session a task was created with, before any client is attached. Unlike
 * `start`, a launch that fails keeps the session: it stays `stopped` with its launch error, so the
 * task keeps what the user made and can start it again. Nothing here throws for the launch
 * itself; the caller keeps the task either way.
 */
export function startPrimarySession(
  runtime: SessionRuntime,
  taskId: string,
  agent: TaskAgent,
  prompt: string | null,
  attachments?: { ownerId: string; ids: readonly string[] },
): Promise<Session> {
  return start(
    runtime,
    taskId,
    agent.kind,
    UNATTACHED_SIZE,
    {
      profileId: agent.profileId,
      acpAgentId: agent.acpAgentId,
      expectedProfileRevision: agent.expectedProfileRevision,
      model: agent.model,
      expectedModel: agent.expectedModel,
      thinking: agent.thinking,
      prompt: prompt ?? undefined,
      ...(attachments === undefined ? {} : { attachments }),
      view: agent.view,
    },
    true,
  );
}

/**
 * The exact first turn a launch was made with. A failure before `launchFrontend` hands the
 * prompt to a driver is the only case that keeps it for retry, so the text and files here are
 * what the agent has definitely not received.
 */
function pendingFirstTurn(
  kind: Exclude<SessionKind, "shell">,
  stored: StoredSession,
  choice: SessionStartChoice,
  error: string,
): ChatPendingFirstTurn | null {
  const attachmentIds = choice.attachments?.ids ?? [];
  const text = choice.prompt ?? (attachmentIds.length > 0 ? "" : null);
  if (text === null) return null;
  const launchModel = stored.launch?.model ?? null;
  const model =
    choice.expectedModel ??
    choice.thinking?.model ??
    (launchModel === null ? null : { provider: stored.launch?.provider ?? null, id: launchModel });
  const target: ChatTurnChoice = {
    kind,
    profileId: stored.launch?.profile?.id ?? null,
    profileRevision: stored.launch?.profile?.revision ?? null,
    ...(kind === "acp" ? { acpAgentId: stored.acpAgentId ?? null } : {}),
    model,
    level: choice.thinking?.level ?? null,
    ...(choice.thinking?.variant === undefined ? {} : { variant: choice.thinking.variant }),
  };
  return {
    text,
    attachmentIds: [...attachmentIds],
    target,
    error,
    remembered: choice.thinking?.remembered === true,
  };
}

/**
 * A kept first turn must be sent by its explicit retry, never by a launch path that would drop
 * its files or clear it behind the user's back.
 */
function refusePendingBypass(runtime: SessionRuntime, id: string): void {
  if (runtime.pendingFirstTurns.get(id) !== null) {
    throw new ChatUnavailableError(
      "Retry the failed first message before continuing this session.",
      "not-started",
    );
  }
}

async function start(
  runtime: SessionRuntime,
  taskId: string,
  kind: SessionKind,
  size: TerminalSize,
  choice: SessionStartChoice,
  keepFailedLaunch: boolean,
): Promise<Session> {
  const task = runtime.task(taskId);
  if (kind !== "shell") {
    const existingAgent = runtime.store.agentSessionForTask(taskId);
    if (existingAgent !== undefined) {
      throw new TaskAgentExistsError(taskId, existingAgent.id);
    }
  }
  runtime.activate(taskId);
  // The requested view, until `viewFor` resolves it. A task created with a view this build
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
    acpAgentId: kind === "acp" ? (choice.acpAgentId ?? null) : null,
  };
  let privateLaunch: PrivateLaunchSpec | null = null;
  let inserted = false;
  let claimedAttachments = false;
  try {
    stored.view = runtime.viewFor(kind, choice.view);
    if (choice.attachments !== undefined && (stored.view !== "chat" || kind === "shell"))
      throw new TaskAttachmentsUnsupportedError();
    if (kind !== "acp" && choice.acpAgentId !== undefined)
      throw new AcpAgentKindMismatchError(kind);
    // A disabled agent is not offered anywhere; a new launch of it is refused rather than run
    // behind the pickers' back. An existing session can still be stopped and resumed. Inside
    // the try, so a task created with one keeps its stopped session like any failed launch.
    // A configured ACP agent carries its own enabled flag; `newLaunchSpec` reads it precisely.
    if (kind !== "shell" && kind !== "acp" && !runtime.agentEnabled(kind))
      throw new AgentDisabledError(kind);
    const profile = choice.profileId === undefined ? undefined : runtime.profile(choice.profileId);
    stored.launch = runtime.launchSnapshot(kind, profile, choice);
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
      // Antigravity and a configured ACP agent choose the model on the session, not on the launch
      // command, so any catalog row offered for that instance is a valid request to carry.
      const sessionConfigMatches =
        (kind === "antigravity" || kind === "acp") &&
        stored.view === "chat" &&
        (thinking === undefined ||
          (thinking.model.id === expected.id && thinking.model.provider === expected.provider));
      if (!launchMatches && !conversationMatches && !sessionConfigMatches) {
        throw new LaunchSpawnError(kind, "This launch cannot confirm the selected model.");
      }
      stored.launch = {
        ...(stored.launch ?? { kind, profile: null, model: null, provider: null, env: [] }),
        expectedModel: expected,
      };
    }
    privateLaunch =
      kind === "shell" ? null : runtime.newLaunchSpec(kind, profile, choice.acpAgentId);
    const attachmentOnly =
      choice.attachments !== undefined &&
      choice.attachments.ids.length > 0 &&
      (choice.prompt === undefined || choice.prompt.trim() === "");
    const prompt = attachmentOnly ? "" : runtime.promptFor(kind, choice.prompt);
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
      } else if (kind === "antigravity" || kind === "acp") {
        if (
          stored.view !== "chat" ||
          thinking.level === undefined ||
          thinking.variant !== undefined ||
          thinking.model.id !== expected?.id
        )
          throw new LaunchSpawnError(
            kind,
            "This launch cannot apply the selected model and thinking level.",
          );
      } else {
        throw new LaunchSpawnError(kind, "This agent cannot select a level before launch.");
      }
    }
    if (
      (kind === "claude" || kind === "antigravity" || kind === "acp") &&
      thinking?.level !== undefined &&
      thinking.remembered !== true
    ) {
      // A ready catalog is the pre-spawn refusal. A failed discovery is not evidence that the
      // level is gone, so it must not block an otherwise valid configured launch; the live
      // driver revalidates before the first prompt.
      const catalog = await runtime.modelCatalog?.catalog({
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
        ? runtime.chat.rememberedChoice({ kind, profileId: profile?.id ?? null }, expected)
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
    runtime.store.insert(
      stored,
      privateLaunch,
      kind !== "shell" &&
        (selectionThinking !== undefined || (kind === "opencode" && expected !== undefined))
        ? () =>
            runtime.chat.initializeSelection(
              stored.id,
              { kind, profileId: profile?.id ?? null },
              selectionThinking ?? { model: expected!, level: null },
              thinking !== undefined && thinking.remembered !== true,
            )
        : undefined,
    );
    inserted = true;
    if (choice.attachments !== undefined) {
      runtime.chat.claimStagedAttachments(
        choice.attachments.ownerId,
        choice.attachments.ids,
        stored.id,
      );
      claimedAttachments = true;
    }
    await launchFrontend(
      runtime,
      stored,
      size,
      "start",
      prompt,
      privateLaunch,
      undefined,
      choice.attachments?.ids,
    );
  } catch (error) {
    runtime.chat.cancelInitialSelection(stored.id);
    // A start that finds the workspace gone keeps its session like a primary creation does:
    // the pane then names the sentence instead of the raw PTY line a missing cwd prints.
    if (!keepFailedLaunch && !(error instanceof WorkspaceMissingError)) {
      runtime.tools?.revoke(stored.id);
      if (inserted) runtime.store.delete(stored.id);
      throw error;
    }
    const reason = launchFailureReason(error);
    const failed: StoredSession = { ...stored, state: "stopped" };
    runtime.tools?.revoke(failed.id);
    if (inserted) runtime.store.setState(failed.id, "stopped");
    else runtime.store.insert(failed, privateLaunch);
    // A failure before the try claimed the staged files (a disabled agent, an invalid launch
    // snapshot) still has the session row now, so claim them to it. Without this the pending turn
    // would name uploads no session owns; a claim failure leaves no retry rather than a broken one.
    if (!claimedAttachments && choice.attachments !== undefined) {
      try {
        runtime.chat.claimStagedAttachments(
          choice.attachments.ownerId,
          choice.attachments.ids,
          failed.id,
        );
        claimedAttachments = true;
      } catch {
        claimedAttachments = false;
      }
    }
    runtime.launchErrors.set(failed.id, reason);
    // This throw happened before `launchFrontend` handed the first turn to a live driver, so the
    // prompt is definitely unsent. An ambiguous post-start failure never reaches this branch.
    if (keepFailedLaunch && kind !== "shell" && failed.view === "chat") {
      const pending =
        choice.attachments !== undefined && !claimedAttachments
          ? null
          : pendingFirstTurn(kind, failed, choice, reason);
      if (pending !== null) runtime.pendingFirstTurns.set(failed.id, pending);
    }
    runtime.changes.notify();
    console.error(
      `corral-server: could not start ${keepFailedLaunch ? "the primary session" : "a session"} of task ${taskId} (${kind}): ${reason}`,
      launchDiagnostic(error),
    );
    return runtime.withTerminal(failed);
  }
  runtime.changes.notify();
  return runtime.withTerminal(stored);
}

/**
 * Starts a stopped session again. `prompt` is used only when the agent has no conversation to
 * resume and starts one instead — Claude Code that failed before writing its transcript — so the
 * caller decides whether to hand it over again; a real resume drops it. The task's primary
 * session gets its task's prompt again by itself: that is the work the task was made for, and
 * only a start that never reached the agent gets it.
 */
export async function restartSession(
  runtime: SessionRuntime,
  id: string,
  size: TerminalSize,
  choice: { prompt?: string | undefined } = {},
): Promise<Session> {
  const stored = runtime.stored(id);
  if (stored.state === "running") throw new AlreadyRunningError(id);
  refusePendingBypass(runtime, id);
  // Starting work in a settled task is new work: the task becomes active before the restart,
  // so no client keeps the session it is watching marked as shelved.
  runtime.activate(stored.taskId);
  const prompt = runtime.promptFor(stored.kind, choice.prompt ?? runtime.taskPrompt(stored));
  // The exited terminal of a session that stopped by itself stays listed until now; a chat
  // session is stopped before anything new spawns, so one session never has two writers.
  const previous = runtime.live.get(id);
  // Read before the launch: the live record is one object per session, and the launch replaces
  // its terminal id in place.
  const exitedTerminal = previous?.terminalId ?? null;
  if (previous?.chat) {
    await runtime.chat.stop(id);
    await runtime.openCodeServers.release(openCodeOwner("chat", id));
  }
  try {
    await runtime.importedSourceGuard?.(id);
    await launchFrontend(runtime, stored, size, "resume", prompt);
  } catch (error) {
    const reason = launchFailureReason(error);
    runtime.tools?.revoke(stored.id);
    runtime.launchErrors.set(id, reason);
    runtime.changes.notify();
    console.error(
      `corral-server: could not restart session ${stored.id} (${stored.kind}): ${reason}`,
      launchDiagnostic(error),
    );
    throw error;
  }
  if (exitedTerminal !== null) await runtime.terminals.close(exitedTerminal);
  runtime.store.setState(id, "running");
  runtime.changes.notify();
  return runtime.withTerminal({ ...stored, state: "running" });
}

/**
 * Ensures a chat session has a live frontend ready to accept `chat.send`: if the session is
 * `stopped` or `unresumable` (exited), transparently resumes it and waits for preparation before
 * returning the running subject.
 */
export async function resumeChatForSend(
  runtime: SessionRuntime,
  id: string,
): Promise<ChatSubject | undefined> {
  const stored = runtime.store.get(id);
  if (stored === undefined) return undefined;
  refusePendingBypass(runtime, id);
  runtime.activate(stored.taskId);
  if (stored.view !== "chat" || stored.kind === "shell") {
    return {
      sessionId: stored.id,
      kind: stored.kind,
      view: stored.view,
      state: stored.state,
    };
  }
  if (stored.state !== "running" || !runtime.chat.hasLiveFrontend(id)) {
    const previous = runtime.live.get(id);
    const exitedTerminal = previous?.terminalId ?? null;
    if (previous?.chat) {
      await runtime.chat.stop(id);
      await runtime.openCodeServers.release(openCodeOwner("chat", id));
    }
    try {
      await runtime.importedSourceGuard?.(id);
      await launchFrontend(runtime, stored, UNATTACHED_SIZE, "resume", null);
    } catch (error) {
      const reason = launchFailureReason(error);
      runtime.tools?.revoke(stored.id);
      runtime.launchErrors.set(id, reason);
      runtime.changes.notify();
      if (error instanceof NativeSessionNotFoundError || error instanceof ImportSourceReadError)
        throw error;
      throw new ChatUnavailableError(reason, "exited");
    }
    if (exitedTerminal !== null) await runtime.terminals.close(exitedTerminal);
    runtime.store.setState(id, "running");
    runtime.changes.notify();
    try {
      await runtime.chat.waitReady(id);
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
}

/**
 * `chat.reload`: stops and reopens a structured chat session's live frontend, which refreshes
 * skills, MCPs, login and the model catalog, then lets the new driver reconcile trailing native
 * turns. A working turn is refused before anything is stopped, so reload never aborts it.
 */
export async function reloadChat(runtime: SessionRuntime, id: string): Promise<ChatReloadOutput> {
  const stored = runtime.store.get(id);
  if (stored === undefined) throw new SessionNotFoundError(id);
  if (stored.view !== "chat" || stored.kind === "shell")
    throw new ChatUnavailableError("this session does not run as chat", "no-driver");
  if (!runtime.chat.hasDriver(stored.kind))
    throw new ChatUnavailableError(`the ${stored.kind} agent has no chat driver`, "no-driver");
  refusePendingBypass(runtime, id);
  if (runtime.chat.liveTurn(id) === "working") throw new ChatTurnActiveError();
  // A stopped or exited session has no frontend; both still reopen through a resume launch.
  await runtime.chat.stop(id);
  await runtime.openCodeServers.release(openCodeOwner("chat", id));
  try {
    await runtime.importedSourceGuard?.(id);
    await launchFrontend(runtime, stored, UNATTACHED_SIZE, "resume", null);
  } catch (error) {
    const reason = launchFailureReason(error);
    runtime.tools?.revoke(stored.id);
    runtime.launchErrors.set(id, reason);
    runtime.changes.notify();
    if (error instanceof NativeSessionNotFoundError || error instanceof ImportSourceReadError)
      throw error;
    throw new ChatUnavailableError(reason, "exited");
  }
  runtime.store.setState(id, "running");
  runtime.changes.notify();
  try {
    await runtime.chat.waitReady(id);
  } catch (error) {
    throw new ChatUnavailableError(
      error instanceof Error ? error.message : String(error),
      "exited",
    );
  }
  return runtime.chat.reload(chatSubject(runtime, id)!);
}

/** Starts a stopped session again, an agent resumed; one that cannot start becomes `stopped`. */
export async function relaunchSession(
  runtime: SessionRuntime,
  stored: StoredSession,
): Promise<void> {
  try {
    // Starting it again would open a new conversation, which the user did not ask for.
    if (stored.kind === "codex" && stored.agentSessionId === null) {
      runtime.tools?.revoke(stored.id);
      runtime.store.setState(stored.id, "unresumable");
      return;
    }
    // A restored primary session whose agent never wrote a conversation starts one, and only
    // that launch takes the prompt; a real resume drops it inside `launchFrontend`.
    await launchFrontend(
      runtime,
      stored,
      UNATTACHED_SIZE,
      "resume",
      runtime.taskPrompt(stored) ?? null,
    );
    runtime.store.setState(stored.id, "running");
  } catch (error) {
    const reason = launchFailureReason(error);
    runtime.tools?.revoke(stored.id);
    runtime.launchErrors.set(stored.id, reason);
    console.error(
      `corral-server: could not restore session ${stored.id} (${stored.kind}): ${reason}`,
      launchDiagnostic(error),
    );
    runtime.store.setState(stored.id, "stopped");
  }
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
export async function launchFrontend(
  runtime: SessionRuntime,
  stored: StoredSession,
  size: TerminalSize,
  how: "start" | "resume",
  prompt: string | null = null,
  privateLaunch?: PrivateLaunchSpec | null,
  runId?: string | null,
  attachmentIds?: readonly string[],
): Promise<void> {
  const adapter = stored.kind === "shell" ? undefined : AGENTS[stored.kind];
  // node-pty does not throw for a missing cwd: the child prints `chdir(2) failed` and exits 1.
  // So the workspace is checked before a terminal, an agent server or a chat child is acquired.
  if (!(await workspaceExists(stored.launchCwd))) {
    throw new WorkspaceMissingError(stored.launchCwd, stored.kind);
  }
  const spec = runtime.launchSpec(stored, privateLaunch);
  const statusToken = newStatusToken();
  const tuiIdentityToken = newStatusToken();
  const { env, sensitiveValues } = runtime.launchEnv(stored);
  // Registered before the process exists, so its first tool call finds an identity. Only the
  // agents wired to receive a scoped credential get one; a lease left on a kind with no
  // integration would be an unused secret.
  // Antigravity's ACP chat passes Corral's MCP server as an ACP `mcpServers` entry; its plain
  // terminal has no such wiring, so an unused credential is not registered for it.
  const toolAccess =
    stored.kind === "claude" ||
    stored.kind === "codex" ||
    ((stored.kind === "antigravity" || stored.kind === "acp") && stored.view === "chat")
      ? runtime.tools?.begin(stored.id, stored.taskId, stored.launchCwd, {
          delegationAllowed: stored.view === "chat",
        })
      : undefined;
  if (toolAccess !== undefined) Object.assign(env, toolAccess.env);
  // One resume decision for both legs: how the frontend opens the conversation, decided by the
  // agent adapter (`AgentAdapter.hasConversation`). The chat leg cannot disagree with the
  // terminal leg, and a revert to the raw `how` is caught by the service test.
  const recordedConversationId = stored.agentSessionId;
  const resumable =
    adapter !== undefined &&
    how === "resume" &&
    recordedConversationId !== null &&
    (adapter.hasConversation?.(recordedConversationId, env) ?? true);
  // An imported binding must keep the exact native conversation. Falling back to a start would
  // silently create a second conversation under the same task, so it is a refusal instead.
  const importedRun = runtime.chat.runs.active(stored.id)?.imported === true;
  const importedTerminal =
    stored.view === "terminal" && runtime.importedSession?.(stored.id) === true;
  if ((importedRun || importedTerminal) && !resumable) {
    throw new NativeSessionNotFoundError(stored.kind as Exclude<SessionKind, "shell">);
  }
  if (stored.view === "chat") {
    // A chat view is only created for an agent with a driver, and a shell never has one.
    if (stored.kind === "shell") throw new LaunchViewUnsupportedError(stored.kind, stored.view);
    await launchChat(runtime, {
      stored,
      kind: stored.kind,
      spec: spec!,
      env,
      statusToken,
      resume: resumable,
      prompt,
      sensitiveValues,
      ...(runId === undefined ? {} : { explicitRunId: runId }),
      ...(attachmentIds === undefined ? {} : { attachmentIds }),
    });
    return;
  }
  await launchTerminal(runtime, {
    stored,
    size,
    spec,
    toolAccess,
    env,
    statusToken,
    tuiIdentityToken,
    resumable,
    prompt,
    sensitiveValues,
  });
}
