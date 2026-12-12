import type { CorralClient } from "@corral/client/corral-client";
import type { ClientConfig, LaunchProfile } from "@corral/protocol/config";
import type { Session } from "@corral/protocol/rpc";
import type { RefObject } from "react";
import { firstFocusable } from "../../common/ui/index.ts";
import {
  ChatChoiceDialog,
  ChatRewindDialog,
  type ChatSessionHandle,
  type StagedProviderSwitch,
} from "../chat/index.ts";
import { RenameDialog, type RenameTarget } from "../workspace/index.ts";
import type { ChatDriverInfo } from "./task-session-surface.tsx";
import type { TaskTabGroup, TaskTabLayout } from "./task-tabs.ts";

export type DialogOrigin = "menu" | "key";

/** Latest stage call per session, so a slow earlier response cannot clear a newer optimistic target. */
const stageRequests = new Map<string, number>();

export type DialogState =
  | { kind: "chat-model"; session: Session }
  | { kind: "chat-reasoning"; session: Session }
  | { kind: "chat-rewind"; session: Session; keepUpToSeq: number; epoch: string; prompt: string }
  | { kind: "rename"; target: RenameTarget; origin: DialogOrigin };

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
    node?.querySelector<HTMLElement>('[aria-label="Add session"]') ??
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
  setStagedSwitch,
  companionSessionId,
  onRewindConfirmed,
  anchors,
  layout,
  focusGroup,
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
  setStagedSwitch: (sessionId: string, next: StagedProviderSwitch | null) => void;
  companionSessionId: string | undefined;
  onRewindConfirmed: (session: Session, keepUpToSeq: number, epoch: string, prompt: string) => void;
  anchors: TaskDialogAnchors;
  layout: TaskTabLayout | undefined;
  focusGroup: TaskTabGroup;
}) {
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
          if (
            liveSession === undefined ||
            liveSession.state !== "running" ||
            chat === undefined ||
            liveSession.kind === "shell"
          )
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
              chatDriverKinds={capabilitiesReady ? drivers.map((entry) => entry.kind) : undefined}
              stagedSwitch={stagedSwitches.get(liveSession.id) ?? null}
              onStageSwitch={(next) => {
                setStagedSwitch(liveSession.id, next);
                const sequence = (stageRequests.get(liveSession.id) ?? 0) + 1;
                stageRequests.set(liveSession.id, sequence);
                void client.connection.api.chat
                  .stageSwitch({ sessionId: liveSession.id, target: next?.target ?? null })
                  .then(
                    () => {
                      // The server publishes the durable target; drop the optimistic copy so the
                      // server value wins even when another client changed it meanwhile.
                      if (stageRequests.get(liveSession.id) === sequence)
                        setStagedSwitch(liveSession.id, null);
                    },
                    (error: unknown) => {
                      if (stageRequests.get(liveSession.id) === sequence)
                        setStagedSwitch(liveSession.id, null);
                      report(error);
                    },
                  );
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
              onRefreshModels={
                drivers.find((entry) => entry.kind === dialog.session.kind)?.modelRefresh
                  ? () => client.connection.api.chat.refreshModels({ sessionId: dialog.session.id })
                  : undefined
              }
              onClose={() => setDialog(undefined)}
            />
          );
        })()}
      {dialog?.kind === "chat-rewind" && (
        <ChatRewindDialog
          message={dialog.prompt}
          onConfirm={() =>
            onRewindConfirmed(dialog.session, dialog.keepUpToSeq, dialog.epoch, dialog.prompt)
          }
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
            void client.connection.api.sessions
              .setLabel({ id: dialog.target.id, label: name })
              .catch(report);
          }}
          onClose={() => setDialog(undefined)}
        />
      )}
    </>
  );
}
