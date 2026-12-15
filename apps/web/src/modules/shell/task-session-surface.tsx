import type { CorralClient } from "@corral/client/corral-client";
import { describeSessionState } from "@corral/client/session-state";
import type { ResolvedKeymap } from "@corral/client/resolve-keymap";
import type {
  ChatAssistantMessage,
  ChatSubagentDescriptor,
  ChatUserMessage,
} from "@corral/protocol/chat";
import type { AcpAgentDefinition, LaunchProfile } from "@corral/protocol/config";
import type { AgentKind, Session, TerminalInfo, TerminalSize } from "@corral/protocol/rpc";
import { useSyncExternalStore } from "react";
import type { Dispatch, Ref, SetStateAction } from "react";
import { Alert, AlertDescription, Button } from "../../common/ui/index.ts";
import {
  ChatView,
  type ChatFiles,
  type ChatSessionHandle,
  type ChatTranscriptStore,
  type StagedProviderSwitch,
} from "../chat/index.ts";
import { bindingOf, formatBinding } from "../keymap/index.ts";
import { StoppedSession } from "../sessions/index.ts";
import { TerminalView } from "../terminal/index.ts";

/** The capabilities the composer and the choice dialogs read for the focused agent. */
export interface ChatDriverInfo {
  kind: AgentKind;
  attachments?: boolean | undefined;
  steer: boolean;
  followUp: boolean;
  modelSwitch: boolean;
  modelRefresh?: boolean | undefined;
  reasoningLevels: boolean;
  variants?: boolean | undefined;
}

export interface TaskSessionSurfaceProps {
  client: CorralClient;
  session: Session;
  hasInitialPrompt?: boolean;
  autoFocus: boolean;
  chat: ChatSessionHandle | undefined;
  files: ChatFiles | undefined;
  memory: ChatTranscriptStore;
  draft: string;
  onDraftChange: Dispatch<SetStateAction<string>>;
  driver: ChatDriverInfo | undefined;
  /** The name the tab strip shows for this session; a stopped pane heads with it too. */
  sessionLabel: string;
  chatLabel: string;
  canChooseAgent: boolean;
  stagedSwitch: StagedProviderSwitch | null;
  stagedProfiles: readonly LaunchProfile[];
  stagedAcpAgents: Readonly<Record<string, AcpAgentDefinition>>;
  onStageSwitch: (next: StagedProviderSwitch | null) => Promise<void>;
  onCancelStagedSwitch: () => void;
  /** Sends a kept first turn once; the workspace reports a refusal beside the pane. */
  onRetryFirstTurn?: (() => void) | undefined;
  /** Opens the launch picker for a kept first turn so the retry can run on another target. */
  onChangeFirstTurnTarget?: (() => void) | undefined;
  terminal: TerminalInfo | undefined;
  keymap: ResolvedKeymap;
  onRestart: () => void;
  onFit: (size: TerminalSize) => void;
  modelAnchor?: Ref<HTMLButtonElement> | undefined;
  reasoningAnchor?: Ref<HTMLButtonElement> | undefined;
  onChangeModel: () => void;
  onChangeReasoning: () => void;
  onChooseLevel: (level: string) => void;
  /** A search hit to reveal in this session, when the hit names this one. */
  reveal?:
    | {
        readonly subagentId: string | null;
        readonly itemId: string;
        readonly seq: number;
        readonly query?: string | undefined;
        readonly nonce: number;
      }
    | undefined;
  onForkMessage?: ((item: ChatAssistantMessage) => Promise<void>) | undefined;
  onRewindMessage?: ((item: ChatUserMessage) => void) | undefined;
  /** A subagent row: the workspace opens the child conversation in its own tab. */
  onOpenSubagent?: ((subagent: ChatSubagentDescriptor) => void) | undefined;
}

/**
 * Why a stopped chat cannot run, and the one action that sends a kept first turn. It reads the
 * persisted failure too: after a server restart the in-memory launch error is gone, but the
 * pending row still names what went wrong.
 */
export function StoppedChatNotice({
  session,
  onRestart,
  onRetryFirstTurn,
  onChangeFirstTurnTarget,
}: {
  session: Session;
  onRestart: () => void;
  onRetryFirstTurn: () => void;
  onChangeFirstTurnTarget?: (() => void) | undefined;
}) {
  const state = describeSessionState(session);
  const failure = session.launchError ?? session.pendingFirstTurn?.error ?? null;
  // A stopped conversation is not a problem to announce: the composer's next message starts it,
  // and T3 has no separate stopped banner either. Only a failure, a kept first turn, or a
  // conversation that cannot resume needs a decision here.
  if (
    (failure === null || failure === "") &&
    session.pendingFirstTurn == null &&
    state.badge === "stopped"
  )
    return null;
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      {failure !== null && failure !== "" && (
        <div className="w-full">
          <Alert variant="destructive">
            <AlertDescription>{failure}</AlertDescription>
          </Alert>
        </div>
      )}
      {state.badge !== undefined && (
        <span role="status" className="capitalize">
          {state.badge}
        </span>
      )}
      {session.pendingFirstTurn != null ? (
        <>
          <Button type="button" variant="outline" size="sm" onClick={onRetryFirstTurn}>
            Retry first message
          </Button>
          {onChangeFirstTurnTarget !== undefined && (
            <Button type="button" variant="ghost" size="sm" onClick={onChangeFirstTurnTarget}>
              Change target
            </Button>
          )}
        </>
      ) : (
        state.action !== undefined && (
          <Button type="button" variant="outline" size="sm" onClick={onRestart}>
            {state.action}
          </Button>
        )
      )}
    </div>
  );
}

/**
 * One session tab's surface: its chat composer, its terminal-backed chat overlay, its terminal,
 * or the stopped pane that names why it is not running. The tabs decide which one is mounted.
 */
export function TaskSessionSurface({
  hasInitialPrompt = false,
  client,
  session,
  autoFocus,
  chat,
  files,
  memory,
  draft,
  onDraftChange,
  driver,
  sessionLabel,
  chatLabel,
  canChooseAgent,
  stagedSwitch,
  stagedProfiles,
  stagedAcpAgents,
  onStageSwitch,
  onCancelStagedSwitch,
  onRetryFirstTurn,
  onChangeFirstTurnTarget,
  terminal,
  keymap,
  onRestart,
  onFit,
  modelAnchor,
  reasoningAnchor,
  onChangeModel,
  onChangeReasoning,
  onChooseLevel,
  reveal,
  onForkMessage,
  onRewindMessage,
  onOpenSubagent,
}: TaskSessionSurfaceProps) {
  const connection = useSyncExternalStore(
    client.connection.state.subscribe,
    client.connection.state.getSnapshot,
  );
  // The exit effect closes a shell tab; render nothing for the frame before it does. A failed
  // launch keeps its stopped pane, which is where the reason is shown.
  const shellOver =
    session.kind === "shell" &&
    session.launchError == null &&
    (session.state !== "running" || terminal?.exit != null);
  if (shellOver) return null;
  if (session.kind !== "shell" && chat !== undefined) {
    if (files === undefined) return null;
    const running = session.state === "running";
    const stoppedNotice = running ? undefined : (
      <StoppedChatNotice
        session={session}
        onRestart={onRestart}
        onRetryFirstTurn={onRetryFirstTurn ?? (() => void chat.retryFirstTurn())}
        onChangeFirstTurnTarget={onChangeFirstTurnTarget}
      />
    );
    return (
      <ChatView
        key={session.id}
        store={chat.store}
        hasInitialPrompt={hasInitialPrompt}
        sessionId={session.id}
        sessionLabel={chatLabel}
        connected={connection.status === "connected"}
        onRefresh={running ? chat.refresh : undefined}
        supportsAttachments={driver?.attachments}
        memory={memory}
        draft={draft}
        autoFocus={autoFocus}
        onDraftChange={onDraftChange}
        files={files}
        agent={session.kind}
        followUp={driver?.followUp}
        steer={driver?.steer}
        variants={driver?.variants ?? false}
        reasoningSupported={driver?.reasoningLevels}
        stopped={running ? undefined : { notice: stoppedNotice }}
        modelPickerAnchor={modelAnchor}
        reasoningPickerAnchor={reasoningAnchor}
        canChooseAgent={canChooseAgent}
        aborting={chat.aborting}
        onSend={chat.send}
        onCancelQueued={chat.cancelQueued}
        onEditQueued={chat.editQueued}
        onSendQueuedNow={chat.sendQueuedNow}
        onAbort={chat.abort}
        onStopSession={async () => {
          await client.connection.api.sessions.stop({ id: session.id });
        }}
        onRespond={chat.respond}
        onDeclinePermissions={chat.declinePermissions}
        onChangeModel={onChangeModel}
        onChangeReasoning={onChangeReasoning}
        onChooseLevel={onChooseLevel}
        stagedSwitch={stagedSwitch}
        stagedProfiles={stagedProfiles}
        stagedAcpAgents={stagedAcpAgents}
        onStageSwitch={onStageSwitch}
        onCancelStagedSwitch={onCancelStagedSwitch}
        modelContext={{ taskId: session.taskId }}
        onRetryQueuedSwitch={chat.retryQueuedSwitch}
        onSwitchProvider={chat.switchProvider}
        onRetrySwitch={chat.retrySwitch}
        onAbortSubagent={chat.abortSubagent}
        onOpenSubagent={onOpenSubagent}
        reveal={reveal}
        onForkMessage={onForkMessage}
        onRewindMessage={onRewindMessage}
        attachments={chat.attachments}
      />
    );
  }
  if (terminal !== undefined) {
    const restartHint = bindingOf(keymap, "restart-session");
    return (
      <TerminalView
        key={terminal.id}
        client={client}
        terminal={terminal}
        onFit={onFit}
        autoFocus={autoFocus}
        exitHint={
          `${describeSessionState(session).note ?? ""} ${
            restartHint === null ? "" : `Press ${formatBinding(keymap, "restart-session")}.`
          }`.trim() || undefined
        }
      />
    );
  }
  if (session.state !== "running") {
    return (
      <StoppedSession
        key={session.id}
        session={session}
        label={sessionLabel}
        onRestart={onRestart}
      />
    );
  }
  return null;
}
