import type { AgentKind } from "@corral/protocol/config";
import { isExecutable } from "../agents/executable-lookup.ts";
import type { ChatSubject } from "../chat/chat-errors.ts";
import { ChatLaunchError } from "../chat/chat-errors.ts";
import { AgentNotFoundError, LaunchSpawnError } from "./errors.ts";
import { redactLaunchError } from "./launch-diagnostics.ts";
import type { PrivateLaunchSpec } from "./private-launch.ts";
import { openCodeOwner, type Live, type SessionRuntime } from "./session-runtime.ts";
import { adoptDiscoveredAgentSessionId, type StoredSession } from "./session-store.ts";

export interface ChatFrontendLaunch {
  stored: StoredSession;
  kind: AgentKind;
  spec: PrivateLaunchSpec;
  env: Record<string, string>;
  statusToken: string;
  /** The single resume decision `launchFrontend` made, shared with the terminal leg. */
  resume: boolean;
  prompt: string | null;
  /** Staged ids already claimed to the session; the first turn carries them. */
  attachmentIds?: readonly string[];
  sensitiveValues: string[];
  explicitRunId?: string | null;
}

/**
 * Starts one chat session's frontend through its agent's driver. The executable, launch
 * environment and `CORRAL_*` variables are the same a terminal launch gets; the chat argv
 * (`--mode rpc`, the model flags, the session id) belongs to the driver, so this service knows no
 * agent's flags and a new driver adds no branch here. The prompt travels with the launch, not as
 * an argument: a driver hands it over only when the conversation turns out to be empty.
 */
export async function launchChat(
  runtime: SessionRuntime,
  launch: ChatFrontendLaunch,
): Promise<void> {
  const {
    stored,
    kind,
    spec,
    env,
    statusToken,
    resume,
    prompt,
    attachmentIds,
    sensitiveValues,
    explicitRunId,
  } = launch;
  const activeRun =
    explicitRunId != null
      ? runtime.chat.runs.get(explicitRunId)
      : runtime.chat.runs.ensureInitialRun({
          sessionId: stored.id,
          kind,
          profileId: stored.launch?.profile?.id ?? null,
          acpAgentId: stored.acpAgentId ?? null,
          model: stored.launch?.model ?? null,
          provider: stored.launch?.provider ?? null,
          agentSessionId: stored.agentSessionId,
          launchSpec: spec,
        });
  const runId = explicitRunId ?? activeRun?.id ?? null;
  // An imported active run must resume the recorded native conversation. A later switch, rewind
  // or fork creates a new run with `imported = false`, so strictness does not leak across it.
  const strictResume = activeRun?.imported === true;
  const command = spec.command;
  env["CORRAL_STATUS_URL"] = runtime.statusUrl(stored.id);
  env["CORRAL_STATUS_TOKEN"] = statusToken;
  if (!isExecutable(command, env["PATH"])) throw new AgentNotFoundError(command);
  const previous = runtime.live.get(stored.id);
  const owner = openCodeOwner("chat", stored.id);
  let server: { url: string; password: string } | undefined;
  try {
    if (kind === "opencode") server = await runtime.openCodeServer("chat", stored, command, env);
  } catch (error) {
    throw new LaunchSpawnError(
      stored.kind,
      error instanceof ChatLaunchError ? error.message : redactLaunchError(error, sensitiveValues),
    );
  }
  const live: Live = previous ?? {
    terminalId: null,
    chat: false,
    discovery: undefined,
    statusToken,
    chatStatusToken: statusToken,
    reportedOverHttp: false,
    standaloneOpenCode: false,
    openCodeServer: undefined,
    tuiIdentityToken: statusToken,
  };
  live.chat = true;
  live.chatStatusToken = statusToken;
  live.reportedOverHttp = false;
  live.standaloneOpenCode = false;
  try {
    await runtime.chat.launch({
      sessionId: stored.id,
      kind,
      ...(stored.acpAgentId == null ? {} : { acpAgentId: stored.acpAgentId }),
      command,
      cwd: stored.launchCwd,
      env,
      ...(spec.args.length === 0 ? {} : { instanceArgs: spec.args }),
      model: stored.launch?.model ?? null,
      provider: stored.launch?.provider ?? null,
      ...(stored.launch?.expectedModel === undefined
        ? {}
        : { expectedModel: stored.launch.expectedModel }),
      profileId: stored.launch?.profile?.id ?? null,
      ...(stored.launch?.profile?.revision === undefined
        ? {}
        : { profileRevision: stored.launch.profile.revision }),
      agentSessionId: stored.agentSessionId,
      // An ACP frontend assigns its own conversation id; both the session row and the active
      // `chat_runs` row keep it so a restart resumes the exact native ACP conversation.
      onAgentSessionId: (agentSessionId) => {
        if (runId !== null) runtime.chat.runs.updateAgentSessionId(runId, agentSessionId);
        if (adoptDiscoveredAgentSessionId(runtime.store, stored.id, agentSessionId))
          runtime.changes.notify();
      },
      runId,
      // The decision `launchFrontend` already made for this launch, shared with the terminal leg.
      how: resume ? "resume" : "start",
      strictResume,
      prompt,
      ...(attachmentIds === undefined ? {} : { attachments: attachmentIds }),
      ...(server === undefined ? {} : { server }),
      onStatus: (status) => {
        const current = runtime.live.get(stored.id);
        if (current?.chat && current.chatStatusToken === statusToken)
          runtime.setStatus(stored.id, status);
      },
      onExit: (reason) => {
        void runtime.openCodeServers.release(owner);
        if (reason !== null) runtime.launchErrors.set(stored.id, reason);
        void runtime.exitedByItself(stored.id, live, { chatStatusToken: statusToken });
      },
    });
  } catch (error) {
    await runtime.openCodeServers.release(owner);
    throw new LaunchSpawnError(
      stored.kind,
      error instanceof ChatLaunchError ? error.message : redactLaunchError(error, sensitiveValues),
    );
  }
  if (previous === undefined) runtime.statuses.delete(stored.id);
  runtime.live.set(stored.id, live);
  runtime.launchErrors.delete(stored.id);
}

/**
 * What the chat procedures need to know about a session, or undefined for an unknown id. The
 * chat drivers stay in `chat/`; this is the session facts they are keyed by.
 */
export function chatSubject(runtime: SessionRuntime, id: string): ChatSubject | undefined {
  const stored = runtime.store.get(id);
  return stored === undefined
    ? undefined
    : { sessionId: stored.id, kind: stored.kind, view: stored.view, state: stored.state };
}

/**
 * The subject of a chat prompt. A prompt in a settled task is new work, so the task becomes
 * active before the turn runs; the session itself keeps running, because settle never stopped it.
 */
export function promptSubject(runtime: SessionRuntime, id: string): ChatSubject | undefined {
  const stored = runtime.store.get(id);
  if (stored === undefined) return undefined;
  runtime.activate(stored.taskId);
  return {
    sessionId: stored.id,
    kind: stored.kind,
    view: stored.view,
    state: stored.state,
  };
}
