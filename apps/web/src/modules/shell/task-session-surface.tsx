import type { CorralClient } from "@corral/client/corral-client";
import type {
  ChatAssistantMessage,
  ChatSubagentDescriptor,
  ChatUserMessage,
} from "@corral/protocol/chat";
import type { AcpAgentDefinition, LaunchProfile } from "@corral/protocol/config";
import type { AgentKind, Session } from "@corral/protocol/rpc";
import { useSyncExternalStore } from "react";
import type { Dispatch, Ref, SetStateAction } from "react";
import {
  ChatView,
  StoppedChatNotice,
  type ChatFiles,
  type ChatSessionHandle,
  type ChatTranscriptStore,
  type StagedProviderSwitch,
} from "../chat/index.ts";
import { StoppedSession } from "../sessions/index.ts";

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
  slashCommands?: boolean | undefined;
  skills?: boolean | undefined;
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
  onRestart: () => void;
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
 * One session tab's surface: its structured chat composer or the stopped pane that names why it
 * is not running. Plain terminals render directly through `TerminalView`.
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
  onRestart,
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
  if (chat !== undefined) {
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
        variants={driver?.variants ?? session.kind === "opencode"}
        reasoningSupported={driver?.reasoningLevels}
        slashCommandsSupported={driver?.slashCommands}
        skillsSupported={driver?.skills}
        launch={session.launch}
        catalogProfileId={session.launch?.profile?.id ?? null}
        catalogProfileRevision={session.launch?.profile?.revision ?? null}
        catalogAcpAgentId={session.launch?.acpAgentId ?? session.acpAgentId ?? null}
        catalogReloadKey={chat.reloadRevision}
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
