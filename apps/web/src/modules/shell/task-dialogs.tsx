import type { CorralClient } from "@corral/client/corral-client";
import type { ClientConfig, LaunchProfile } from "@corral/protocol/config";
import type { Session, Task } from "@corral/protocol/rpc";
import { useRef, type RefObject } from "react";
import { firstFocusable, type ModelPickerHandle } from "../../common/ui/index.ts";
import {
  ChatChoiceDialog,
  ChatRewindDialog,
  type ChatSessionHandle,
  type StagedProviderSwitch,
} from "../chat/index.ts";
import type { OpenFileTarget } from "../files/index.ts";
import { AgentLaunchPicker, launchSelectionOfTarget, retryTargetOf } from "../sessions/index.ts";
import { RenameDialog, type RenameTarget } from "../workspace/index.ts";
import { QuickOpenDialog } from "./quick-open.tsx";
import type { ChatDriverInfo } from "./task-session-surface.tsx";
import type { TaskTabGroup, TaskTabLayout } from "./task-tabs.ts";

export type DialogOrigin = "menu" | "key";

export type DialogState =
  | { kind: "chat-model"; session: Session }
  | { kind: "chat-reasoning"; session: Session }
  | { kind: "first-turn-target"; session: Session }
  | { kind: "chat-rewind"; session: Session; itemId: string; epoch: string; prompt: string }
  | { kind: "rename"; target: RenameTarget; origin: DialogOrigin }
  | { kind: "find-file"; group?: TaskTabGroup | undefined };

export interface TaskDialogAnchors {
  mainModel: RefObject<HTMLButtonElement | null>;
  mainReasoning: RefObject<HTMLButtonElement | null>;
  companionModel: RefObject<HTMLButtonElement | null>;
  companionReasoning: RefObject<HTMLButtonElement | null>;
}

/** The group's selected tab, then its add control: a live place when the opener is gone. */
function groupFallback(group: TaskTabGroup): HTMLElement | null {
  const node = document.querySelector<HTMLElement>(
    group === "companion"
      ? ".visual-workspace-group-companion"
      : ".visual-workspace-group:not(.visual-workspace-group-companion)",
  );
  return (
    node?.querySelector<HTMLElement>('[data-tab-id][aria-selected="true"]') ??
    node?.querySelector<HTMLElement>('[aria-label="New terminal"]') ??
    null
  );
}

/**
 * The choice and rename dialogs. A menu-opened dialog returns to its tab; a keyboard-opened one
 * lets Base UI return to the pane that had the keyboard, which is where a chord leaves it.
 */
export function TaskDialogs({
  client,
  taskOpen,
  dialog,
  setDialog,
  setFailure,
  report,
  sessionById,
  chatFor,
  drivers,
  profiles,
  config,
  capabilitiesReady,
  capabilitiesFailed,
  retryCapabilities,
  stagedSwitches,
  onStageSwitch,
  companionSessionId,
  onRetriedFirstTurn,
  onRewindConfirmed,
  anchors,
  layout,
  focusGroup,
  task,
  onOpenFile,
}: {
  taskOpen: boolean;
  client: CorralClient;
  dialog: DialogState | undefined;
  setDialog: (next: DialogState | undefined) => void;
  setFailure: (message: string | undefined) => void;
  report: (error: unknown) => void;
  sessionById: ReadonlyMap<string, Session>;
  chatFor: (session: Session | undefined) => ChatSessionHandle | undefined;
  drivers: readonly ChatDriverInfo[];
  profiles: readonly LaunchProfile[];
  config: ClientConfig;
  capabilitiesReady: boolean;
  capabilitiesFailed: boolean;
  retryCapabilities: () => void;
  stagedSwitches: ReadonlyMap<string, StagedProviderSwitch>;
  onStageSwitch: (sessionId: string, next: StagedProviderSwitch | null) => Promise<void>;
  companionSessionId: string | undefined;
  onRetriedFirstTurn: (session: Session) => void;
  onRewindConfirmed: (session: Session, itemId: string, epoch: string) => Promise<void>;
  anchors: TaskDialogAnchors;
  layout: TaskTabLayout | undefined;
  focusGroup: TaskTabGroup;
  task: Task | undefined;
  onOpenFile: (
    path: string,
    options?: OpenFileTarget & { group?: TaskTabGroup | undefined },
  ) => void;
}) {
  // A committed launch closes the picker through its exit animation before the host unmounts it.
  const firstTurnPicker = useRef<ModelPickerHandle>(null);
  if (!taskOpen) return null;

  const tabFocus = (sessionId: string): HTMLElement | null => {
    const tab = layout?.tabs.find(
      (candidate) => candidate.kind === "session" && candidate.sessionId === sessionId,
    );
    const group = tab?.group ?? focusGroup;
    return (
      document.querySelector<HTMLElement>(
        `[data-tab-id="${CSS.escape(`session:${sessionId}`)}"]`,
      ) ?? groupFallback(group)
    );
  };
  const targetFocus = (target: RenameTarget): HTMLElement | null => {
    if (target.type === "session") return tabFocus(target.id);
    if (target.type === "terminal")
      return (
        document.querySelector<HTMLElement>(
          `[data-tab-id="${CSS.escape(`terminal:${target.id}`)}"]`,
        ) ?? groupFallback(focusGroup)
      );
    return null;
  };

  return (
    <>
      {(dialog?.kind === "chat-model" || dialog?.kind === "chat-reasoning") &&
        (() => {
          const liveSession = sessionById.get(dialog.session.id);
          const chat = chatFor(liveSession);
          if (liveSession === undefined || liveSession.state !== "running" || chat === undefined)
            return null;
          const driver = drivers.find((candidate) => candidate.kind === liveSession.kind);
          return (
            <ChatChoiceDialog
              store={chat.store}
              kind={dialog.kind === "chat-model" ? "model" : "reasoning"}
              agent={liveSession.kind}
              launch={liveSession.launch}
              profiles={profiles}
              agents={config.agents}
              acpAgents={config.acpAgents}
              context={{ taskId: liveSession.taskId }}
              chatDriverKinds={capabilitiesReady ? drivers.map((entry) => entry.kind) : undefined}
              stagedSwitch={stagedSwitches.get(liveSession.id) ?? null}
              onStageSwitch={async (next) => {
                // The picker awaits this so a refused stage stays at the attempted row; the
                // shared helper still drops the optimistic copy once the server value wins.
                await onStageSwitch(liveSession.id, next);
              }}
              levelsSupported={driver?.reasoningLevels ?? false}
              variantsSupported={driver?.variants ?? false}
              modelSwitchSupported={driver?.modelSwitch ?? false}
              chatCapabilitiesUnknown={driver === undefined && !capabilitiesReady}
              chatCapabilitiesFailed={capabilitiesFailed}
              onRetryChatCapabilities={retryCapabilities}
              anchor={
                dialog.session.id === companionSessionId
                  ? dialog.kind === "chat-model"
                    ? anchors.companionModel
                    : anchors.companionReasoning
                  : dialog.kind === "chat-model"
                    ? anchors.mainModel
                    : anchors.mainReasoning
              }
              onSetModel={chat.setModel}
              onSetReasoning={chat.setReasoning}
              onClose={() => setDialog(undefined)}
            />
          );
        })()}
      {dialog?.kind === "first-turn-target" &&
        (() => {
          const live = sessionById.get(dialog.session.id);
          if (live === undefined || live.pendingFirstTurn == null) return null;
          const chat = chatFor(live);
          if (chat === undefined) return null;
          const excludedKinds = capabilitiesReady
            ? Object.keys(config.agents).filter(
                (kind) => !drivers.some((driver) => driver.kind === kind),
              )
            : undefined;
          return (
            <AgentLaunchPicker
              ref={firstTurnPicker}
              title="Agent and model"
              context={{ taskId: live.taskId }}
              restoreFocus="dialog"
              profiles={profiles}
              agents={config.agents}
              acpAgents={config.acpAgents}
              selection={launchSelectionOfTarget(
                live.pendingFirstTurn.target,
                profiles,
                config.acpAgents,
              )}
              thinkingEnabled
              excludedKinds={excludedKinds}
              onChange={() => undefined}
              onCommit={(next) => {
                firstTurnPicker.current?.close();
                setFailure(undefined);
                void chat
                  .retryFirstTurn(retryTargetOf(next))
                  .then(() => onRetriedFirstTurn(live))
                  .catch(report);
              }}
              onClose={() => setDialog(undefined)}
            />
          );
        })()}
      {dialog?.kind === "chat-rewind" && (
        <ChatRewindDialog
          message={dialog.prompt}
          onConfirm={() => onRewindConfirmed(dialog.session, dialog.itemId, dialog.epoch)}
          onClose={() => setDialog(undefined)}
        />
      )}
      {dialog?.kind === "rename" && (
        <RenameDialog
          target={dialog.target}
          finalFocus={
            dialog.origin === "menu"
              ? () => firstFocusable(targetFocus(dialog.target)) ?? false
              : undefined
          }
          onSave={(name) => {
            setDialog(undefined);
            setFailure(undefined);
            void (
              dialog.target.type === "terminal"
                ? client.connection.api.terminals.setLabel({ id: dialog.target.id, label: name })
                : client.connection.api.sessions.setLabel({ id: dialog.target.id, label: name })
            ).catch(report);
          }}
          onClose={() => setDialog(undefined)}
        />
      )}
      {dialog?.kind === "find-file" && task !== undefined && (
        <QuickOpenDialog
          client={client}
          taskId={task.id}
          workspaceRevision={task.workspaceRevision}
          onOpenFile={(path, options) =>
            onOpenFile(path, {
              ...options,
              ...(dialog.group === undefined ? {} : { group: dialog.group }),
            })
          }
          onClose={() => setDialog(undefined)}
        />
      )}
    </>
  );
}
